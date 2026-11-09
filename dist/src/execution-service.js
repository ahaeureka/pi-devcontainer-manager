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
import { isWithinWorkspace } from "./workspace-path.js";
import { detectHostPathOnContainerSurface } from "./routing-guard.js";
import { classifyLifecycleFailure } from "./lifecycle-diagnostics.js";
export class ExecutionService {
    options;
    clock;
    /**
     * Lifecycle operations currently running, keyed by workspace.
     *
     * Two sessions can point at the same workspace and both call `up`: each spawns its own
     * `devcontainer up` + `docker buildx build` for the SAME image, which doubles the work and — observed on a real
     * project — left both clients stalled on one build while a fresh fetch of the same mirror was fast. Refusing the
     * duplicate is the honest answer: one operation, one owner, and a message that says what is already running.
     */
    lifecycleInFlight = new Map();
    constructor(options) {
        this.options = options;
        this.clock = options.clock ?? (() => new Date().toISOString());
    }
    /**
     * Claim the single lifecycle slot for `workspace`, or refuse with a typed, actionable error.
     *
     * Only the operations that BUILD or RECREATE (up/build/rebuild) take the slot: exec/stop/remove are short and
     * are governed by their own gates. The returned function releases the slot and is safe to call twice.
     */
    claimLifecycleSlot(workspace, operation) {
        const key = canonicalWorkspaceKey(workspace);
        const running = this.lifecycleInFlight.get(key);
        if (running !== undefined) {
            const elapsedSeconds = Math.max(0, Math.round((Date.now() - running.startedAt) / 1000));
            throw new RuntimeError({
                kind: "lifecycle-in-flight",
                message: `\`${running.operation}\` is already running for ${workspace} (started ${elapsedSeconds}s ago), ` +
                    `so this \`${operation}\` was not started.`,
                remedy: "Wait for the running operation to finish (its progress is in the operation log: /devcontainer status " +
                    "names the file), or let it fail, then retry. Two concurrent operations on one workspace build the same " +
                    "image twice and can stall each other.",
            });
        }
        this.lifecycleInFlight.set(key, { operation, startedAt: Date.now() });
        return () => {
            if (this.lifecycleInFlight.get(key)?.operation === operation)
                this.lifecycleInFlight.delete(key);
        };
    }
    async exec(request) {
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
        let ctx;
        try {
            const currentStatus = this.options.targetStore.snapshot().status;
            // The three statuses the hook may fix: an empty store, and the two parked by reality (see the option's
            // doc). Everything else keeps its own typed refusal untouched.
            if (currentStatus === "none" || currentStatus === "selected-stopped" || currentStatus === "selected-missing") {
                await this.options.autoSelect?.(request.workspace);
            }
            ctx = this.options.targetStore.bind();
        }
        catch (error) {
            this.audit(snapshot, undefined, { operation: request.operation, initiator: request.initiator, workspace: request.workspace }, { outputTruncated: false, errorSummary: this.asAuditError(error).message });
            throw error;
        }
        // REVERSE routing guard: this is the STRUCTURED container surface, so every element of its argv is
        // known verbatim. A request that names the HOST workspace path is about to be handed to the
        // container, where that path either does not exist or exists for a different reason — refuse it
        // and name the container path to use instead. Routed-shell text is deliberately NOT inspected: the
        // Phase-5 review established that a heuristic over shell text cannot be made safe.
        // Read ONCE and reuse: the guard below needs it and the presentation further down must not pay a second
        // registry read (a time gap no cache can bridge — adversarial review).
        let mapping;
        if (request.operation === "container-exec" && this.options.mappingFor !== undefined) {
            // The mapping comes from a registry read (which can fail: a Docker probe), and a failure here
            // must land on a channel someone reads rather than escaping unaudited.
            try {
                mapping = await this.options.mappingFor(ctx.workspaceKey);
            }
            catch (error) {
                this.audit(snapshot, ctx, { operation: request.operation, initiator: request.initiator, workspace: request.workspace }, { outputTruncated: false, errorSummary: this.asAuditError(error).message });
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
                this.audit(snapshot, ctx, {
                    operation: request.operation,
                    initiator: request.initiator,
                    workspace: request.workspace,
                    cmd: request.cmd,
                    args: request.args,
                }, { policyAuthorized: false, policyDenialReason: "host-path-on-container", outputTruncated: false, errorSummary: error.message });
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
        const environment = buildChildEnvironment(request.environment, snapshot.effectiveConfig.environmentAllowlist);
        // Harness-declared values are merged AFTER the filtered set, so an allowlisted inherited value
        // cannot shadow an explicit one (and vice versa the explicit value always wins, which is what
        // "the caller asked for this command's environment" means).
        const delivered = { ...environment, ...(request.explicitEnvironment ?? {}) };
        const remoteEnv = Object.keys(delivered).length > 0 ? delivered : undefined;
        let result;
        try {
            result = await this.options.devcontainer.exec(ctx.workspaceKey, ctx.candidateId, request.cmd, request.args, {
                ...(ctx.configPath !== undefined ? { configPath: ctx.configPath } : {}),
                ...(remoteEnv !== undefined ? { remoteEnv } : {}),
                ...(request.signal !== undefined ? { signal: request.signal } : {}),
            });
        }
        catch (error) {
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
        const presentedWorkspace = mapping !== undefined
            ? (hostToContainer(ctx.workspaceKey, mapping) ?? ctx.workspaceKey)
            : this.options.resolveContainerWorkspace !== undefined
                ? (await this.options.resolveContainerWorkspace(ctx.workspaceKey)) ?? ctx.workspaceKey
                : ctx.workspaceKey;
        const outcome = {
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
    async up(request) {
        // One owner per workspace: a second concurrent build of the same image doubles the work and can
        // leave both clients stalled (see `claimLifecycleSlot`). Refused with a friendly, typed message.
        const release = this.claimLifecycleSlot(request.workspace, "up");
        try {
            return await this.runUp(request);
        }
        finally {
            release();
        }
    }
    async runUp(request) {
        const startedAt = Date.now();
        const lifecycleLog = this.startLifecycleLog("up", request.workspace);
        let snapshot;
        try {
            snapshot = this.authorize({
                operation: "up",
                initiator: request.initiator,
                workspace: request.workspace,
            });
        }
        catch (error) {
            this.finishLifecycleLog(lifecycleLog, startedAt, error);
            throw this.withFailureDiagnostic(error, lifecycleLog, "up", startedAt);
        }
        let result;
        try {
            result = await this.options.devcontainer.up(request.workspace, {
                ...(request.dockerPath !== undefined ? { dockerPath: request.dockerPath } : {}),
                ...(request.configPath !== undefined ? { configPath: request.configPath } : {}),
                ...(request.signal !== undefined ? { signal: request.signal } : {}),
                ...(lifecycleLog !== undefined ? { lifecycleLog } : {}),
            });
        }
        catch (error) {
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
    async rebuild(request) {
        // One owner per workspace: a second concurrent build of the same image doubles the work and can
        // leave both clients stalled (see `claimLifecycleSlot`). Refused with a friendly, typed message.
        const release = this.claimLifecycleSlot(request.workspace, "rebuild");
        try {
            return await this.runRebuild(request);
        }
        finally {
            release();
        }
    }
    async runRebuild(request) {
        const startedAt = Date.now();
        const lifecycleLog = this.startLifecycleLog("rebuild", request.workspace);
        let snapshot;
        try {
            snapshot = this.authorize({
                operation: "rebuild",
                initiator: request.initiator,
                workspace: request.workspace,
            });
        }
        catch (error) {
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
                instruction: "Rebuild REPLACES the workspace's container, so it needs an interactive confirmation: run /devcontainer rebuild from a session with a UI.",
            };
        }
        let result;
        try {
            result = await this.options.devcontainer.up(request.workspace, {
                removeExistingContainer: true,
                ...(request.dockerPath !== undefined ? { dockerPath: request.dockerPath } : {}),
                ...(request.configPath !== undefined ? { configPath: request.configPath } : {}),
                ...(request.noCache === true ? { noCache: true } : {}),
                ...(request.signal !== undefined ? { signal: request.signal } : {}),
                ...(lifecycleLog !== undefined ? { lifecycleLog } : {}),
            });
        }
        catch (error) {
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
    async build(request) {
        // One owner per workspace: a second concurrent build of the same image doubles the work and can
        // leave both clients stalled (see `claimLifecycleSlot`). Refused with a friendly, typed message.
        const release = this.claimLifecycleSlot(request.workspace, "build");
        try {
            return await this.runBuild(request);
        }
        finally {
            release();
        }
    }
    async runBuild(request) {
        const startedAt = Date.now();
        const lifecycleLog = this.startLifecycleLog("build", request.workspace);
        let snapshot;
        try {
            snapshot = this.authorize({
                operation: "build",
                initiator: request.initiator,
                workspace: request.workspace,
            });
        }
        catch (error) {
            this.finishLifecycleLog(lifecycleLog, startedAt, error);
            throw this.withFailureDiagnostic(error, lifecycleLog, "build", startedAt);
        }
        let result;
        try {
            result = await this.options.devcontainer.build(request.workspace, {
                ...(request.dockerPath !== undefined ? { dockerPath: request.dockerPath } : {}),
                ...(request.configPath !== undefined ? { configPath: request.configPath } : {}),
                ...(request.noCache === true ? { noCache: true } : {}),
                ...(request.imageName !== undefined ? { imageName: request.imageName } : {}),
                ...(request.signal !== undefined ? { signal: request.signal } : {}),
                ...(lifecycleLog !== undefined ? { lifecycleLog } : {}),
            });
        }
        catch (error) {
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
    async lifecycle(request) {
        const startedAt = Date.now();
        const lifecycleLog = this.startLifecycleLog(request.operation, request.workspace);
        let snapshot;
        try {
            snapshot = this.authorize({
                operation: request.operation,
                initiator: request.initiator,
                workspace: request.workspace,
            });
        }
        catch (error) {
            this.finishLifecycleLog(lifecycleLog, startedAt, error);
            throw this.withFailureDiagnostic(error, lifecycleLog, request.operation, startedAt);
        }
        let verifiedId;
        try {
            verifiedId = this.bindContainer(request.container.id);
        }
        catch (error) {
            this.finishLifecycleLog(lifecycleLog, startedAt, error);
            this.audit(snapshot, undefined, request, {
                durationMs: Date.now() - startedAt,
                exitCode: null,
                outputTruncated: false,
                errorSummary: this.asAuditError(error).message,
            });
            throw this.withFailureDiagnostic(error, lifecycleLog, request.operation, startedAt);
        }
        let result;
        try {
            result = await this.options.dockerLifecycle[request.operation](request.container, request.confirmation, ...(lifecycleLog !== undefined ? [{ lifecycleLog }] : []));
        }
        catch (error) {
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
        }
        else {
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
    async logs(request) {
        const snapshot = this.authorize({
            operation: "logs",
            initiator: request.initiator,
            workspace: request.workspace,
        });
        const startedAt = Date.now();
        let verifiedId;
        try {
            verifiedId = this.bindContainer(request.containerId);
        }
        catch (error) {
            // Refused, and recorded — without ever writing the caller's identity as the target.
            this.audit(snapshot, undefined, { operation: "logs", initiator: request.initiator, workspace: request.workspace }, {
                durationMs: Date.now() - startedAt,
                exitCode: null,
                outputTruncated: false,
                errorSummary: this.asAuditError(error).message,
            });
            throw error;
        }
        let result;
        try {
            result = await this.options.dockerLifecycle.logs(request.containerId, {
                ...(request.tail !== undefined ? { tail: request.tail } : {}),
                ...(request.signal !== undefined ? { signal: request.signal } : {}),
            });
        }
        catch (error) {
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
    bindContainer(containerId) {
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
    startLifecycleLog(operation, workspacePath) {
        return this.options.lifecycleLogs?.start({ operation, workspacePath });
    }
    /**
     * Stamp a lifecycle failure with its safe, model-facing packet.
     *
     * The transcript is already finalized by the caller; this only classifies. It never reads the transcript, so it
     * cannot leak captured output, and it returns the same error object so nothing about the existing failure
     * contract changes.
     */
    withFailureDiagnostic(error, log, operation, startedAt) {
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
    finishLifecycleLog(log, startedAt, error) {
        if (log === undefined)
            return;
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
    authorize(input) {
        const now = () => new Date(this.clock());
        const snapshot = evaluatePolicy(this.options.config, input, now);
        if (!snapshot.authorized) {
            this.audit(snapshot, undefined, {
                operation: input.operation,
                initiator: input.initiator,
                ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
            }, { outputTruncated: false });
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
    denialGuidance(reason, workspace) {
        if (reason !== "workspace-not-allowed")
            return { remedy: "Review workspace-root, environment, destructive, and host-execution policy." };
        const roots = this.options.config.allowedWorkspaceRoots;
        const cwd = this.options.policyContext?.sessionCwd;
        const globalPath = this.options.policyContext?.globalConfigPath;
        const facts = [
            workspace !== undefined ? `requested workspace: ${workspace}` : undefined,
            cwd !== undefined ? `session cwd (always allowed): ${cwd}` : undefined,
            roots.length > 0 ? `allowed roots: ${roots.join(", ")}` : "allowed roots: (only the session cwd)",
        ].filter((line) => line !== undefined);
        return {
            detail: facts.join("\n"),
            remedy: "A container is only operated on when its workspace is the session cwd, a directory beneath it, or one " +
                "listed in allowedWorkspaceRoots. Start Pi in the project (or its parent) that contains .devcontainer, " +
                `or add that directory to allowedWorkspaceRoots in the GLOBAL config (${globalPath ?? "<agent dir>/extensions/pi-devcontainer-manager.json"}) ` +
                "— a project config can only narrow that list — then run /reload.",
        };
    }
    audit(snapshot, ctx, request, extra, targetIdOverride) {
        const targetId = targetIdOverride ?? ctx?.candidateId;
        const record = {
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
    projectProbe(workspace) {
        return (this.options.workspaceHasConfig ?? workspaceHasConfig)(workspace);
    }
    /**
     * What the record says about *where* the operation happened: the executed workspace
     * is the bound target, and the request's cwd is recorded alongside it when the caller
     * stood somewhere else. Without a bound context (pre-bind denials) the request's
     * workspace is all there is.
     */
    workspaceIdentity(ctx, request) {
        if (ctx === undefined) {
            return request.workspace !== undefined ? { workspace: request.workspace } : {};
        }
        if (request.workspace === undefined || canonicalWorkspaceKey(request.workspace) === canonicalWorkspaceKey(ctx.workspaceKey)) {
            return { workspace: ctx.workspaceKey };
        }
        return { workspace: ctx.workspaceKey, requestedCwd: request.workspace };
    }
    commandIdentity(request) {
        return commandIdentityFor([request.cmd ?? "", ...(request.args ?? [])], this.options.config.audit.commandCapture);
    }
    asAuditError(error) {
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
function matchesRebuildConfirmation(workspaceKey, confirmation) {
    if (confirmation === undefined)
        return false;
    return confirmation.token.length >= 1 && canonicalWorkspaceKey(confirmation.workspaceKey) === workspaceKey;
}
/** Convenience for building the shell form of a routed bash command. */
export function shellForm(cmd) {
    return { cmd: "/bin/sh", args: ["-lc", cmd] };
}
//# sourceMappingURL=execution-service.js.map