import type { EffectiveConfig, ManagerConfig } from "./types.js";
/** The shipped configuration values — the single source of truth the docs are checked against. */
export declare const DEFAULTS: EffectiveConfig;
export interface ConfigPaths {
    globalPath: string;
    projectPath: string;
}
/**
 * Pi's config directory. `PI_CODING_AGENT_DIR` overrides the default
 * `~/.pi/agent` (Pi's `docs/environment-variables.md`), so a relocated agent
 * directory must move this extension's configuration file with it — otherwise a
 * config placed beside the extension auto-discovery folder is silently ignored
 * and the restrictive defaults apply instead.
 */
/**
 * The effective config for ONE session, with the session's own directory always usable.
 *
 * The policy scope must include the directory the operator opened (Pi: the session cwd; dsh: the configured
 * workspace) or nothing works out of the box — `allowedWorkspaceRoots` ships empty and a request for the very
 * project you are standing in would answer `workspace-not-allowed`. Both entries call this, so the two harnesses
 * cannot drift (the same "one owner" rule the path predicates follow).
 */
export declare function withSessionRoot(config: EffectiveConfig, sessionCwd: string): EffectiveConfig;
export declare function defaultAgentDirectory(env?: Readonly<Record<string, string | undefined>>, home?: string): string;
export declare function defaultConfigPaths(cwd: string, env?: Readonly<Record<string, string | undefined>>, home?: string): ConfigPaths;
export declare function loadConfig(paths: ConfigPaths, options: {
    projectTrusted: boolean;
    readFile?: (path: string) => string;
}): EffectiveConfig;
export declare function loadConfigWithDiagnostics(paths: ConfigPaths, options: {
    projectTrusted: boolean;
    readFile?: (path: string) => string;
}): {
    config: EffectiveConfig;
    diagnostics: string[];
};
/**
 * Report configuration that cannot take effect. Narrowing at a ceiling is
 * intentional — the ceilings protect the host — but doing it silently is not.
 */
export declare function describeConfigDiagnostics(global: ManagerConfig, project: ManagerConfig, options: {
    projectTrusted: boolean;
    projectPath?: string;
    projectFileExists?: boolean;
}): string[];
export declare function compileConfig(global?: ManagerConfig, project?: ManagerConfig): EffectiveConfig;
//# sourceMappingURL=config.d.ts.map