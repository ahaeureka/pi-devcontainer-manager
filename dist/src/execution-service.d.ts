import type { AuditWriter } from "./audit.js";
import type { EffectiveConfig, Initiator, OperationKind } from "./types.js";
import type { TargetStore } from "./target-store.js";
import type { DevcontainerAdapter } from "./runtime/devcontainer-adapter.js";
import type { DockerLifecycleAdapter, LifecycleConfirmation, LifecycleResult } from "./runtime/docker-lifecycle.js";
import type { DockerContainer } from "./runtime/docker-adapter.js";
import { type HostToContainerMapping } from "./routing-guard.js";
import type { LifecycleLogWriter } from "./lifecycle-log.js";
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
export type RebuildServiceResult = {
    readonly status: "confirmation-required";
    readonly workspaceKey: string;
    readonly containerId?: string;
    /** What the operator must do to proceed. */
    readonly instruction: string;
} | {
    readonly status: "done";
    readonly outcome: UpBuildOutcome;
};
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
    readonly policyContext?: {
        readonly sessionCwd?: string;
        readonly globalConfigPath?: string;
    };
}
export declare class ExecutionService {
    private readonly options;
    private readonly clock;
    /**
     * Lifecycle operations currently running, keyed by workspace.
     *
     * Two sessions can point at the same workspace and both call `up`: each spawns its own
     * `devcontainer up` + `docker buildx build` for the SAME image, which doubles the work and — observed on a real
     * project — left both clients stalled on one build while a fresh fetch of the same mirror was fast. Refusing the
     * duplicate is the honest answer: one operation, one owner, and a message that says what is already running.
     */
    private readonly lifecycleInFlight;
    constructor(options: ExecutionServiceOptions);
    /**
     * Claim the single lifecycle slot for `workspace`, or refuse with a typed, actionable error.
     *
     * Only the operations that BUILD or RECREATE (up/build/rebuild) take the slot: exec/stop/remove are short and
     * are governed by their own gates. The returned function releases the slot and is safe to call twice.
     */
    private claimLifecycleSlot;
    exec(request: ExecRequest): Promise<ExecOutcome>;
    up(request: UpBuildRequest): Promise<UpBuildOutcome>;
    private runUp;
    /**
     * Delete the workspace's existing container and recreate it from the configuration as it is now.
     *
     * The confirmation is required UNCONDITIONALLY, not only when the caller happened to resolve a
     * container: that lookup can be stale (a container created outside the extension, a registry read
     * that raced), and a gate whose strength depends on a discovery result is one more thing to get
     * wrong. The flag this runs is unconditional too.
     */
    rebuild(request: RebuildRequest): Promise<RebuildServiceResult>;
    private runRebuild;
    build(request: UpBuildRequest): Promise<UpBuildOutcome>;
    private runBuild;
    lifecycle(request: LifecycleRequest): Promise<LifecycleServiceResult>;
    /**
     * Bounded container logs, routed through the shared service so the read is
     * policy-checked and audited like every other operation (it previously
     * bypassed both).
     */
    logs(request: {
        initiator: Initiator;
        workspace: string;
        containerId: string;
        tail?: number;
        signal?: AbortSignal;
    }): Promise<{
        exitCode: number | null;
        output: string;
        truncated: boolean;
    }>;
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
    private bindContainer;
    /**
     * Frozen policy gate before target resolution or spawn.
     *
     * A DENIED attempt is itself an auditable event: policy probes (workspace,
     * environment, destructive, host-exec) are recorded before the typed error is
     * thrown, so denials are visible in the audit trail instead of silently
     * absent. Denied environment VALUES are never recorded.
     */
    private startLifecycleLog;
    /**
     * Stamp a lifecycle failure with its safe, model-facing packet.
     *
     * The transcript is already finalized by the caller; this only classifies. It never reads the transcript, so it
     * cannot leak captured output, and it returns the same error object so nothing about the existing failure
     * contract changes.
     */
    private withFailureDiagnostic;
    private finishLifecycleLog;
    private authorize;
    /**
     * Turn a denial reason into the facts and the fix.
     *
     * `workspace-not-allowed` was the one an operator could not act on: the message named neither the workspace, nor
     * the allowed set, nor the file to edit — and the allowed set is "session cwd plus configured roots", which is not
     * guessable. The other reasons keep their existing generic remedy.
     */
    private denialGuidance;
    private audit;
    /** Is this workspace itself a DevContainer project? (injectable for tests) */
    private projectProbe;
    /**
     * What the record says about *where* the operation happened: the executed workspace
     * is the bound target, and the request's cwd is recorded alongside it when the caller
     * stood somewhere else. Without a bound context (pre-bind denials) the request's
     * workspace is all there is.
     */
    private workspaceIdentity;
    private commandIdentity;
    private asAuditError;
}
/** Convenience for building the shell form of a routed bash command. */
export declare function shellForm(cmd: string): {
    cmd: string;
    args: readonly string[];
};
//# sourceMappingURL=execution-service.d.ts.map