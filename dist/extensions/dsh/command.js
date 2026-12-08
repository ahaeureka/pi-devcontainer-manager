import { createCommandHandlers, } from "../../src/commands.js";
import { VERB_HELP } from "../../src/commands.js";
// The verb list is NOT maintained here: `VERB_HELP` (src/commands.ts) is the one catalogue, so the
// dsh surface cannot drift from the Pi one.
const VERBS = VERB_HELP.map((entry) => entry.verb);
const USAGE = `Usage: devcontainer <verb> [args]

${VERB_HELP.map((entry) => {
    const head = entry.usage !== undefined ? entry.usage.replace(/^\/devcontainer /, "") : entry.verb;
    return `${head}\n    ${entry.summary}`;
}).join("\n")}

Run \`devcontainer help\` for the full description of every verb.`;
/**
 * Failure text uses this extension's `[kind] …` prefix convention for every refusal, typed error and
 * unexpected failure (`[policy-denied]`, `[confirmation-required]`, `[ambiguous-candidate]`, …), while
 * successful renderings are prose/tables. Mapping that prefix to dsh's `error` kind keeps the UI
 * honest without inventing a second classification.
 */
function isFailure(text) {
    return /^\[[a-z][a-z0-9-]*\]/.test(text.trim());
}
export function createDevcontainerCommand(runtime, options) {
    const pending = new Set(options.diagnostics ?? runtime.diagnostics);
    const report = (message) => {
        pending.add(message);
    };
    const services = {
        config: runtime.config,
        targetStore: runtime.targetStore,
        execution: runtime.execution,
        registry: async () => {
            const result = await runtime.registry();
            // Discovery problems are only useful if they reach someone: they are reported on the read that
            // produced them and never cached into silence.
            for (const message of result.diagnostics)
                report(message);
            return { entries: result.entries, diagnostics: result.diagnostics };
        },
        refreshRegistry: async () => {
            const result = await runtime.refresh();
            for (const message of result.diagnostics)
                report(message);
            return { entries: result.entries, diagnostics: result.diagnostics };
        },
    };
    const handlers = createCommandHandlers(services);
    return {
        name: "devcontainer",
        description: "Manage DevContainers and route this session's shell into one",
        input: { hint: VERBS.join("|") },
        handler: async (invocation) => {
            const raw = invocation.rawInput.trim();
            if (raw.length === 0)
                return { kind: "error", text: USAGE };
            const match = /^(\S+)\s*([\s\S]*)$/.exec(raw);
            const verb = (match?.[1] ?? "").toLowerCase();
            const args = match?.[2] ?? "";
            const handler = handlers[verb];
            if (handler === undefined) {
                return { kind: "error", text: `[unknown-verb] Unknown devcontainer verb \`${verb}\`.\n${USAGE}` };
            }
            const notices = [];
            const context = {
                cwd: options.cwd ?? options.workspace,
                // No confirm/select exists on this surface. Handlers treat this as "headless" and refuse
                // destructive verbs rather than assuming consent.
                hasUI: false,
                signal: invocation.signal,
                ui: {
                    select: async () => undefined,
                    confirm: async () => false,
                    notify: (message, type) => {
                        notices.push(type === undefined || type === "info" ? message : `[${type}] ${message}`);
                    },
                },
            };
            // Adopt the workspace's own container before the verb runs, so `status` reports the real target
            // and `up`/`logs` need no prior `use`. `off` clears and SUSPENDS adoption (below), which is what
            // keeps the verb authoritative instead of letting the next command resurrect the target.
            if (verb !== "off") {
                try {
                    await runtime.autoSelect(context.cwd);
                }
                catch {
                    // Adoption is best-effort: the verb's own diagnostics are what the operator acts on.
                }
            }
            if (verb === "up" || verb === "use" || verb === "rebuild")
                runtime.setAutoSelection(true);
            let result;
            try {
                result = await handler(args, context);
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return { kind: "error", text: `[error] ${message}` };
            }
            const reported = [...pending];
            pending.clear();
            const parts = [
                ...reported.map((message) => `[config] ${message}`),
                ...notices,
                result.text,
            ];
            const text = parts.filter((part) => part.length > 0).join("\n");
            if (verb === "off")
                runtime.setAutoSelection(false);
            // Classify from the handler's own text: the prefixed diagnostic lines must not turn a
            // successful verb into an error (their `[config]` label matches the failure prefix).
            return { kind: isFailure(result.text) ? "error" : "success", text };
        },
    };
}
/**
 * The command as a dsh plugin (object form).
 *
 * `inject` is REQUIRED here — a command consumer without a command registry has nothing to do, so
 * dsh keeping it PENDING is the correct outcome (and it costs nothing else: the shell provider, the
 * tool and the prompt section are separate plugins with their own inject).
 */
export const commandPlugin = {
    name: "devcontainer-command",
    inject: ["devcontainerRuntime", "commands"],
    apply(ctx) {
        const definition = createDevcontainerCommand(ctx.devcontainerRuntime, {
            workspace: ctx.devcontainerRuntime.workspace,
        });
        ctx.commands.register(definition);
    },
};
//# sourceMappingURL=command.js.map