/**
 * Shared execution orchestration for every command pathway.
 *
 * `devcontainer_exec`, routed Pi `bash`, `!`/`!!`, `up`, `build`, `stop`,
 * `remove`, and `logs` all delegate here so target validation, policy,
 * environment filtering, audit, output accounting, cancellation, timeout,
 * and error behavior cannot drift. The service:
 *
 * 1. Freezes an {@link OperationPolicySnapshot} for the requested operation
 *    and workspace before touching any target state.
 * 2. Binds an immutable {@link ExecutionContext} from the serialized
 *    {@link TargetStore} (re-resolves the selected target; a concurrent
 *    selection switch cannot redirect a bound operation).
 * 3. Builds a minimal child environment via `buildChildEnvironment` against
 *    the effective allowlist (never an arbitrary inherited Pi environment).
 * 4. Runs the command through the Dev Containers CLI `exec` or Docker
 *    lifecycle adapter, streaming bounded output.
 * 5. Emits one audit record (fingerprint by default) and returns a
 *    structured result with no environment values.
 *
 * Nonzero target exits are carried in the result, never thrown.
 */
import { commandIdentity as commandIdentityFor, evaluatePolicy, buildChildEnvironment } from "./policy.js";
import { workspaceHasConfig } from "./runtime/host-discovery.js";
import { hostToContainer } from "./path-mapper.js";
import { canonicalWorkspaceKey } from "./workspace-path.js";
import { RuntimeError, withLifecycleDiagnostic } from "./errors.js";
import type { AuditWriter } from "./audit.js";
import type { AuditRecord, EffectiveConfig, Initiator, OperationKind, OperationPolicySnapshot, PolicyInput } from "./types.js";
import type { ExecutionContext, TargetStore } from "./target-store.js";
import type { DevcontainerAdapter, ExecResult } from "./runtime/devcontainer-adapter.js";
import type { DockerLifecycleAdapter, LifecycleConfirmation, LifecycleResult } from "./runtime/docker-lifecycle.js";
import type { DockerContainer } from "./runtime/docker-adapter.js";
import { isWithinWorkspace } from "./workspace-path.js";
import { detectHostPathOnContainerSurface, type HostToContainerMapping } from "./routing-guard.js";

import type { LifecycleLogOperation, LifecycleLogRun, LifecycleLogWriter } from "./lifecycle-log.js";
import { classifyLifecycleFailure } from "./lifecycle-diagnostics.js";
export interface ExecRequest {
  readonly operation: "container-exec" | "routed-bash" | "user-bash";
  readonly initiator: Initiator;
  /** Host workspace path of the selected target (policy-scoped). */
  readonly workspace: string;
  /** argv form for `container-exec`; a shell `-lc` string for routed bash. */
  readonly cmd: string;
  readonly args: readonly string[];
  /** Approved environment variables already filtered by the caller. */
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * Environment an in-process harness asked for by name, delivered verbatim.
   *
   * Deliberately NOT filtered by `environmentAllowlist`: that list governs INHERITED ambient state
   * (the router hands Pi's whole environment here and the allowlist decides what survives), while
   * this field carries values a harness declared for one command — dsh's `ShellExecRequest.env`
   * (hooks set `CLAUDE_PROJECT_DIR`) and `dshEnv` (`DSH_*` facts). Filtering those by a list the
   * operator never wrote for them both breaks the harness contract and re-introduces the coupling
   * `environmentAllowlist` was narrowed to avoid. It is unreachable from model input: no tool
   * schema exposes an arbitrary environment, so only in-process callers can set it.
   */
  readonly explicitEnvironment?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onData?: (chunk: Buffer) => void;
  readonly onStderr?: (chunk: Buffer) => void;
}

export interface ExecOutcome {
  readonly operation: OperationKind;
  readonly workspaceKey: string;
  readonly candidateId: string;
  readonly candidateName: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly policyAuthorized: boolean;
  /** Bounded captured stdout from the container-side command. */
  readonly stdout: string;
  /** Bounded captured stderr from the container-side command. */
  readonly stderr: string;
}

export interface LifecycleRequest {
  readonly operation: "stop" | "remove" | "restart";
  readonly initiator: Initiator;
  readonly workspace: string;
  readonly container: DockerContainer;
  readonly confirmation: LifecycleConfirmation | undefined;
}

export type LifecycleServiceResult = LifecycleResult;

export interface UpBuildRequest {
  readonly operation: "up" | "build";
  readonly initiator: Initiator;
  readonly workspace: string;
  readonly dockerPath?: string;
  /** Named configuration to start/build (`--config`); absent uses the CLI default. */
  readonly configPath?: string;
  readonly noCache?: boolean;
  readonly imageName?: string;
  readonly signal?: AbortSignal;
}

/**
 * `/devcontainer rebuild`: replace the workspace's container from the configuration as it is NOW.
 *
 * `up` reuses a container the CLI finds, so this is the only way a changed `devcontainer.json` or
 * Dockerfile reaches a workspace that already ran. It is a REMOVAL followed by a create, which is why
 * it is gated like `remove` (see `evaluatePolicy`) and why it carries a confirmation.
 */
export interface RebuildRequest {
  readonly operation: "rebuild";
  readonly initiator: Initiator;
  readonly workspace: string;
  readonly dockerPath?: string;
  /** Named configuration to rebuild (`--config`); absent uses the CLI default. */
  readonly configPath?: string;
  /** `--build-no-cache`: rebuild the image without layer cache. */
  readonly noCache?: boolean;
  readonly confirmation?: RebuildConfirmation;
  readonly signal?: AbortSignal;
}

/**
 * The interactive caller's authorization to replace one workspace's container.
 *
 * Bound to the WORKSPACE because that is the scope of the destructive act: the CLI deletes whatever
 * container its id labels match for that workspace, which this process cannot always name in advance
 * (a container created outside the extension is still that workspace's container).
 */
export interface RebuildConfirmation {
  /** Non-empty token the interactive caller generated after the operator confirmed. */
  readonly token: string;
  /** The workspace whose container is replaced. */
  readonly workspaceKey: string;
  /** The container the operator was shown, when one could be resolved (informational). */
  readonly containerId?: string;
}

export type RebuildServiceResult =
  | {
      readonly status: "confirmation-required";
      readonly workspaceKey: string;
      readonly containerId?: string;
      /** What the operator must do to proceed. */
      readonly instruction: string;
    }
  | { readonly status: "done"; readonly outcome: UpBuildOutcome };

export interface UpBuildOutcome {
  readonly operation: "up" | "build" | "rebuild";
  readonly workspaceKey: string;
  readonly candidateId?: string;
  readonly remoteUser?: string;
  readonly remoteWorkspaceFolder?: string;
  readonly imageName?: string;
  readonly policyAuthorized: boolean;
}

export interface ExecutionServiceOptions {
  readonly config: EffectiveConfig;
  readonly targetStore: TargetStore;
  readonly devcontainer: DevcontainerAdapter;
  /**
   * The selected workspace's host<->container mapping, when the configuration declares one.
   *
   * Injected because resolving it means reading a configuration off disk through the registry; used by
   * the REVERSE routing guard so a `devcontainer_exec` that names the HOST workspace path fails closed
   * instead of being reinterpreted inside the container.
   */
  readonly mappingFor?: (workspaceKey: string) => Promise<HostToContainerMapping | undefined>;
  readonly dockerLifecycle: DockerLifecycleAdapter;
  readonly audit: AuditWriter;
  /** Private raw transcript writer for lifecycle-only diagnostics. */
  readonly lifecycleLogs?: LifecycleLogWriter;
  /** ISO-8601 string clock for audit timestamps. */
  readonly clock?: () => string;
  /**
   * Optional hook to establish a usable target when the store cannot serve the request.
   *
   * Invoked for the EMPTY store (`none`) and for the two statuses parked by volatile REALITY
   * (`selected-stopped`, `selected-missing`): a container that appears after the session resolved — started by
   * VS Code, a host shell or a sibling Pi session — must become usable without `/reload`, which is the defect
   * `openspec/changes/stale-target-self-heal/` reports. The hook owns the rule (see `src/target-repair.ts`),
   * including "never resurrect an operator-stopped target".
   *
   * `selected-ambiguous`, `selected-policy-denied` and `refreshing` are NEVER passed here: those refusals are
   * decisions, not stale facts.
   * Called with the policy-scoped request workspace BEFORE `bind()` only when
   * the target store is in `none`. Wired by the extension to select the
   * session-cwd workspace when its realpath exactly matches a discovered
   * config-only/stopped/running project; a no-op elsewhere preserves the
   * fail-closed `no-candidate` behavior.
   */
  readonly autoSelect?: (workspace: string) => Promise<void>;
  /**
   * Optional resolver that maps a HOST workspace path to its in-container
   * path (from the workspace's devcontainer.json workspaceFolder/workspaceMount).
   * Used ONLY for presentation (the workspaceKey the agent sees); the Dev
   * Containers CLI still receives the host path, which it maps itself.
   * Returns undefined when no mapping exists (host path is shown unchanged).
   */
  /**
   * Optional presentation hook used when NO host<->container mapping is available (a container-only workspace):
   * the exec path prefers the mapping it already read for the routing guard and only falls back to this.
   */
  readonly resolveContainerWorkspace?: (hostWorkspace: string) => Promise<string | undefined>;
  /**
   * Optional probe deciding whether a workspace is itself a DevContainer project.
   * Injected by tests; defaults to the filesystem probe. It only decides whether a
   * request from outside the bound target is allowed (AC-8).
   */
  readonly workspaceHasConfig?: (workspace: string) => boolean;
  /**
   * Where the effective global configuration lives, and the session cwd, so a `workspace-not-allowed` refusal can
   * name the exact file to edit and the facts that produced the allowed set. Presentation only.
   */
  readonly policyContext?: { readonly sessionCwd?: string; readonly globalConfigPath?: string };
}

export class ExecutionService {
  private readonly clock: () => string;
  /**
   * Lifecycle operations currently running, keyed by workspace.
   *
   * Two sessions can point at the same workspace and both call `up`: each spawns its own
   * `devcontainer up` + `docker buildx build` for the SAME image, which doubles the work and — observed on a real
   * project — left both clients stalled on one build while a fresh fetch of the same mirror was fast. Refusing the
   * duplicate is the honest answer: one operation, one owner, and a message that says what is already running.
   */
  private readonly lifecycleInFlight = new Map<string, { readonly operation: OperationKind; readonly startedAt: number }>();

  public constructor(private readonly options: ExecutionServiceOptions) {
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /**
   * Claim the single lifecycle slot for `workspace`, or refuse with a typed, actionable error.
   *
   * Only the operations that BUILD or RECREATE (up/build/rebuild) take the slot: exec/stop/remove are short and
   * are governed by their own gates. The returned function releases the slot and is safe to call twice.
   */
  private claimLifecycleSlot(workspace: string, operation: OperationKind): () => void {
    const key = canonicalWorkspaceKey(workspace);
    const running = this.lifecycleInFlight.get(key);
    if (running !== undefined) {
      const elapsedSeconds = Math.max(0, Math.round((Date.now() - running.startedAt) / 1000));
      throw new RuntimeError({
        kind: "lifecycle-in-flight",
        message:
          `\`${running.operation}\` is already running for ${workspace} (started ${elapsedSeconds}s ago), ` +
          `so this \`${operation}\` was not started.`,
        remedy:
          "Wait for the running operation to finish (its progress is in the operation log: /devcontainer status " +
          "names the file), or let it fail, then retry. Two concurrent operations on one workspace build the same " +
          "image twice and can stall each other.",
      });
    }
    this.lifecycleInFlight.set(key, { operation, startedAt: Date.now() });
    return () => {
      if (this.lifecycleInFlight.get(key)?.operation === operation) this.lifecycleInFlight.delete(key);
    };
  }

  public async exec(request: ExecRequest): Promise<ExecOutcome> {
    const startedAt = Date.now();
    const snapshot = this.authorize({
      operation: request.operation,
      initiator: request.initiator,
      workspace: request.workspace,
      ...(request.environment !== undefined ? { requestedEnvironment: request.environment } : {}),
    });
    // Auto-select a default target when none is selected yet (empty-selection
    // only; an explicit prior /devcontainer use always wins). The hook is a
    // no-op for workspaces that do not exactly match the session cwd, so the
    // fail-closed no-candidate behavior is preserved elsewhere.
    // A refusal that happens BEFORE the audited region below (no target at all, an ambiguous
    // or stopped target, a mid-refresh store, or a failing auto-select) used to leave no
    // trace, while policy denials are recorded precisely so refusals are not "silently
    // absent". Bind inside an audit boundary: the record says policy allowed the operation
    // and the target state refused it, and the typed error is rethrown unchanged.
    let ctx: ExecutionContext;
    try {
      const currentStatus = this.options.targetStore.snapshot().status;
      // The three statuses the hook may fix: an empty store, and the two parked by reality (see the option's
      // doc). Everything else keeps its own typed refusal untouched.
      if (currentStatus === "none" || currentStatus === "selected-stopped" || currentStatus === "selected-missing") {
        await this.options.autoSelect?.(request.workspace);
      }
      ctx = this.options.targetStore.bind();
    } catch (error) {
      this.audit(
        snapshot,
        undefined,
        { operation: request.operation, initiator: request.initiator, workspace: request.workspace },
        { outputTruncated: false, errorSummary: this.asAuditError(error).message },
      );
      throw error;
    }
    // REVERSE routing guard: this is the STRUCTURED container surface, so every element of its argv is
    // known verbatim. A request that names the HOST workspace path is about to be handed to the
    // container, where that path either does not exist or exists for a different reason — refuse it
    // and name the container path to use instead. Routed-shell text is deliberately NOT inspected: the
    // Phase-5 review established that a heuristic over shell text cannot be made safe.
    // Read ONCE and reuse: the guard below needs it and the presentation further down must not pay a second
    // registry read (a time gap no cache can bridge — adversarial review).
    let mapping: Awaited<ReturnType<NonNullable<typeof this.options.mappingFor>>>;
    if (request.operation === "container-exec" && this.options.mappingFor !== undefined) {
      // The mapping comes from a registry read (which can fail: a Docker probe), and a failure here
      // must land on a channel someone reads rather than escaping unaudited.
      try {
        mapping = await this.options.mappingFor(ctx.workspaceKey);
      } catch (error) {
        this.audit(
          snapshot,
          ctx,
          { operation: request.operation, initiator: request.initiator, workspace: request.workspace },
          { outputTruncated: false, errorSummary: this.asAuditError(error).message },
        );
        throw error;
      }
      const offending = detectHostPathOnContainerSurface([request.cmd, ...request.args], mapping);
      if (offending !== undefined && mapping !== undefined) {
        const error = new RuntimeError({
          kind: "policy-denied",
          message: `Container command references the HOST path ${offending}; inside the container this workspace is ${mapping.containerPath}.`,
          remedy: "Use the container path for container work, or devcontainer_host_exec for the host.",
        });
        // Audited like the symmetric forward guard (which records `container-path-on-host`): the
        // operation is a policy denial, not an authorized run that happened to fail.
        this.audit(
          snapshot,
          ctx,
          {
            operation: request.operation,
            initiator: request.initiator,
            workspace: request.workspace,
            cmd: request.cmd,
            args: request.args,
          },
          { policyAuthorized: false, policyDenialReason: "host-path-on-container", outputTruncated: false, errorSummary: error.message },
        );
        throw error;
      }
    }
    // Target/workspace integrity: the Dev Containers CLI would receive
    // `--workspace-folder <request.workspace>` while the container id comes from
    // the bound target. If those disagree, policy was evaluated for one
    // workspace while execution targets another's container. Require the request
    // workspace to be the bound target workspace (or a path below it), and always
    // send the TARGET workspace to the CLI so authorization scope, target, and
    // audit agree.
    const requestKey = canonicalWorkspaceKey(request.workspace);
    const targetKey = canonicalWorkspaceKey(ctx.workspaceKey);
    // Containment is the single owner's question (L5-01): a symlinked spelling of the bound
    // workspace resolves to it, while a sibling whose name merely starts the same does not.
    const withinTarget = isWithinWorkspace(targetKey, requestKey);
    // A request from outside the bound target is allowed ONLY when it comes from a
    // workspace that is not itself a DevContainer project. That is the
    // explicit-selection workflow (stand in a plain repository and drive a selected
    // target); a request from another project's workspace would silently act on the
    // wrong repository, so it stays refused. Either way the CLI receives the TARGET
    // workspace, so authorization scope, execution, and audit cannot disagree (AC-8).
    if (!withinTarget && this.projectProbe(request.workspace)) {
      this.audit(snapshot, undefined, request, {
        exitCode: null,
        outputTruncated: false,
        errorSummary: "request-workspace-mismatch",
      });
      throw new RuntimeError({
        kind: "policy-denied",
        message: `Requested workspace ${request.workspace} is not the selected target workspace ${ctx.workspaceKey}.`,
        remedy: "Run /devcontainer use for the target, or run the command from the target workspace.",
      });
    }
    const environment = buildChildEnvironment(
      request.environment,
      snapshot.effectiveConfig.environmentAllowlist,
    );
    // Harness-declared values are merged AFTER the filtered set, so an allowlisted inherited value
    // cannot shadow an explicit one (and vice versa the explicit value always wins, which is what
    // "the caller asked for this command's environment" means).
    const delivered = { ...environment, ...(request.explicitEnvironment ?? {}) };
    const remoteEnv = Object.keys(delivered).length > 0 ? delivered : undefined;

    let result: ExecResult;
    try {
      result = await this.options.devcontainer.exec(
        ctx.workspaceKey,
        ctx.candidateId,
        request.cmd,
        request.args,
        {
          ...(ctx.configPath !== undefined ? { configPath: ctx.configPath } : {}),
          ...(remoteEnv !== undefined ? { remoteEnv } : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        },
      );
    } catch (error) {
      const failure = this.asAuditError(error);
      this.audit(snapshot, ctx, request, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: failure.message,
      });
      throw error;
    }

    // Present the workspace to the agent in container terms when a mapping
    // exists (host path otherwise). CLI calls above used the host path.
    // Reuse the mapping the guard already read (above), so one command performs ONE registry read. Asking a
    // second hook would re-resolve it AFTER the container command ran — a time gap no cache TTL can bridge
    // (adversarial review).
    const presentedWorkspace =
      mapping !== undefined
        ? (hostToContainer(ctx.workspaceKey, mapping) ?? ctx.workspaceKey)
        : this.options.resolveContainerWorkspace !== undefined
          ? (await this.options.resolveContainerWorkspace(ctx.workspaceKey)) ?? ctx.workspaceKey
          : ctx.workspaceKey;
    const outcome: ExecOutcome = {
      operation: request.operation,
      workspaceKey: presentedWorkspace,
      candidateId: ctx.candidateId,
      candidateName: ctx.candidateName,
      exitCode: result.exitCode,
      signal: result.signal,
      durationMs: result.durationMs,
      truncated: result.truncated,
      policyAuthorized: snapshot.authorized,
      stdout: result.stdout,
      stderr: result.stderr,
    };
    this.audit(snapshot, ctx, request, {
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      outputTruncated: result.truncated,
    });
    return outcome;
  }

  public async up(request: UpBuildRequest): Promise<UpBuildOutcome> {
    // One owner per workspace: a second concurrent build of the same image doubles the work and can
    // leave both clients stalled (see `claimLifecycleSlot`). Refused with a friendly, typed message.
    const release = this.claimLifecycleSlot(request.workspace, "up");
    try {
      return await this.runUp(request);
    } finally {
      release();
    }
  }

  private async runUp(request: UpBuildRequest): Promise<UpBuildOutcome> {
    const startedAt = Date.now();
    const lifecycleLog = this.startLifecycleLog("up", request.workspace);
    let snapshot: OperationPolicySnapshot;
    try {
      snapshot = this.authorize({
        operation: "up",
        initiator: request.initiator,
        workspace: request.workspace,
      });
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      throw this.withFailureDiagnostic(error, lifecycleLog, "up", startedAt);
    }
    let result: Awaited<ReturnType<DevcontainerAdapter["up"]>>;
    try {
      result = await this.options.devcontainer.up(request.workspace, {
        ...(request.dockerPath !== undefined ? { dockerPath: request.dockerPath } : {}),
        ...(request.configPath !== undefined ? { configPath: request.configPath } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
        ...(lifecycleLog !== undefined ? { lifecycleLog } : {}),
      });
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      this.audit(snapshot, undefined, request, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: this.asAuditError(error).message,
      });
      throw this.withFailureDiagnostic(error, lifecycleLog, "up", startedAt);
    }
    this.finishLifecycleLog(lifecycleLog, startedAt);
    this.audit(snapshot, undefined, request, { durationMs: Date.now() - startedAt, exitCode: 0, outputTruncated: false }, result.containerId);
    return {
      operation: "up",
      workspaceKey: canonicalWorkspaceKey(request.workspace),
      candidateId: result.containerId,
      ...(result.remoteUser !== undefined ? { remoteUser: result.remoteUser } : {}),
      ...(result.remoteWorkspaceFolder !== undefined ? { remoteWorkspaceFolder: result.remoteWorkspaceFolder } : {}),
      policyAuthorized: snapshot.authorized,
    };
  }

  /**
   * Delete the workspace's existing container and recreate it from the configuration as it is now.
   *
   * The confirmation is required UNCONDITIONALLY, not only when the caller happened to resolve a
   * container: that lookup can be stale (a container created outside the extension, a registry read
   * that raced), and a gate whose strength depends on a discovery result is one more thing to get
   * wrong. The flag this runs is unconditional too.
   */
  public async rebuild(request: RebuildRequest): Promise<RebuildServiceResult> {
    // One owner per workspace: a second concurrent build of the same image doubles the work and can
    // leave both clients stalled (see `claimLifecycleSlot`). Refused with a friendly, typed message.
    const release = this.claimLifecycleSlot(request.workspace, "rebuild");
    try {
      return await this.runRebuild(request);
    } finally {
      release();
    }
  }

  private async runRebuild(request: RebuildRequest): Promise<RebuildServiceResult> {
    const startedAt = Date.now();
    const lifecycleLog = this.startLifecycleLog("rebuild", request.workspace);
    let snapshot: OperationPolicySnapshot;
    try {
      snapshot = this.authorize({
        operation: "rebuild",
        initiator: request.initiator,
        workspace: request.workspace,
      });
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      throw this.withFailureDiagnostic(error, lifecycleLog, "rebuild", startedAt);
    }
    const workspaceKey = canonicalWorkspaceKey(request.workspace);
    if (!matchesRebuildConfirmation(workspaceKey, request.confirmation)) {
      // Audited like a lifecycle refusal: the attempt reached the service and was refused, which is
      // exactly what the trail is for.
      this.audit(snapshot, undefined, request, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: "confirmation required",
      });
      this.finishLifecycleLog(lifecycleLog, startedAt, new RuntimeError({ kind: "policy-denied", message: "confirmation required" }));
      return {
        status: "confirmation-required",
        workspaceKey,
        ...(request.confirmation?.containerId !== undefined ? { containerId: request.confirmation.containerId } : {}),
        instruction:
          "Rebuild REPLACES the workspace's container, so it needs an interactive confirmation: run /devcontainer rebuild from a session with a UI.",
      };
    }
    let result: Awaited<ReturnType<DevcontainerAdapter["up"]>>;
    try {
      result = await this.options.devcontainer.up(request.workspace, {
        removeExistingContainer: true,
        ...(request.dockerPath !== undefined ? { dockerPath: request.dockerPath } : {}),
        ...(request.configPath !== undefined ? { configPath: request.configPath } : {}),
        ...(request.noCache === true ? { noCache: true } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
        ...(lifecycleLog !== undefined ? { lifecycleLog } : {}),
      });
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      this.audit(snapshot, undefined, request, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: this.asAuditError(error).message,
      });
      throw this.withFailureDiagnostic(error, lifecycleLog, "rebuild", startedAt);
    }
    this.finishLifecycleLog(lifecycleLog, startedAt);
    this.audit(snapshot, undefined, request, { durationMs: Date.now() - startedAt, exitCode: 0, outputTruncated: false }, result.containerId);
    return {
      status: "done",
      outcome: {
        operation: "rebuild",
        workspaceKey,
        candidateId: result.containerId,
        ...(result.remoteUser !== undefined ? { remoteUser: result.remoteUser } : {}),
        ...(result.remoteWorkspaceFolder !== undefined ? { remoteWorkspaceFolder: result.remoteWorkspaceFolder } : {}),
        policyAuthorized: snapshot.authorized,
      },
    };
  }

  public async build(request: UpBuildRequest): Promise<UpBuildOutcome> {
    // One owner per workspace: a second concurrent build of the same image doubles the work and can
    // leave both clients stalled (see `claimLifecycleSlot`). Refused with a friendly, typed message.
    const release = this.claimLifecycleSlot(request.workspace, "build");
    try {
      return await this.runBuild(request);
    } finally {
      release();
    }
  }

  private async runBuild(request: UpBuildRequest): Promise<UpBuildOutcome> {
    const startedAt = Date.now();
    const lifecycleLog = this.startLifecycleLog("build", request.workspace);
    let snapshot: OperationPolicySnapshot;
    try {
      snapshot = this.authorize({
        operation: "build",
        initiator: request.initiator,
        workspace: request.workspace,
      });
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      throw this.withFailureDiagnostic(error, lifecycleLog, "build", startedAt);
    }
    let result: Awaited<ReturnType<DevcontainerAdapter["build"]>>;
    try {
      result = await this.options.devcontainer.build(request.workspace, {
        ...(request.dockerPath !== undefined ? { dockerPath: request.dockerPath } : {}),
        ...(request.configPath !== undefined ? { configPath: request.configPath } : {}),
        ...(request.noCache === true ? { noCache: true } : {}),
        ...(request.imageName !== undefined ? { imageName: request.imageName } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
        ...(lifecycleLog !== undefined ? { lifecycleLog } : {}),
      });
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      this.audit(snapshot, undefined, request, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: this.asAuditError(error).message,
      });
      throw this.withFailureDiagnostic(error, lifecycleLog, "build", startedAt);
    }
    this.finishLifecycleLog(lifecycleLog, startedAt);
    this.audit(snapshot, undefined, request, { durationMs: Date.now() - startedAt, exitCode: 0, outputTruncated: false });
    return {
      operation: "build",
      workspaceKey: canonicalWorkspaceKey(request.workspace),
      ...(result.imageName !== undefined ? { imageName: result.imageName } : {}),
      policyAuthorized: snapshot.authorized,
    };
  }

  public async lifecycle(request: LifecycleRequest): Promise<LifecycleServiceResult> {
    const startedAt = Date.now();
    const lifecycleLog = this.startLifecycleLog(request.operation, request.workspace);
    let snapshot: OperationPolicySnapshot;
    try {
      snapshot = this.authorize({
        operation: request.operation,
        initiator: request.initiator,
        workspace: request.workspace,
      });
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      throw this.withFailureDiagnostic(error, lifecycleLog, request.operation, startedAt);
    }
    let verifiedId: string;
    try {
      verifiedId = this.bindContainer(request.container.id);
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      this.audit(snapshot, undefined, request, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: this.asAuditError(error).message,
      });
      throw this.withFailureDiagnostic(error, lifecycleLog, request.operation, startedAt);
    }
    let result: LifecycleServiceResult;
    try {
      result = await this.options.dockerLifecycle[request.operation](
        request.container,
        request.confirmation,
        ...(lifecycleLog !== undefined ? [{ lifecycleLog }] : []),
      );
    } catch (error) {
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      this.audit(snapshot, undefined, request, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: this.asAuditError(error).message,
      }, verifiedId);
      throw this.withFailureDiagnostic(error, lifecycleLog, request.operation, startedAt);
    }
    if (result.status === "done") {
      this.finishLifecycleLog(lifecycleLog, startedAt);
      this.audit(snapshot, undefined, request, { durationMs: Date.now() - startedAt, exitCode: 0, outputTruncated: false }, verifiedId);
    } else {
      const error = new RuntimeError({ kind: "policy-denied", message: "confirmation required" });
      this.finishLifecycleLog(lifecycleLog, startedAt, error);
      this.audit(snapshot, undefined, request, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: "confirmation required",
      }, verifiedId);
    }
    return result;
  }

  /**
   * Bounded container logs, routed through the shared service so the read is
   * policy-checked and audited like every other operation (it previously
   * bypassed both).
   */
  public async logs(request: {
    initiator: Initiator;
    workspace: string;
    containerId: string;
    tail?: number;
    signal?: AbortSignal;
  }): Promise<{ exitCode: number | null; output: string; truncated: boolean }> {
    const snapshot = this.authorize({
      operation: "logs",
      initiator: request.initiator,
      workspace: request.workspace,
    });
    const startedAt = Date.now();
    let verifiedId: string;
    try {
      verifiedId = this.bindContainer(request.containerId);
    } catch (error) {
      // Refused, and recorded — without ever writing the caller's identity as the target.
      this.audit(snapshot, undefined, { operation: "logs", initiator: request.initiator, workspace: request.workspace }, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: this.asAuditError(error).message,
      });
      throw error;
    }
    let result: Awaited<ReturnType<DockerLifecycleAdapter["logs"]>>;
    try {
      result = await this.options.dockerLifecycle.logs(request.containerId, {
        ...(request.tail !== undefined ? { tail: request.tail } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });
    } catch (error) {
      this.audit(snapshot, undefined, { operation: "logs", initiator: request.initiator, workspace: request.workspace }, {
        durationMs: Date.now() - startedAt,
        exitCode: null,
        outputTruncated: false,
        errorSummary: this.asAuditError(error).message,
      }, verifiedId);
      throw error;
    }
    this.audit(snapshot, undefined, { operation: "logs", initiator: request.initiator, workspace: request.workspace }, {
      durationMs: Date.now() - startedAt,
      exitCode: result.exitCode,
      outputTruncated: result.truncated,
    }, request.containerId);
    return result;
  }

  /**
   * The container identity a `logs` or lifecycle request may act on.
   *
   * `exec` already refuses a request whose workspace differs from the bound target; `logs`, `stop`
   * and `remove` trusted a caller-supplied identity, never bound it, and recorded that value as the
   * audit target — so two surfaces of the same service held different invariants about whether the
   * operated container belonged to the authorized workspace (review finding L3-07). They now verify
   * the requested identity against the current SELECTION and return it, so every audit record below
   * writes the identity the service authorized rather than the one the caller supplied.
   *
   * The check deliberately does not route the bindable states through `bind()`: `bind()` refuses a
   * STOPPED target, and reading the logs of an exited container, stopping it, or removing it are
   * exactly what those operations are for. Only a selection that cannot name a container at all
   * (`none`, `refreshing`, `selected-ambiguous`, `selected-missing`, `selected-policy-denied`) is
   * delegated to the store, so the typed refusal is the store's own.
   */
  private bindContainer(containerId: string): string {
    const snapshot = this.options.targetStore.snapshot();
    if (snapshot.status !== "selected-valid" && snapshot.status !== "selected-stopped") {
      this.options.targetStore.bind(); // throws the selection's own typed refusal
      throw new RuntimeError({
        kind: "unexpected",
        message: `Selection ${snapshot.status} cannot name a container to act on.`,
      });
    }
    if (snapshot.candidateId !== containerId) {
      throw new RuntimeError({
        kind: "policy-denied",
        message: `Container ${containerId} is not the selected target (${snapshot.candidateId ?? "none"}); the service only acts on the container this session selected.`,
        remedy: "Re-select the target with /devcontainer use, then retry.",
      });
    }
    return snapshot.candidateId;
  }

  /**
   * Frozen policy gate before target resolution or spawn.
   *
   * A DENIED attempt is itself an auditable event: policy probes (workspace,
   * environment, destructive, host-exec) are recorded before the typed error is
   * thrown, so denials are visible in the audit trail instead of silently
   * absent. Denied environment VALUES are never recorded.
   */
  private startLifecycleLog(operation: LifecycleLogOperation, workspacePath: string): LifecycleLogRun | undefined {
    return this.options.lifecycleLogs?.start({ operation, workspacePath });
  }

  /**
   * Stamp a lifecycle failure with its safe, model-facing packet.
   *
   * The transcript is already finalized by the caller; this only classifies. It never reads the transcript, so it
   * cannot leak captured output, and it returns the same error object so nothing about the existing failure
   * contract changes.
   */
  private withFailureDiagnostic<T>(
    error: T,
    log: LifecycleLogRun | undefined,
    operation: LifecycleLogOperation,
    startedAt: number,
  ): T {
    const diagnostic = classifyLifecycleFailure({
      operation,
      error,
      durationMs: Date.now() - startedAt,
      rawLog: {
        ...(log?.path !== undefined ? { path: log.path } : {}),
        ...(log?.warning !== undefined ? { warning: log.warning } : {}),
      },
    });
    return withLifecycleDiagnostic(error, diagnostic);
  }

  private finishLifecycleLog(log: LifecycleLogRun | undefined, startedAt: number, error?: unknown): void {
    if (log === undefined) return;
    const runtime = error instanceof RuntimeError ? error : undefined;
    log.finish({
      state: error === undefined
        ? "completed"
        : runtime?.kind === "cancelled"
          ? "cancelled"
          : runtime?.kind === "policy-denied"
            ? "denied"
            : "failed",
      exitCode: null,
      durationMs: Date.now() - startedAt,
      outputTruncated: false,
      ...(error === undefined ? {} : { error: this.asAuditError(error).message }),
    });
  }

  private authorize(input: PolicyInput): OperationPolicySnapshot {
    const now = () => new Date(this.clock());
    const snapshot = evaluatePolicy(this.options.config, input, now);
    if (!snapshot.authorized) {
      this.audit(
        snapshot,
        undefined,
        {
          operation: input.operation,
          initiator: input.initiator,
          ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
        },
        { outputTruncated: false },
      );
      const reason = snapshot.denialReason ?? "policy";
      const guidance = this.denialGuidance(reason, input.workspace);
      throw new RuntimeError({
        kind: "policy-denied",
        message: `Operation '${input.operation}' was denied: ${reason}.${guidance.detail !== undefined ? `\n${guidance.detail}` : ""}`,
        remedy: guidance.remedy,
      });
    }
    return snapshot;
  }

  /**
   * Turn a denial reason into the facts and the fix.
   *
   * `workspace-not-allowed` was the one an operator could not act on: the message named neither the workspace, nor
   * the allowed set, nor the file to edit — and the allowed set is "session cwd plus configured roots", which is not
   * guessable. The other reasons keep their existing generic remedy.
   */
  private denialGuidance(
    reason: string,
    workspace: string | undefined,
  ): { detail?: string; remedy: string } {
    if (reason !== "workspace-not-allowed") return { remedy: "Review workspace-root, environment, destructive, and host-execution policy." };
    const roots = this.options.config.allowedWorkspaceRoots;
    const cwd = this.options.policyContext?.sessionCwd;
    const globalPath = this.options.policyContext?.globalConfigPath;
    const facts = [
      workspace !== undefined ? `requested workspace: ${workspace}` : undefined,
      cwd !== undefined ? `session cwd (always allowed): ${cwd}` : undefined,
      roots.length > 0 ? `allowed roots: ${roots.join(", ")}` : "allowed roots: (only the session cwd)",
    ].filter((line): line is string => line !== undefined);
    return {
      detail: facts.join("\n"),
      remedy:
        "A container is only operated on when its workspace is the session cwd, a directory beneath it, or one " +
        "listed in allowedWorkspaceRoots. Start Pi in the project (or its parent) that contains .devcontainer, " +
        `or add that directory to allowedWorkspaceRoots in the GLOBAL config (${globalPath ?? "<agent dir>/extensions/pi-devcontainer-manager.json"}) ` +
        "— a project config can only narrow that list — then run /reload.",
    };
  }

  private audit(
    snapshot: OperationPolicySnapshot,
    ctx: ExecutionContext | undefined,
    request: { operation: OperationKind; initiator: Initiator; cmd?: string; args?: readonly string[]; workspace?: string },
    extra: {
      durationMs?: number;
      exitCode?: number | null;
      outputTruncated?: boolean;
      errorSummary?: string;
      /**
       * A refusal decided AFTER the policy snapshot (a routing guard): the operation was authorized by
       * policy and then refused by the boundary, so the record must not read as an authorized run.
       */
      policyAuthorized?: boolean;
      policyDenialReason?: string;
    },
    targetIdOverride?: string,
  ): void {
    const targetId = targetIdOverride ?? ctx?.candidateId;
    const record: AuditRecord = {
      version: 1,
      at: this.clock(),
      operation: request.operation,
      initiator: request.initiator,
      ...this.workspaceIdentity(ctx, request),
      ...(targetId !== undefined ? { targetId } : {}),
      policyAuthorized: extra.policyAuthorized ?? snapshot.authorized,
      ...((extra.policyDenialReason ?? snapshot.denialReason) !== undefined
        ? { policyDenialReason: extra.policyDenialReason ?? snapshot.denialReason }
        : {}),
      ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
      ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
      outputTruncated: extra.outputTruncated ?? false,
      commandCapture: snapshot.effectiveConfig.audit.commandCapture,
      ...this.commandIdentity(request),
      ...(extra.errorSummary !== undefined ? { errorSummary: extra.errorSummary } : {}),
    };
    this.options.audit.write(record);
  }

  /** Is this workspace itself a DevContainer project? (injectable for tests) */
  private projectProbe(workspace: string): boolean {
    return (this.options.workspaceHasConfig ?? workspaceHasConfig)(workspace);
  }

  /**
   * What the record says about *where* the operation happened: the executed workspace
   * is the bound target, and the request's cwd is recorded alongside it when the caller
   * stood somewhere else. Without a bound context (pre-bind denials) the request's
   * workspace is all there is.
   */
  private workspaceIdentity(
    ctx: ExecutionContext | undefined,
    request: { workspace?: string },
  ): { workspace?: string; requestedCwd?: string } {
    if (ctx === undefined) {
      return request.workspace !== undefined ? { workspace: request.workspace } : {};
    }
    if (request.workspace === undefined || canonicalWorkspaceKey(request.workspace) === canonicalWorkspaceKey(ctx.workspaceKey)) {
      return { workspace: ctx.workspaceKey };
    }
    return { workspace: ctx.workspaceKey, requestedCwd: request.workspace };
  }

  private commandIdentity(request: {
    operation: OperationKind;
    cmd?: string;
    args?: readonly string[];
  }): { commandFingerprint?: string; commandText?: string } {
    return commandIdentityFor([request.cmd ?? "", ...(request.args ?? [])], this.options.config.audit.commandCapture);
  }

  private asAuditError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * Is this a confirmation a rebuild may act on?
 *
 * The token only has to be non-empty: what makes a confirmation FRESH is that an interactive caller
 * constructed it after a human answered `ctx.ui.confirm`, which no other caller can do. The binding
 * that matters is the workspace, because that is the scope of the removal the CLI performs.
 */
function matchesRebuildConfirmation(
  workspaceKey: string,
  confirmation: RebuildConfirmation | undefined,
): boolean {
  if (confirmation === undefined) return false;
  return confirmation.token.length >= 1 && canonicalWorkspaceKey(confirmation.workspaceKey) === workspaceKey;
}
/** Convenience for building the shell form of a routed bash command. */
export function shellForm(cmd: string): { cmd: string; args: readonly string[] } {
  return { cmd: "/bin/sh", args: ["-lc", cmd] };
}
