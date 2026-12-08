/**
 * `help` is the catalogue of every surface, so it has to be the ONLY one.
 *
 * Two failure modes are covered here, both of which had already happened before this file existed:
 *
 *  1. a handler with no catalogue entry (the verb works but nobody can discover it), or a catalogue
 *     entry with no handler (the picker offers something that errors);
 *  2. the descriptions themselves drifting from the implemented behaviour — specifically the two that
 *     cost operators real time: `up` REUSES a container (so configuration changes do not apply) and
 *     `rebuild` is a removal gated by `destructive.allowRemove`.
 *
 * The rendered catalogue is also checked for the properties an operator needs from a help page:
 * usage lines for the verbs that take arguments, and per-verb notes for the ones with a gate.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createCommandHandlers, renderVerbHelp, VERB_HELP, verbSummaryLines } from "../../src/commands.js";
import { DEFAULTS } from "../../src/config.js";
import type { ExecutionService } from "../../src/execution-service.js";
import { TargetStore } from "../../src/target-store.js";

const commandsSource = readFileSync(new URL("../../src/commands.ts", import.meta.url), "utf8");
const registeredVerbs = [...commandsSource.matchAll(/handlers\["([a-z-]+)"\]/g)].map((match) => match[1]!);
const cataloguedVerbs = VERB_HELP.map((entry) => entry.verb);

function services(): Parameters<typeof createCommandHandlers>[0] {
  return {
    config: DEFAULTS,
    targetStore: new TargetStore({}),
    execution: { exec: async () => Promise.reject(new Error("not used")) } as unknown as ExecutionService,
    registry: async () => ({ entries: [] as const, diagnostics: [] as const }),
    refreshRegistry: async () => ({ entries: [] as const, diagnostics: [] as const }),
  };
}

describe("verb catalogue", () => {
  it("covers every registered handler and nothing else", () => {
    expect(registeredVerbs.length).toBeGreaterThan(5);
    expect(cataloguedVerbs.slice().sort()).toEqual([...new Set(registeredVerbs)].sort());
  });

  it("has a help handler that renders the catalogue", async () => {
    const handler = createCommandHandlers(services())["help"];
    expect(handler).toBeDefined();
    const result = await handler!("", {
      cwd: "/ws",
      hasUI: false,
      ui: { select: async () => undefined, confirm: async () => false, notify: () => undefined },
    });
    expect(result.text).toContain("### use");
    expect(result.text).toContain("### rebuild");
  });

  it("states the reuse caveat on `up` and the removal gate on `rebuild`", () => {
    const up = VERB_HELP.find((entry) => entry.verb === "up");
    expect(up?.notes?.join(" ")).toMatch(/REUSES an existing container/i);
    const rebuild = VERB_HELP.find((entry) => entry.verb === "rebuild");
    expect(rebuild?.destructive).toBe(true);
    expect(rebuild?.notes?.join(" ")).toContain("destructive.allowRemove");
  });

  it("marks exactly the gated verbs as destructive", () => {
    const destructive = VERB_HELP.filter((entry) => entry.destructive === true).map((entry) => entry.verb);
    expect(destructive.sort()).toEqual(["rebuild", "remove", "setup", "stop"]);
  });

  it("gives an argument-taking verb a usage line", () => {
    for (const verb of ["use", "up", "rebuild", "build", "logs", "host-exec"]) {
      const entry = VERB_HELP.find((candidate) => candidate.verb === verb);
      expect(entry?.usage, `${verb} needs a usage line`).toBeDefined();
    }
  });

  it("renders a page an operator can act on", () => {
    const text = renderVerbHelp();
    expect(text).toContain("**/devcontainer**");
    // The three execution locations, which is the question the help page must answer.
    expect(text).toContain("Executes INSIDE the container");
    expect(text).toContain("Executes on the HOST");
    expect(text).toContain("Always the host filesystem");
    // One section per verb.
    for (const verb of cataloguedVerbs) expect(text).toContain(`### ${verb}`);
  });

  it("keeps picker rows in the same order as the catalogue", () => {
    const rows = verbSummaryLines();
    expect(rows).toHaveLength(VERB_HELP.length);
    rows.forEach((row, index) => expect(row.startsWith(`${VERB_HELP[index]!.verb} - `)).toBe(true));
  });
});

describe("restart vs up vs rebuild — the three answers to 'it is not running'", () => {
  it("restart is advertised as docker start only, and is NOT destructive", () => {
    const restart = VERB_HELP.find((entry) => entry.verb === "restart");
    expect(restart).toBeDefined();
    expect(restart?.summary).toMatch(/docker start/i);
    expect(restart?.summary).toMatch(/no build/i);
    expect(restart?.destructive).toBeUndefined();
    expect(restart?.notes?.join(" ")).toMatch(/never builds or recreates/i);
    // The trap this verb sets: it does not read the configuration either.
    expect(restart?.notes?.join(" ")).toMatch(/does NOT read devcontainer\.json/i);
  });

  it("up says it may create/build when nothing exists, and points at restart", () => {
    const up = VERB_HELP.find((entry) => entry.verb === "up");
    const notes = up?.notes?.join(" ") ?? "";
    expect(notes).toMatch(/DOES create one/i);
    expect(notes).toMatch(/prefer `restart`/i);
  });

  it("rebuild says it deletes first", () => {
    const rebuild = VERB_HELP.find((entry) => entry.verb === "rebuild");
    expect(rebuild?.summary).toMatch(/^DELETE/i);
  });
});

describe("agent-facing guidance names the right recovery verb", () => {
  // These strings reach the model on every turn. Sending "stopped" to `up` is the exact
  // wrong-verb mistake this feature was built to fix, so it is pinned at the source level
  // (the guidelines live next to the tool definitions, not in a renderable structure).
  const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

  it("the exec tool guideline offers restart before up", () => {
    const source = read("../../src/tools.ts");
    expect(source).not.toMatch(/stopped.*run \/devcontainer up first/);
    expect(source).toMatch(/recover with \/devcontainer restart/i);
  });

  it("the routed bash guideline does not send a stopped target to up", () => {
    const source = read("../../extensions/index.ts");
    expect(source).not.toMatch(/it is stopped.*up first/);
    expect(source).toMatch(/\/devcontainer restart \(the container exists but is stopped/);
  });
});
