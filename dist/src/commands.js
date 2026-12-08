import { displayProgram } from "./policy.js";
import { RuntimeError, errorKindOf } from "./errors.js";
import { isWorkspaceAllowed, isEnvironmentAllowed } from "./policy.js";
import { combineCommandOutput } from "./tool-output.js";
import { canonicalWorkspaceKey } from "./workspace-path.js";
import { configCandidatesOf, configPathOf, containerStateOf, primaryCandidate, primaryConfigOf } from "./registry-entry.js";
import { renderLifecycleDiagnostic } from "./lifecycle-diagnostics.js";
import { describeLifecycleProgress } from "./lifecycle-progress.js";
import { SELECTION_ENTRY_KIND, SELECTION_PAYLOAD_VERSION } from "./selection-state.js";
import { needsExplicitConfig } from "./runtime/devcontainer-adapter.js";
/**
 * Deliver a command handler's rendered result to the operator.
 *
 * Pi's command dispatcher ignores a handler's return value — `_tryExecuteExtensionCommand` is
 * `return await command.handler(args, ctx), true` — so a handler that only returns `{ text }`
 * produced no output whatsoever: `/devcontainer list`, `status`, `logs` and the rest were silent
 * even though `CommandResult` is documented as "Markdown rendered into the TUI". The extension
 * owns the UI, so it renders the text through the same channel the handlers' own messages use.
 */
export function displayCommandResult(result, notify) {
    if (result.text.length > 0)
        notify(result.text, "info");
}
/** Generate a fresh opaque confirmation token for a destructive action. */
export function generateConfirmationToken() {
    return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
function tokenFor(services) {
    return services.generateToken !== undefined ? services.generateToken() : generateConfirmationToken();
}
/** Render the selection + registry state as a compact status block. */
export function renderStatus(snapshot, entries, config, hostRuns, lifecycleLogs) {
    const lines = [];
    lines.push(`**DevContainer target:** ${snapshot.status}`);
    if (snapshot.workspaceKey !== undefined)
        lines.push(`workspace: \`${snapshot.workspaceKey}\``);
    if (snapshot.candidateId !== undefined)
        lines.push(`candidate: \`${snapshot.candidateId}\``);
    if (snapshot.detail !== undefined)
        lines.push(`detail: ${snapshot.detail}`);
    lines.push("");
    lines.push(`**Registry (${entries.length}):**`);
    for (const entry of entries) {
        const state = containerStateOf(entry) ?? "config-only";
        const marker = entry.workspacePath === snapshot.workspaceKey ? " ▸" : "";
        lines.push(`- \`${entry.workspacePath}\` [${state}]${marker}`);
    }
    lines.push("");
    lines.push(`route: \`${config.routeMode}\` · maxTimeout: ${config.maxTimeoutSeconds}s · maxOutput: ${(config.maxOutputBytes / 1024).toFixed(0)}KiB`);
    if (hostRuns !== undefined)
        lines.push(`host runs: ${hostRuns.summary()}`);
    const lifecycleLog = lifecycleLogs?.latestRun();
    if (lifecycleLog !== undefined) {
        const state = lifecycleLog.outcome?.state ?? (lifecycleLog.persisted === true ? "previous" : "running");
        const at = lifecycleLog.completedAt ?? lifecycleLog.startedAt;
        lines.push(`lifecycle log: \`${lifecycleLog.path}\` (${lifecycleLog.operation} · ${state}${at === undefined ? "" : ` · ${at}`})`);
    }
    const lifecycleWarning = lifecycleLogs?.latestWarning?.();
    if (lifecycleWarning !== undefined)
        lines.push(`lifecycle log warning: ${lifecycleWarning}`);
    return lines.join("\n");
}
/** Resolve a selection state back into the store, or return an error text. */
export async function applySelection(services, target, ctx) {
    await services.targetStore.select(target);
    const snapshot = services.targetStore.snapshot();
    // Persist selection intent whenever the workspace key is known (running,
    // stopped, config-only, or missing) so `/reload` restores the target even
    // before it is running (End-State `use project-b` flow).
    const workspaceKey = snapshot.workspaceKey;
    if (workspaceKey === undefined)
        return undefined;
    ctx.persistSelection?.({
        version: SELECTION_PAYLOAD_VERSION,
        state: "selected",
        workspaceKey,
        ...(snapshot.candidateId !== undefined ? { candidateId: snapshot.candidateId } : {}),
        // Persist the configuration the operator selected: without it a reload silently fell back to
        // the workspace's primary config for the mapping, the prompt context and the host-path guard
        // (review finding L1-04).
        ...(snapshot.configPath !== undefined ? { configPath: snapshot.configPath } : {}),
        selectedAt: new Date().toISOString(),
    });
    return establishedTarget(snapshot);
}
/**
 * Reduce a store snapshot to the metadata that may engage the session surfaces.
 *
 * `selected-valid` is usable now; `selected-stopped` is a target the operator chose whose commands
 * fail closed with the `/devcontainer up` remedy. Everything else (`none`, `selected-missing`,
 * `selected-ambiguous`, `selected-policy-denied`, `refreshing`) must not take over `bash`.
 */
export function establishedTarget(selection) {
    if (selection.workspaceKey === undefined)
        return undefined;
    if (selection.status !== "selected-valid" && selection.status !== "selected-stopped")
        return undefined;
    const candidateId = selection.candidate?.id ?? selection.candidateId;
    return {
        workspaceKey: selection.workspaceKey,
        ...(candidateId !== undefined ? { candidateId } : {}),
    };
}
/** Build the selection record from a registry entry + chosen candidate id. */
export function selectionFor(entry, candidateId, configPath) {
    // The state must belong to the SELECTED container, not to the workspace's primary one: picking a
    // stopped sibling of a running primary used to record `running` (and the reverse recorded
    // `stopped`, so a runnable target answered `target-stopped`). Found by the fourth adversarial pass.
    const state = candidateId !== undefined
        ? entry.containerCandidates.find((candidate) => candidate.id === candidateId)?.state ?? containerStateOf(entry) ?? "exited"
        : containerStateOf(entry) ?? "exited";
    // A named configuration (or the legacy root form) is invisible to the CLI's own
    // lookup, so it must travel with the operation. Only a DISCOVERED path is ever
    // carried — a caller cannot smuggle an arbitrary `--config` into the argv — and the
    // default-lookup forms stay flag-free so today's argv is unchanged.
    const resolvedConfig = configPath !== undefined
        ? candidatesOf(entry).find((candidate) => candidate.configPath === configPath)?.configPath
        : entry.kind === "config" && needsExplicitConfig(entry.primaryConfig.configKind)
            ? entry.primaryConfig.configPath
            : undefined;
    // More than one running container for this workspace: Docker result order
    // must never decide the target. Fail closed until an explicit id is given.
    if (entry.ambiguous === true && candidateId === undefined) {
        const ids = entry.containerCandidates.map((c) => c.id).join(", ");
        return {
            status: "selected-ambiguous",
            workspaceKey: entry.workspacePath,
            detail: `Multiple running containers for ${entry.workspacePath}${ids.length > 0 ? `: ${ids}` : ""}. Select one explicitly.`,
        };
    }
    const candidate = candidateId !== undefined
        ? {
            id: candidateId,
            name: candidateId,
            workspaceKey: entry.workspacePath,
            state,
            status: state === "running" ? "running" : "stopped",
            ...(resolvedConfig !== undefined ? { configPath: resolvedConfig } : {}),
        }
        : undefined;
    return {
        status: state === "running" ? "selected-valid" : "selected-stopped",
        ...(candidate !== undefined ? { candidate } : {}),
        workspaceKey: entry.workspacePath,
        ...(state === "running" ? {} : { detail: `Target ${entry.workspacePath} is not running; run /devcontainer up.` }),
    };
}
/**
 * Re-resolve a selection hint against the CURRENT registry.
 *
 * Used by session restore and `/devcontainer up` so a persisted or config-only
 * selection actually becomes usable instead of staying `selected-missing` /
 * `selected-stopped` forever. Matching is by canonical workspace key; a
 * persisted candidate id informs the choice but never overrides the ambiguity
 * check — several running containers still fail closed.
 */
export async function reconcileSelection(services, ctx, hint, 
/**
 * Registry entries the caller already fetched. `/devcontainer up` resolves the target
 * through the registry before starting, so discovering again here would run the host
 * scan and `docker ps` twice for one command (review finding on revision-8e6c0670).
 */
preloaded) {
    const entries = preloaded ?? (await services.registry()).entries;
    const key = canonicalWorkspaceKey(hint.workspaceKey);
    const entry = entries.find((e) => canonicalWorkspaceKey(e.workspacePath) === key);
    if (entry === undefined) {
        const missing = {
            status: "selected-missing",
            workspaceKey: hint.workspaceKey,
            detail: "Selection restored from session; target not found. Run /devcontainer list.",
        };
        await services.targetStore.select(missing);
        return missing;
    }
    // A persisted container ID is a HINT, never an authority: IDs are ephemeral across rebuilds
    // (the record says so itself). Trust it only while the fresh registry still offers it —
    // otherwise resolve the workspace's CURRENT candidate instead. Docker result order still never
    // decides an ambiguous workspace (review finding L1-03).
    const persisted = hint.candidateId;
    const offered = persisted !== undefined && entry.containerCandidates.some((candidate) => candidate.id === persisted);
    const usableId = entry.ambiguous ? undefined : offered ? persisted : primaryCandidate(entry)?.id;
    // A caller that does not name a configuration (a restored hint, `/devcontainer up`, the `list`
    // repair) must not DROP the one this workspace already has selected: falling back to the
    // discovered primary there silently reverted the operator's choice and re-persisted it — the
    // exact regression L1-04 exists to prevent.
    const current = services.targetStore.snapshot();
    const carriedConfig = hint.configPath ??
        (current.workspaceKey !== undefined &&
            canonicalWorkspaceKey(current.workspaceKey) === canonicalWorkspaceKey(hint.workspaceKey)
            ? current.configPath
            : undefined);
    // `selectionFor` validates the requested configuration against the workspace's DISCOVERED
    // candidates, so a configuration that was renamed or removed since the record was written drops
    // back to the discovered primary instead of travelling into the CLI's argv (L1-04).
    const selection = selectionFor(entry, usableId, carriedConfig);
    await services.targetStore.select(selection);
    if (selection.workspaceKey !== undefined) {
        ctx.persistSelection?.({
            version: SELECTION_PAYLOAD_VERSION,
            state: "selected",
            workspaceKey: selection.workspaceKey,
            ...(selection.candidate?.id !== undefined ? { candidateId: selection.candidate.id } : {}),
            ...(selection.candidate?.configPath !== undefined ? { configPath: selection.candidate.configPath } : {}),
            selectedAt: new Date().toISOString(),
        });
    }
    return selection;
}
/**
 * Split `/devcontainer rebuild [<path>] [--config <name|path>] [--no-cache]`.
 *
 * `--config` is left to `parseUseArgs` (shared with `use`/`up`/`build`); `--no-cache` is stripped
 * FIRST, because `parseUseArgs` treats anything it does not know as the workspace selector — the flag
 * would become a path and resolve to `no-candidate`.
 */
export function parseRebuildArgs(args) {
    const noCache = /(?:^|\s)--no-cache(?=\s|$)/.test(args);
    return { args: args.replace(/(?:^|\s)--no-cache(?=\s|$)/g, " ").trim(), noCache };
}
/**
 * The registry entry for a workspace, by canonical key.
 *
 * One implementation: `use` and `up`/`build`/`rebuild` all ask the same question, and three copies of
 * the same comparison is how their answers drift apart.
 */
function entryOf(entries, workspace) {
    const key = canonicalWorkspaceKey(workspace);
    return entries.find((entry) => canonicalWorkspaceKey(entry.workspacePath) === key);
}
/** Every container id the registry already knows for a workspace. */
function knownContainerIds(entries, workspace) {
    const entry = entryOf(entries, workspace);
    return new Set(entry !== undefined ? entry.containerCandidates.map((candidate) => candidate.id) : []);
}
/** The container a `rebuild` would replace, as discovery sees it (undefined when there is none). */
function primaryCandidateOf(entries, workspace) {
    const entry = entryOf(entries, workspace);
    return entry !== undefined ? primaryCandidate(entry) : undefined;
}
/** Split `/devcontainer use <selector> [--config <name|path>]`. */
export function parseUseArgs(args) {
    const match = /(?:^|\s)--config(?:=|\s+)(\S+)/.exec(args);
    const config = match?.[1];
    const selector = args.replace(/(?:^|\s)--config(?:=|\s+)\S+/g, " ").trim();
    return { selector, ...(config !== undefined ? { config } : {}) };
}
/** Operator-facing name: `<name>` for a named configuration, else `default`. */
function selectorNameOf(candidate) {
    if (candidate.configKind !== ".devcontainer/<name>/devcontainer.json")
        return "default";
    const parts = candidate.configPath.split("/");
    return parts[parts.length - 2] ?? "default";
}
/**
 * Every configuration discovered for one workspace.
 *
 * A container-only entry has none, so the union accessor answers `[]` — the invariant the old
 * `entry.configPath: ""` sentinel was there to encode (review finding L4-04).
 */
function candidatesOf(entry) {
    return configCandidatesOf(entry);
}
/**
 * The configuration `up`/`build` should hand the CLI, most explicit source first: the
 * operator's `--config` selector, the configuration already selected for that
 * workspace, then the workspace's highest-priority discovered form.
 *
 * Every path returned comes from the discovered candidate set, so no caller can put an
 * arbitrary path into the CLI's `--config`.
 */
export function configPathFor(entry, requested) {
    if (requested.selector !== undefined)
        return resolveConfigCandidate(entry, requested.selector);
    const { selectedConfigPath, selectedWorkspaceKey } = requested;
    if (selectedConfigPath !== undefined &&
        selectedWorkspaceKey !== undefined &&
        canonicalWorkspaceKey(selectedWorkspaceKey) === canonicalWorkspaceKey(entry.workspacePath)) {
        const validated = resolveConfigCandidate(entry, selectedConfigPath);
        if (validated.ok)
            return validated;
    }
    const primary = primaryConfigOf(entry);
    return {
        ok: true,
        ...(primary !== undefined && needsExplicitConfig(primary.configKind) ? { configPath: primary.configPath } : {}),
    };
}
/** Resolve a `--config` selector against every configuration of one workspace. */
export function resolveConfigCandidate(entry, requested) {
    const discovered = candidatesOf(entry);
    for (const candidate of discovered) {
        if (candidate.configPath === requested || selectorNameOf(candidate) === requested) {
            return { ok: true, configPath: candidate.configPath };
        }
    }
    const available = discovered.map((candidate) => selectorNameOf(candidate));
    return {
        ok: false,
        text: `[no-candidate] Unknown configuration \`${requested}\` for \`${entry.workspacePath}\`.\nAvailable: ${available.length > 0 ? available.map((name) => `\`${name}\``).join(", ") : "(none)"}.`,
    };
}
/**
 * Emit a progress notice while a long lifecycle operation runs.
 *
 * `/devcontainer up|build|rebuild` only render when the handler returns, so a long build looks like a no-op. The
 * notice reports elapsed time, log size and how long the log has been idle — never captured output.
 */
function startProgressNotices(services, ctx, operation, workspace, intervalMs = 20_000) {
    const startedAt = Date.now();
    const timer = setInterval(() => {
        const progress = services.lifecycleLogs?.progress?.();
        const message = describeLifecycleProgress({
            operation,
            workspace,
            elapsedMs: Date.now() - startedAt,
            ...(progress !== undefined
                ? { logPath: progress.path, logBytes: progress.bytes, idleMs: progress.idleMs }
                : {}),
        });
        try {
            ctx.ui.notify(message, "info");
        }
        catch {
            // A failing UI must never break the operation it is reporting on.
        }
    }, intervalMs);
    // Do not hold the host process open on its own.
    timer.unref?.();
    return () => clearInterval(timer);
}
export const VERB_HELP = [
    {
        verb: "list",
        summary: "Show discovered projects + containers and the current target",
        usage: "/devcontainer list",
        notes: ["Also repairs a selection whose container disappeared since it was made."],
        toolReachable: true,
    },
    {
        verb: "status",
        summary: "Same status block, plus this session's host-command attempt count",
        usage: "/devcontainer status",
        notes: ["Read-only; no discovery of new projects beyond the cached registry read."],
        toolReachable: true,
    },
    {
        verb: "use",
        summary: "Select the execution target for this session",
        usage: "/devcontainer use [<workspace>|<container-id>] [--config <name|path>]",
        notes: [
            "No argument: interactive picker.",
            "A workspace with 2+ running containers offers a container picker; an explicit container id also works headlessly.",
            "The selection is persisted in the session, so /reload restores it.",
            "Naming a workspace that is not a DevContainer project switches the session onto that project's container.",
            "--config picks among several configurations of one workspace.",
        ],
        toolReachable: true,
    },
    {
        verb: "restart",
        summary: "Start the selected container again with `docker start` — no build, no image change",
        usage: "/devcontainer restart",
        notes: [
            "This is the verb for 'the container stopped (reboot, stop, Docker restart) and I want it back'.",
            "It never builds or recreates: one `docker start` against the already-configured container.",
            "It does NOT read devcontainer.json, so a changed mount/port/feature/remoteUser cannot apply through it — those need `rebuild`.",
            "Not destructive, so it needs no policy grant and no confirmation.",
            "If the container no longer EXISTS nothing can be started — use `up` (which may build) or `rebuild`.",
            "After it succeeds the selection is re-resolved, so execution works on the next command.",
        ],
        toolReachable: true,
    },
    {
        verb: "up",
        summary: "Start the workspace's container (builds only if none exists)",
        usage: "/devcontainer up [<workspace>] [--config <name|path>]",
        notes: [
            "REUSES an existing container and does NOT apply configuration changes to it; the result says so when it reused one.",
            "It does not rebuild an image when a container already exists, but it DOES create one (and may build) when there is none — for 'the container stopped, start it again' prefer `restart`.",
            "Use `rebuild` after editing devcontainer.json or the Dockerfile.",
            "On success the selection is re-resolved, so execution works immediately.",
        ],
        toolReachable: true,
    },
    {
        verb: "rebuild",
        summary: "DELETE the workspace's container and recreate it from the current configuration",
        usage: "/devcontainer rebuild [<workspace>] [--config <name|path>] [--no-cache]",
        notes: [
            "This is the verb for 'I changed devcontainer.json / the Dockerfile and nothing happened'.",
            "Gated by destructive.allowRemove (it removes the container first) plus a fresh confirmation naming the container.",
            "--no-cache also rebuilds the image from scratch.",
        ],
        destructive: true,
        toolReachable: true,
    },
    {
        verb: "build",
        summary: "Build the image only — does not create or replace a container",
        usage: "/devcontainer build [<workspace>] [--config <name|path>]",
        toolReachable: true,
    },
    {
        verb: "logs",
        summary: "Bounded `docker logs` for the selected container",
        usage: "/devcontainer logs [--tail <n>]",
        notes: ["Default 100 lines; policy-checked and audited like any other operation."],
        toolReachable: true,
    },
    {
        verb: "stop",
        summary: "Stop the selected container",
        usage: "/devcontainer stop",
        notes: ["Needs destructive.allowStop and a fresh confirmation.", "A stopped target fails closed with target-stopped until `up`."],
        destructive: true,
        toolReachable: true,
    },
    {
        verb: "remove",
        summary: "Delete the selected container (`docker rm -f`)",
        usage: "/devcontainer remove",
        notes: ["Needs destructive.allowRemove and a fresh confirmation."],
        destructive: true,
        toolReachable: true,
    },
    {
        verb: "host-exec",
        summary: "Run a command on the HOST (explicit, audited escape hatch)",
        usage: "/devcontainer host-exec --argv <value> [--argv <value> ...]",
        notes: [
            "One --argv per argument, no shell and no quote processing; --argv=<value> passes an empty argument.",
            "Granted by default; hostExecution.allow: false withholds it and the refusal is policy-denied.",
            "Audited under operation \"host-exec\" (command fingerprint by default).",
        ],
        toolReachable: true,
    },
    {
        verb: "setup",
        summary: "Install or upgrade the Dev Containers CLI globally via npm",
        usage: "/devcontainer setup",
        notes: ["Needs an interactive confirmation; audited as operation \"setup\"."],
        destructive: true,
    },
    {
        verb: "off",
        summary: "Clear the target and hand this session back to the host",
        usage: "/devcontainer off",
        notes: [
            "The opt-out is persisted: /reload does not restore the target.",
            "Automatic target adoption is suspended until an explicit use/up/rebuild.",
            "With activation: \"always\" the surfaces stay engaged.",
        ],
        toolReachable: true,
    },
    {
        verb: "help",
        summary: "Show this catalogue",
        usage: "/devcontainer help",
    },
];
/** Render the catalogue for `help`, the no-UI notice and the dsh command. */
export function renderVerbHelp() {
    const lines = ["**/devcontainer** — DevContainer management", ""];
    for (const entry of VERB_HELP) {
        lines.push(`### ${entry.verb}${entry.destructive === true ? "  ⚠ destructive" : ""}`);
        lines.push(entry.summary);
        if (entry.usage !== undefined)
            lines.push("```", entry.usage, "```");
        for (const note of entry.notes ?? [])
            lines.push(`- ${note}`);
        lines.push("");
    }
    lines.push("Executes INSIDE the container: `devcontainer_exec`, the routed `bash` tool, `!`/`!!`.");
    lines.push("Executes on the HOST: `devcontainer_host_exec`, `/devcontainer host-exec`.");
    lines.push("Always the host filesystem: read / write / edit / grep / find / ls (the workspace is a bind mount).");
    return lines.join("\n");
}
/** The one-line catalogue used where a full table does not fit (picker rows, hints). */
export function verbSummaryLines() {
    return VERB_HELP.map((entry) => `${entry.verb} - ${entry.summary}${entry.destructive === true ? " (confirmed)" : ""}`);
}
/** Namespaced command handler surface. */
export function createCommandHandlers(services) {
    const handlers = {};
    handlers["help"] = async () => ({ text: renderVerbHelp() });
    handlers["list"] = async (_args, ctx) => {
        // `list` is the command the extension tells operators to run to refresh;
        // actually re-resolve a stale/missing selection here so it repairs the
        // target instead of only printing the registry.
        const stale = services.targetStore.snapshot();
        if (stale.status === "selected-missing" && stale.workspaceKey !== undefined) {
            await reconcileSelection(services, ctx, { workspaceKey: stale.workspaceKey });
        }
        const { entries } = await services.registry();
        const snapshot = services.targetStore.snapshot();
        return { text: renderStatus(snapshot, entries, services.config, services.hostRuns, services.lifecycleLogs) };
    };
    handlers["status"] = async (_args, _ctx) => {
        const { entries } = await services.registry();
        const snapshot = services.targetStore.snapshot();
        return { text: renderStatus(snapshot, entries, services.config, services.hostRuns, services.lifecycleLogs) };
    };
    /**
     * Return to the dormant state: clear the target so the session's execution
     * surfaces belong to the host again (AC-5).
     */
    handlers["off"] = async (_args, ctx) => {
        await services.targetStore.clear();
        // Clearing memory is not enough: the append-only session record still holds the earlier
        // selection, so a reload would undo the opt-out. Append the tombstone that supersedes it
        // (review finding L1-02).
        ctx.persistSelection?.({ version: SELECTION_PAYLOAD_VERSION, state: "cleared", selectedAt: new Date().toISOString() });
        return {
            text: "DevContainer target cleared. `bash`, `!`/`!!`, and the file tools are host surfaces again.\nRun /devcontainer use to take over a container again.",
        };
    };
    handlers["use"] = async (args, ctx) => {
        const { entries } = await services.registry();
        const { selector: wanted, config: configSelector } = parseUseArgs(args);
        // Resolve the requested configuration before committing any selection, so an
        // unknown name never changes the target.
        let established;
        const select = async (entry, candidateId) => {
            const resolved = configSelector === undefined ? { ok: true } : resolveConfigCandidate(entry, configSelector);
            if (resolved.ok === false)
                return resolved.text;
            established = await applySelection(services, selectionFor(entry, candidateId, resolved.configPath), ctx);
            return undefined;
        };
        /**
       * Offer the container choice for an ambiguous workspace, or return the refusal.
       *
       * Extracted because ambiguity is reachable from TWO places — a bare `/devcontainer use` whose only
       * match is ambiguous, and a workspace picked from the picker (adversarial review of the routing
       * hardening: the second path bound an ambiguous selection and reported success with no target).
       */
        const chooseAmbiguousContainer = async (entry, ctx) => {
            const ids = entry.containerCandidates.map((c) => c.id);
            const refusal = `[ambiguous-candidate] Multiple running containers for \`${entry.workspacePath}\`${ids.length > 0 ? `: ${ids.map((id) => `\`${id}\``).join(", ")}` : ""}.\nRun /devcontainer use <container-id> to pick one.`;
            // The label is a DISPLAY string and Pi's select returns it, so the labels must be unique: two container ids
            // sharing their first 12 characters (and state and image) would otherwise collapse onto the first index and
            // make the second row unselectable (adversarial review).
            const label = (c, short) => `${short ? c.id.slice(0, 12) : c.id} — ${c.state}${c.image !== undefined ? ` — ${c.image}` : ""}`;
            const shortLabels = entry.containerCandidates.map((c) => label(c, true));
            const collides = new Set(shortLabels.filter((value, index) => shortLabels.indexOf(value) !== index));
            const labels = entry.containerCandidates.map((c) => {
                const short = label(c, true);
                return collides.has(short) ? label(c, false) : short;
            });
            if (labels.length === 0 || !ctx.hasUI)
                return { ok: false, text: refusal };
            const picked = await ctx.ui.select(`Select the container for ${entry.workspacePath}`, labels, ctx.signal !== undefined ? { signal: ctx.signal } : undefined);
            if (picked === undefined)
                return { ok: false, text: refusal };
            // By INDEX, never by the label string: two candidates whose ids share their first 12 characters render the
            // same label, and `indexOf` would silently bind the first one (adversarial review).
            const index = labels.indexOf(picked);
            const chosen = index === -1 ? undefined : entry.containerCandidates[index];
            if (chosen === undefined)
                return { ok: false, text: refusal };
            return { ok: true, id: chosen.id };
        };
        const withTarget = (text) => established !== undefined ? { text, target: established } : { text };
        // An explicit CONTAINER id selects that candidate of an ambiguous workspace
        // (the only way to resolve 2+ running containers for one workspace).
        if (wanted.length > 0) {
            const byCandidate = entries.find((e) => e.containerCandidates.some((c) => c.id === wanted));
            if (byCandidate !== undefined) {
                const failure = await select(byCandidate, wanted);
                if (failure !== undefined)
                    return { text: failure };
                return withTarget(`Selected \`${byCandidate.workspacePath}\` → container \`${wanted}\`.`);
            }
        }
        let candidates = entries;
        if (wanted.length > 0) {
            candidates = entries.filter((e) => e.workspacePath.includes(wanted));
            if (candidates.length === 0) {
                return {
                    text: `[no-candidate] No registry entry matches \`${wanted}\`.\nRun /devcontainer list to see available targets.`,
                };
            }
        }
        if (candidates.length === 1) {
            const only = candidates[0];
            if (only.ambiguous === true) {
                // Offer the choice instead of only describing it. Docker result order still never decides:
                // the operator picks, and a cancelled picker keeps the refusal (command-routing assessment
                // §4.3).
                const choice = await chooseAmbiguousContainer(only, ctx);
                if (choice.ok === false)
                    return { text: choice.text };
                const failure = await select(only, choice.id);
                if (failure !== undefined)
                    return { text: failure };
                return withTarget(`Selected \`${only.workspacePath}\` → container \`${choice.id}\`.`);
            }
            const failure = await select(only, primaryCandidate(only)?.id);
            if (failure !== undefined)
                return { text: failure };
            return withTarget(`Selected \`${only.workspacePath}\` (${containerStateOf(only) ?? "config-only"}).\nRun /devcontainer up if it is not running.`);
        }
        const labels = candidates.map((e) => `${e.workspacePath} [${containerStateOf(e) ?? "config-only"}]`);
        const choice = await ctx.ui.select("Select DevContainer target", labels, ctx.signal !== undefined ? { signal: ctx.signal } : undefined);
        if (choice === undefined)
            return { text: "Selection cancelled." };
        const idx = labels.indexOf(choice);
        if (idx === -1)
            return { text: "[unexpected] Unknown selection." };
        const picked = candidates[idx];
        // A workspace picked from the picker can itself be ambiguous: without this, the command bound an
        // ambiguous selection and answered with a success-shaped message and no target.
        if (picked.ambiguous) {
            const choice = await chooseAmbiguousContainer(picked, ctx);
            if (choice.ok === false)
                return { text: choice.text };
            const ambiguousFailure = await select(picked, choice.id);
            if (ambiguousFailure !== undefined)
                return { text: ambiguousFailure };
            return withTarget(`Selected \`${picked.workspacePath}\` → container \`${choice.id}\`.`);
        }
        const pickedFailure = await select(picked, primaryCandidate(picked)?.id);
        if (pickedFailure !== undefined)
            return { text: pickedFailure };
        return withTarget(`Selected \`${picked.workspacePath}\` (${containerStateOf(picked) ?? "config-only"}).\nRun /devcontainer up if it is not running.`);
    };
    /**
     * Resolve which workspace and which configuration an `/devcontainer up`/`build`
     * invocation targets. Shared by both verbs so their argument handling cannot drift,
     * and resolved through the registry so every path handed to the CLI is a discovered
     * one (AC-2).
     */
    const resolveUpBuildTarget = async (args, ctx) => {
        const { selector, config } = parseUseArgs(args);
        const workspace = selector.length > 0 ? selector : ctx.cwd;
        const { entries } = await services.registry();
        const entry = entryOf(entries, workspace);
        if (entry === undefined) {
            // Nothing discovered for this path: keep the CLI's own lookup and its own error,
            // unless a configuration was requested explicitly — then nothing can resolve it.
            return config === undefined
                ? { ok: true, workspace, entries }
                : {
                    ok: false,
                    text: `[no-candidate] No registry entry matches \`${workspace}\`.\nRun /devcontainer list to see available targets.`,
                };
        }
        const snapshot = services.targetStore.snapshot();
        const resolved = configPathFor(entry, {
            ...(config !== undefined ? { selector: config } : {}),
            ...(snapshot.workspaceKey !== undefined ? { selectedWorkspaceKey: snapshot.workspaceKey } : {}),
            ...(snapshot.configPath !== undefined ? { selectedConfigPath: snapshot.configPath } : {}),
        });
        if (resolved.ok === false)
            return { ok: false, text: resolved.text };
        return {
            ok: true,
            workspace,
            entries,
            ...(resolved.configPath !== undefined ? { configPath: resolved.configPath } : {}),
        };
    };
    /**
     * Finish an `up`-like operation: render it, then make the result usable.
     *
     * A successful start must re-resolve the selection against the REFRESHED registry, otherwise exec
     * fails with `target-stopped` right after it (config-only / previously-missing selections) and the
     * surfaces stay unusable (L2-01). `rebuild` shares this: the only difference between the two verbs
     * is what they tell the CLI to do with the container it finds.
     */
    const finishUpLike = async (ctx, label, workspace, outcome, note) => {
        const id = outcome.candidateId !== undefined ? `\`${outcome.candidateId}\`` : "(no container id)";
        let reconciled = "";
        let established;
        try {
            // The entries resolved BEFORE the start cannot describe the container it just created, so
            // re-discover and reconcile against fresh ones.
            const refreshed = await services.refreshRegistry();
            const selection = await reconcileSelection(services, ctx, { workspaceKey: workspace }, refreshed.entries);
            reconciled = `\nselection: ${selection.status}`;
            established = establishedTarget(selection);
        }
        catch (error) {
            reconciled = `\nselection: (reconcile failed: ${error instanceof Error ? error.message : String(error)})`;
        }
        const text = `${label}: ${outcome.workspaceKey} → ${id}${reconciled}${note}\n${outcome.remoteUser !== undefined ? `remote user: ${outcome.remoteUser}\n` : ""}${outcome.remoteWorkspaceFolder !== undefined ? `remote folder: ${outcome.remoteWorkspaceFolder}` : ""}`;
        return established !== undefined ? { text, target: established } : { text };
    };
    handlers["up"] = async (args, ctx) => {
        const target = await resolveUpBuildTarget(args, ctx);
        if (target.ok === false)
            return { text: target.text };
        const { workspace } = target;
        // What the registry already knew about this workspace's containers, so the result can say whether
        // `up` STARTED something or merely REUSED it: the CLI reuses a container it finds without
        // comparing it against the configuration, which is how a changed devcontainer.json looks applied
        // when it is not.
        const known = knownContainerIds(target.entries, workspace);
        let outcome;
        // Long operations render only at the end, so report progress while they run.
        const stopProgress = startProgressNotices(services, ctx, "up", workspace);
        try {
            outcome = await services.execution.up({
                operation: "up",
                initiator: "slash-command",
                workspace,
                ...(target.configPath !== undefined ? { configPath: target.configPath } : {}),
            });
        }
        catch (error) {
            return { text: describeError(error) };
        }
        finally {
            stopProgress();
        }
        const reused = outcome.candidateId !== undefined && known.has(outcome.candidateId);
        const note = reused
            ? `\nreused: \`${outcome.candidateId}\` already existed — configuration changes are NOT applied to an existing container; run /devcontainer rebuild to recreate it`
            : "";
        return finishUpLike(ctx, "Up", workspace, outcome, note);
    };
    handlers["rebuild"] = async (args, ctx) => {
        const { args: rest, noCache } = parseRebuildArgs(args);
        const target = await resolveUpBuildTarget(rest, ctx);
        if (target.ok === false)
            return { text: target.text };
        const { workspace } = target;
        // The container about to be DELETED, when the registry can name one: it goes into the
        // confirmation the operator answers and into the result, so the destructive half is visible.
        const replaced = primaryCandidateOf(target.entries, workspace);
        if (!ctx.hasUI) {
            return {
                text: "[confirmation-required] rebuild replaces the workspace's container and needs an interactive confirmation; not available in this mode (rebuild cancelled).",
            };
        }
        const confirmed = await ctx.ui.confirm("Rebuild container", replaced !== undefined
            ? `Remove container \`${replaced.id.slice(0, 12)}\` and recreate it from the configuration as it is now?`
            : `No container is registered for \`${workspace}\` yet. Build and create it now?`, ctx.signal !== undefined ? { signal: ctx.signal } : undefined);
        if (!confirmed)
            return { text: "rebuild cancelled." };
        let result;
        // Long operations render only at the end, so report progress while they run.
        const stopProgress = startProgressNotices(services, ctx, "rebuild", workspace);
        try {
            result = await services.execution.rebuild({
                operation: "rebuild",
                initiator: "slash-command",
                workspace,
                ...(target.configPath !== undefined ? { configPath: target.configPath } : {}),
                ...(noCache ? { noCache: true } : {}),
                confirmation: {
                    token: tokenFor(services),
                    workspaceKey: workspace,
                    ...(replaced !== undefined ? { containerId: replaced.id } : {}),
                },
            });
        }
        catch (error) {
            return { text: describeError(error) };
        }
        finally {
            stopProgress();
        }
        if (result.status === "confirmation-required") {
            return { text: `[confirmation-required] ${result.instruction}` };
        }
        const removed = replaced !== undefined ? `\nremoved: \`${replaced.id.slice(0, 12)}\`` : "";
        return finishUpLike(ctx, "Rebuild", workspace, result.outcome, removed);
    };
    handlers["build"] = async (args, ctx) => {
        const target = await resolveUpBuildTarget(args, ctx);
        if (target.ok === false)
            return { text: target.text };
        const { workspace } = target;
        let outcome;
        // Long operations render only at the end, so report progress while they run.
        const stopProgress = startProgressNotices(services, ctx, "build", workspace);
        try {
            outcome = await services.execution.build({
                operation: "build",
                initiator: "slash-command",
                workspace,
                ...(target.configPath !== undefined ? { configPath: target.configPath } : {}),
            });
        }
        catch (error) {
            return { text: describeError(error) };
        }
        finally {
            stopProgress();
        }
        return { text: `Build: ${outcome.workspaceKey}${outcome.imageName !== undefined ? ` → ${outcome.imageName}` : ""}` };
    };
    handlers["restart"] = async (args, ctx) => {
        return restartCommand(services, ctx, args);
    };
    handlers["stop"] = async (args, ctx) => {
        return lifecycleCommand(services, ctx, "stop", args);
    };
    handlers["remove"] = async (args, ctx) => {
        return lifecycleCommand(services, ctx, "remove", args);
    };
    handlers["logs"] = async (args, ctx) => {
        const snapshot = services.targetStore.snapshot();
        const container = resolveContainer(snapshot);
        if (container === undefined) {
            return { text: `[${snapshot.status}] No resolvable target for logs. Run /devcontainer list then /devcontainer use.` };
        }
        const tail = parseTail(args);
        try {
            // Route logs through the shared service: policy-checked and audited like
            // every other operation (it previously bypassed both).
            const result = await services.execution.logs({
                initiator: "slash-command",
                workspace: snapshot.workspaceKey ?? ctx.cwd,
                containerId: container.id,
                tail,
                ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
            });
            return { text: result.output.length > 0 ? result.output : `(no log output, exit ${result.exitCode})` };
        }
        catch (error) {
            return { text: describeError(error) };
        }
    };
    handlers["setup"] = async (_args, ctx) => {
        if (services.setupCli === undefined) {
            return { text: "[unexpected] Dev Containers CLI setup is not wired in this environment." };
        }
        if (!ctx.hasUI) {
            return { text: "[confirmation-required] /devcontainer setup installs a global npm package and needs an interactive confirmation; not available in this mode." };
        }
        const confirmed = await ctx.ui.confirm("Install Dev Containers CLI", "This runs \"npm install -g @devcontainers/cli\" (installs or upgrades the CLI globally on the HOST). Continue?", ctx.signal !== undefined ? { signal: ctx.signal } : undefined);
        if (!confirmed)
            return { text: "setup cancelled." };
        try {
            const result = await services.setupCli({ ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) });
            if (!result.installed) {
                return { text: `[setup-failed] ${result.error ?? "unknown error"}` };
            }
            return { text: `Dev Containers CLI ready: ${result.version ?? "(version unknown)"}. Run /devcontainer list to start.` };
        }
        catch (error) {
            return { text: describeError(error) };
        }
    };
    handlers["host-exec"] = async (args, ctx) => {
        // The GRAMMAR comes first, in both configurations: a usage error is reported as one, and a malformed
        // invocation is not counted as a host attempt nor allowed to consume the session's one-shot notice
        // (adversarial review — the withheld path used to count before parsing).
        const parsed = parseHostExecArgv(args);
        if (!parsed.ok)
            return { text: parsed.text };
        if (!services.config.hostExecution.allow) {
            // A withheld attempt is exactly what the operator needs to see: count it before answering. The RAW first
            // token: the ledger renders it.
            services.onWithheldHostAttempt?.(parsed.argv[0] ?? "");
            return {
                text: "[policy-denied] Host execution is disabled by policy.\n" +
                    "This installation withholds it by configuration: remove `hostExecution.allow: false` from the project file " +
                    "(`.pi/pi-devcontainer-manager.json`, which must be a trusted project) or from the global file, then run `/reload`.",
            };
        }
        if (services.hostRunner === undefined) {
            return { text: "[unexpected] Host runner is not wired in this environment." };
        }
        const argv = parsed.argv;
        try {
            const result = await services.hostRunner.run(argv, ctx.signal !== undefined ? { signal: ctx.signal } : undefined);
            return {
                text: combineCommandOutput(result.stdout, result.stderr) || `(no output, exit ${result.exitCode})`,
            };
        }
        catch (error) {
            return { text: describeError(error) };
        }
    };
    return handlers;
}
/** Shared stop/remove flow: resolve container, confirm via ui, run with token. */
/**
 * `restart`: bring the selected container back with `docker start`.
 *
 * This exists because the two obvious alternatives are wrong for "it stopped": `up` goes through the
 * Dev Containers CLI, which may BUILD (and, if the container is gone, create a new one), and `rebuild`
 * deletes it outright. Restarting a container that was already configured must not be able to touch the
 * image, so this path runs one docker command and nothing else. It is the inverse of `stop`, so it
 * needs no policy grant and no confirmation — and it fails closed with a remedy when nothing is
 * selected or the container no longer exists.
 */
async function restartCommand(services, ctx, _args) {
    const snapshot = services.targetStore.snapshot();
    const container = resolveContainer(snapshot);
    if (container === undefined) {
        // `selected-missing` is the case this verb cannot fix: the container is gone, so there is nothing
        // to start and `up` (which may build) is the right answer. Say that instead of running docker.
        const remedy = snapshot.status === "selected-missing"
            ? "The container no longer exists; run /devcontainer up to recreate it."
            : "Run /devcontainer list then /devcontainer use.";
        return { text: `[${snapshot.status}] Nothing to restart for this session. ${remedy}` };
    }
    try {
        const result = await services.execution.lifecycle({
            operation: "restart",
            initiator: "slash-command",
            workspace: snapshot.workspaceKey ?? ctx.cwd,
            container,
            confirmation: undefined,
        });
        if (result.status !== "done") {
            return { text: `[confirmation-required] ${result.instruction}` };
        }
        // The registry's view of this container is now stale (it was "exited"), and the selection may have
        // been parked in `selected-stopped` — re-resolve so the very next command works.
        const refreshed = await services.refreshRegistry();
        const selection = await reconcileSelection(services, ctx, { workspaceKey: snapshot.workspaceKey ?? ctx.cwd }, refreshed.entries);
        return { text: `Restart: \`${container.id.slice(0, 12)}\` started (no rebuild, image untouched).\nselection: ${selection.status}` };
    }
    catch (error) {
        return { text: describeError(error) };
    }
}
async function lifecycleCommand(services, ctx, action, _args) {
    const snapshot = services.targetStore.snapshot();
    const container = resolveContainer(snapshot);
    if (container === undefined) {
        return { text: `[${snapshot.status}] No resolvable target for ${action}. Run /devcontainer list then /devcontainer use.` };
    }
    // Destructive actions REQUIRE an interactive human confirmation. In modes
    // without UI (print/json) ctx.ui.confirm is a no-op; refuse explicitly
    // rather than relying on its silent default (mirrors ctx.hasUI guidance).
    if (!ctx.hasUI) {
        return { text: `[confirmation-required] ${action} needs an interactive confirmation; not available in this mode (${action} cancelled).` };
    }
    const confirmed = await ctx.ui.confirm(`Confirm ${action}`, `${action === "stop" ? "Stop" : "Remove"} container \`${container.name}\` (${container.id.slice(0, 12)})?`, ctx.signal !== undefined ? { signal: ctx.signal } : undefined);
    if (!confirmed)
        return { text: `${action} cancelled.` };
    const token = tokenFor(services);
    try {
        const result = await services.execution.lifecycle({
            operation: action,
            initiator: "slash-command",
            workspace: snapshot.workspaceKey ?? ctx.cwd,
            container,
            confirmation: { token, action, containerId: container.id },
        });
        return { text: renderLifecycle(result) };
    }
    catch (error) {
        return { text: describeError(error) };
    }
}
function renderLifecycle(result) {
    if (result.status === "done") {
        return `${result.action} done for \`${result.containerId}\`.`;
    }
    return `[confirmation-required] ${result.instruction}`;
}
/** Resolve the current selection to a concrete DockerContainer, or undefined. */
function resolveContainer(snapshot) {
    if (snapshot.candidateId === undefined)
        return undefined;
    return {
        id: snapshot.candidateId,
        name: snapshot.candidateId,
        state: snapshot.status === "selected-valid" ? "running" : "exited",
        status: snapshot.status,
        image: "",
        created: "",
        labels: {},
    };
}
function parseTail(args) {
    const match = /--tail\s+(\d+)/.exec(args);
    if (match !== null && match[1] !== undefined)
        return Number(match[1]);
    return 100;
}
const HOST_EXEC_USAGE = "Usage: /devcontainer host-exec --argv <value> [--argv <value> ...]\n" +
    "  One --argv per argument, taken verbatim: no shell and no quote processing.\n" +
    "  `--argv=<value>` is the same but keeps leading/internal spaces and is the only way to pass an\n" +
    "  EMPTY argument. A value ends at the next --argv word (the whitespace before it is a separator),\n" +
    "  so an argument that must contain ` --argv ` or must END in a space: use the devcontainer_host_exec\n" +
    "  tool, whose `argv` array is exact.\n" +
    "Runs the command on the HOST machine (audited escape hatch).";
export function parseHostExecArgv(input) {
    const trimmed = input.trim();
    if (trimmed.length === 0)
        return { ok: false, text: HOST_EXEC_USAGE };
    const argv = [];
    let rest = trimmed;
    while (rest.length > 0) {
        // A flag is `--argv` as a WHOLE word: followed by `=`, whitespace, or the end. Without the
        // boundary check `--argverbose` was accepted and produced the argument `erbose`, i.e. a mangled
        // command run on the host (review of this phase).
        const flag = /^--argv(?==|\s|$)/.exec(rest);
        if (flag === null) {
            return {
                ok: false,
                text: `[policy-denied] Free-text arguments are not accepted here: \`${displayProgram([rest.split(/\s+/)[0] ?? ""])}\` would be ` +
                    `reinterpreted before it runs on the host.\n${HOST_EXEC_USAGE}`,
            };
        }
        rest = rest.slice(flag[0].length);
        if (rest.startsWith("=")) {
            // `--argv=<value>`: the value is everything after `=`, VERBATIM, up to the next `--argv` word
            // (or the end). This is the only form that preserves leading/trailing spaces and the only way
            // to pass an empty argument — and because it ends at the next flag word, a value that itself
            // contains ` --argv ` must use the space form below.
            const next = findNextArgvWord(rest.slice(1));
            const rawValue = next.index === -1 ? rest.slice(1) : rest.slice(1, next.index + 1);
            // Everything after `=` is verbatim, except the whitespace that separates it from the next
            // flag (or the end): that run is the separator, not part of the value. Leading and internal
            // spaces survive; trailing ones are the separator (the tool surface `devcontainer_host_exec`
            // takes an argv array when an argument really must end in a space).
            argv.push(rawValue.replace(/\s+$/, ""));
            rest = next.index === -1 ? "" : rest.slice(1 + next.index);
            continue;
        }
        // `--argv <value>`: the value runs to the next `--argv` word, with the surrounding separator
        // whitespace removed (use the `=` form when the value's own whitespace matters).
        if (rest.trim().length === 0) {
            return { ok: false, text: `[policy-denied] --argv needs a value (use --argv= for an empty one).\n${HOST_EXEC_USAGE}` };
        }
        const next = findNextArgvWord(rest);
        if (next.index === -1) {
            argv.push(rest.trim());
            rest = "";
            continue;
        }
        const value = rest.slice(0, next.index).trim();
        if (value.length === 0) {
            return { ok: false, text: `[policy-denied] --argv needs a value (use --argv= for an empty one).\n${HOST_EXEC_USAGE}` };
        }
        argv.push(value);
        rest = rest.slice(next.index);
    }
    if (argv.length === 0)
        return { ok: false, text: HOST_EXEC_USAGE };
    return { ok: true, argv };
}
/** Locate the next `--argv` word (whitespace-preceded) in `text`, or -1 when there is none. */
function findNextArgvWord(text) {
    const re = /(?:^|\s)(--argv(?==|\s|$))/g;
    let match;
    while ((match = re.exec(text)) !== null) {
        // The separator space is not part of the flag; a match at index 0 has none.
        const flagStart = match.index + (match[0].length - match[1].length);
        return { index: flagStart, match: match[1] };
    }
    return { index: -1, match: "" };
}
/** Format a typed error into command output (kind surfaced). */
export function describeError(error) {
    if (error instanceof RuntimeError) {
        const remedy = error.remedy !== undefined ? `\n${error.remedy}` : "";
        // A lifecycle failure carries a safe diagnostic packet (fixed class + bounded metadata, never captured
        // process text). Rendering it here is what lets the agent triage a failed up/build/rebuild/setup/stop/remove
        // without reading the operator-only raw transcript.
        const diagnostic = error.diagnostic !== undefined ? `\n${renderLifecycleDiagnostic(error.diagnostic)}` : "";
        return `[${error.kind}] ${error.message}${remedy}${diagnostic}`;
    }
    return `[unexpected] ${error instanceof Error ? error.message : String(error)}`;
}
export { SELECTION_ENTRY_KIND, isWorkspaceAllowed, isEnvironmentAllowed, canonicalWorkspaceKey, errorKindOf };
//# sourceMappingURL=commands.js.map