import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compileConfig,
  defaultAgentDirectory,
  defaultConfigPaths,
  loadConfigWithDiagnostics,
  withSessionRoot,
} from "../../src/config.js";

const GLOBAL_PATH = "/cfg/extensions/pi-devcontainer-manager.json";
const PROJECT_PATH = "/ws/.pi/pi-devcontainer-manager.json";

describe("compileConfig", () => {
  it("applies secure defaults", () => {
    const config = compileConfig();
    expect(config.routeMode).toBe("container-required");
    expect(config.audit.retentionDays).toBe(90);
    expect(config.allowedWorkspaceRoots).toEqual([]);
    expect(config.discovery.maxDepth).toBe(3);
  });

  it("does not let a project expand global roots, env allowlist, destructive, or host-exec grants", () => {
    const config = compileConfig(
      { allowedWorkspaceRoots: ["/repo"], environmentAllowlist: ["LANG", "TZ"], destructive: { allowStop: true }, hostExecution: { allow: true } },
      { allowedWorkspaceRoots: ["/repo", "/other"], environmentAllowlist: ["LANG", "AWS_SECRET_ACCESS_KEY"], destructive: { allowRemove: true }, hostExecution: { allow: true } },
    );
    expect(config.allowedWorkspaceRoots).toEqual(["/repo"]);
    expect(config.environmentAllowlist).toEqual(["LANG"]);
    expect(config.destructive).toEqual({ allowStop: true, allowRemove: false });
    expect(config.hostExecution.allow).toBe(true);
  });

  it("lets a project narrow global settings", () => {
    const config = compileConfig(
      { allowedWorkspaceRoots: ["/repo"], environmentAllowlist: ["LANG", "TZ"], audit: { retentionDays: 30, commandCapture: "redacted-text" }, discovery: { maxDepth: 5 } },
      { environmentAllowlist: ["LANG"], audit: { retentionDays: 7, commandCapture: "fingerprint-only" }, discovery: { maxDepth: 2 } },
    );
    expect(config.environmentAllowlist).toEqual(["LANG"]);
    expect(config.audit.retentionDays).toBe(7);
    expect(config.audit.commandCapture).toBe("fingerprint-only");
    expect(config.discovery.maxDepth).toBe(2);
  });

  it("rejects malformed configuration", () => {
    expect(() => compileConfig({ routeMode: "unsafe" as never })).toThrow("routeMode");
    expect(() => compileConfig({ discovery: { maxDepth: 0 } })).toThrow("maxDepth");
    expect(() => compileConfig({ audit: { commandCapture: "plaintext" as never } })).toThrow("commandCapture");
  });

  it("rejects mistyped nested configuration instead of failing later", () => {
    expect(() => compileConfig({ discovery: { excludedDirectories: "node_modules" as never } })).toThrow("excludedDirectories");
    expect(() => compileConfig({ dockerPath: "" })).toThrow("dockerPath");
    expect(() => compileConfig({ devcontainerPath: 42 as never })).toThrow("devcontainerPath");
    expect(() => compileConfig({ audit: { enabled: "yes" as never } })).toThrow("audit.enabled");
    expect(() => compileConfig({ audit: { directory: "" } })).toThrow("audit.directory");
    expect(() => compileConfig({ destructive: { allowStop: "yes" as never } })).toThrow("destructive.allowStop");
    expect(() => compileConfig({ hostExecution: { allow: "yes" as never } })).toThrow("hostExecution.allow");
  });
});

describe("defaultConfigPaths", () => {
  it("follows Pi's config directory, honoring PI_CODING_AGENT_DIR", () => {
    expect(defaultAgentDirectory({}, "/home/me")).toBe("/home/me/.pi/agent");
    expect(defaultAgentDirectory({ PI_CODING_AGENT_DIR: "/data/work/pi" }, "/home/me")).toBe("/data/work/pi");
    // An empty override is not a usable directory: keep the default.
    expect(defaultAgentDirectory({ PI_CODING_AGENT_DIR: "" }, "/home/me")).toBe("/home/me/.pi/agent");
  });

  it("keeps the global config beside the extension auto-discovery folder", () => {
    expect(defaultConfigPaths("/work/project-a", { PI_CODING_AGENT_DIR: "/data/work/pi" }, "/home/me")).toEqual({
      globalPath: "/data/work/pi/extensions/pi-devcontainer-manager.json",
      projectPath: "/work/project-a/.pi/pi-devcontainer-manager.json",
    });
  });

  it("defaults to ~/.pi/agent when no override is set", () => {
    expect(defaultConfigPaths("/work/project-a", {}, "/home/me").globalPath).toBe(
      "/home/me/.pi/agent/extensions/pi-devcontainer-manager.json",
    );
  });
});

describe("hostExecution.allow (granted by default, withholdable)", () => {
  // The shipped posture is GRANT (product decision 2026-09-16). What matters just as much is that a
  // configuration can still withhold it — from either layer — and that nothing can widen a deny.
  const cases: { global?: boolean; project?: boolean; allow: boolean; why: string }[] = [
    { allow: true, why: "neither layer speaks: the shipped default grants it" },
    { global: true, allow: true, why: "the global file grants it" },
    { project: true, allow: true, why: "a project may also grant it" },
    { global: true, project: true, allow: true, why: "both grant it" },
    { global: false, allow: false, why: "the global file withholds it" },
    { project: false, allow: false, why: "the project file withholds it" },
    { global: true, project: false, allow: false, why: "a project deny wins over a global grant" },
    { global: false, project: true, allow: false, why: "a global deny cannot be widened by a project" },
  ];

  for (const testCase of cases) {
    it(`allow=${String(testCase.allow)} when global=${String(testCase.global)} and project=${String(testCase.project)} — ${testCase.why}`, () => {
      const config = compileConfig(
        testCase.global === undefined ? {} : { hostExecution: { allow: testCase.global } },
        testCase.project === undefined ? {} : { hostExecution: { allow: testCase.project } },
      );
      expect(config.hostExecution.allow).toBe(testCase.allow);
    });
  }

  it("grants host execution for a bare configuration, unlike every other gate", () => {
    const config = compileConfig();
    expect(config.hostExecution).toEqual({ allow: true });
    // The deny-by-default posture STAYS for the destructive operations and the roots allowlist; this
    // change is scoped to the host escape hatch and must not be read as a general loosening.
    expect(config.destructive).toEqual({ allowStop: false, allowRemove: false });
    expect(config.allowedWorkspaceRoots).toEqual([]);
    expect(config.environmentAllowlist).toEqual([]);
  });
});

describe("a malformed configuration layer withholds host execution", () => {
  // Host execution is granted by default, so a layer that is present but unreadable must not fall
  // back to that default: an operator who wrote something broken has not said "grant it".
  const cases: { label: string; contents: string }[] = [
    { label: "a bare string", contents: '"garbage"' },
    { label: "a number", contents: "42" },
    { label: "an array", contents: "[]" },
    { label: "a boolean", contents: "true" },
    { label: "hostExecution as a string", contents: '{"hostExecution": "no"}' },
    { label: "hostExecution as null", contents: '{"hostExecution": null}' },
  ];

  for (const testCase of cases) {
    it(`withholds and explains when the global file is ${testCase.label}`, () => {
      const files = new Map([[GLOBAL_PATH, testCase.contents]]);
      const loaded = loadConfigWithDiagnostics(
        { globalPath: GLOBAL_PATH, projectPath: PROJECT_PATH },
        { projectTrusted: false, readFile: (path) => {
          const contents = files.get(path);
          if (contents === undefined) throw new Error("ENOENT");
          return contents;
        } },
      );

      expect(loaded.config.hostExecution.allow).toBe(false);
      expect(loaded.diagnostics.some((line) => line.includes("hostExecution"))).toBe(true);
    });
  }

  it("still grants when a well-formed file simply does not mention hostExecution", () => {
    const loaded = loadConfigWithDiagnostics(
      { globalPath: GLOBAL_PATH, projectPath: PROJECT_PATH },
      { projectTrusted: false, readFile: (path) => {
        if (path !== GLOBAL_PATH) throw new Error("ENOENT");
        return '{"routeMode": "container-required"}';
      } },
    );

    expect(loaded.config.hostExecution.allow).toBe(true);
    expect(loaded.diagnostics).toEqual([]);
  });
});

describe("withSessionRoot — one owner for the session's own scope", () => {
  // Both entries (Pi's ctx.cwd, dsh's configured workspace) must include their own directory, or a fresh install
  // answers `workspace-not-allowed` for the very project it was pointed at.
  it("adds the session directory to the allowed roots", () => {
    const base = compileConfig({});
    expect(base.allowedWorkspaceRoots).toEqual([]);

    expect(withSessionRoot(base, "/work/proj").allowedWorkspaceRoots).toEqual(["/work/proj"]);
  });

  it("keeps configured roots and does not duplicate an already-covered one", () => {
    const base = compileConfig({ allowedWorkspaceRoots: ["/work"] });

    expect(withSessionRoot(base, "/work/proj").allowedWorkspaceRoots).toEqual(["/work", "/work/proj"]);
    expect(withSessionRoot(base, "/work").allowedWorkspaceRoots).toEqual(["/work"]);
  });

  it("does not mutate the config it was given", () => {
    const base = compileConfig({});
    withSessionRoot(base, "/work/proj");
    expect(base.allowedWorkspaceRoots).toEqual([]);
  });

  it("normalizes the session directory the same way configured roots are normalized", () => {
    expect(withSessionRoot(compileConfig({}), "/work/proj/../proj/").allowedWorkspaceRoots).toEqual(["/work/proj"]);
  });
});

describe("both harness entries use the one session-scope owner", () => {
  // The Pi entry and the dsh entry must not answer "which directory is in scope?" differently. dsh used to omit the
  // call entirely, so a fresh install denied the workspace it was explicitly pointed at.
  const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

  it("the Pi entry composes the session cwd through withSessionRoot", () => {
    expect(read("../../extensions/index.ts")).toMatch(/withSessionRoot\(base, cwd\)/);
  });

  it("the dsh entry composes its configured workspace through withSessionRoot", () => {
    expect(read("../../extensions/dsh/runtime.ts")).toMatch(/withSessionRoot\(loaded\.config, workspace\)/);
  });
});
