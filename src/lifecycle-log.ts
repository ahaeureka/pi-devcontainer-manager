import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { OperationKind } from "./types.js";

export const DEFAULT_LIFECYCLE_LOG_RETENTION_DAYS = 14;
export const DEFAULT_LIFECYCLE_LOG_MAX_BYTES = 10 * 1024 * 1024;

export type LifecycleLogOperation = Extract<
  OperationKind,
  "up" | "build" | "rebuild" | "setup" | "stop" | "remove" | "restart"
>;

export interface LifecycleLogMetadata {
  readonly operation: LifecycleLogOperation;
  readonly path: string;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly outcome?: LifecycleLogOutcome;
  readonly warning?: string;
  /** True when metadata is reconstructed from a prior session's file name. */
  readonly persisted?: true;
}

export interface LifecycleLogOutcome {
  readonly state: "completed" | "failed" | "denied" | "cancelled";
  readonly exitCode?: number | null;
  readonly durationMs?: number;
  readonly error?: string;
  readonly outputTruncated?: boolean;
}

export interface LifecycleLogStart {
  readonly operation: LifecycleLogOperation;
  readonly workspacePath: string;
}

/**
 * The most recent lifecycle failure, as the agent needs it.
 *
 * `/devcontainer up|build|rebuild|stop|remove|setup` results are rendered into the OPERATOR UI, not the model
 * context, so a slash-command failure would otherwise be invisible to the agent. The writer keeps the newest
 * failed run here and the facade folds it into the next turn's execution-context block.
 */
export interface LifecycleLogFailure {
  readonly operation: LifecycleLogOperation;
  readonly state: LifecycleLogOutcome["state"];
  /** Transcript path, when one could be written. */
  readonly path?: string;
  readonly error?: string;
}

export interface LifecycleLogRun {
  readonly path?: string;
  readonly warning?: string;
  setCommand(argv: readonly string[]): void;
  stdout(chunk: string | Uint8Array): void;
  stderr(chunk: string | Uint8Array): void;
  note(message: string): void;
  finish(outcome: LifecycleLogOutcome): void;
}

export interface LifecycleLogWriterOptions {
  /** Pi session cwd; determines the project-local default when no directory is supplied. */
  readonly workspacePath?: string;
  readonly directory?: string;
  readonly retentionDays?: number;
  readonly maxBytes?: number;
  readonly now?: () => Date;
  readonly randomSuffix?: () => string;
}

/**
 * Returns the project-local, operator-owned directory for raw lifecycle diagnostics.
 * The session cwd is explicit in production; `process.cwd()` keeps direct library use local too.
 */
export function defaultLifecycleLogDirectory(workspacePath = process.cwd()): string {
  return join(workspacePath, ".pi", "devcontainer-manager", "lifecycle-logs");
}

/**
 * Writes raw diagnostic transcripts for lifecycle operations. Failures in this
 * best-effort writer never alter the operation it observes.
 */
export class LifecycleLogWriter {
  private latest?: LifecycleLogMetadata;
  private lastWarning?: string;
  private lastFailure?: LifecycleLogFailure;
  private readonly directory: string;
  private readonly retentionDays: number;
  private readonly maxBytes: number;
  private readonly now: () => Date;
  private readonly randomSuffix: () => string;

  constructor(options: LifecycleLogWriterOptions = {}) {
    this.directory = options.directory ?? defaultLifecycleLogDirectory(options.workspacePath);
    this.retentionDays = options.retentionDays ?? DEFAULT_LIFECYCLE_LOG_RETENTION_DAYS;
    this.maxBytes = options.maxBytes ?? DEFAULT_LIFECYCLE_LOG_MAX_BYTES;
    this.now = options.now ?? (() => new Date());
    this.randomSuffix = options.randomSuffix ?? (() => Math.random().toString(36).slice(2, 10));
  }

  start(input: LifecycleLogStart): LifecycleLogRun {
    const started = this.now();
    delete this.lastWarning;
    const startedAt = started.toISOString();

    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      chmodSync(this.directory, 0o700);
      this.prune(started);

      const filename = `${safeTimestamp(startedAt)}-${input.operation}-${safeSuffix(this.randomSuffix())}.log`;
      const path = join(this.directory, filename);
      writeFileSync(path, [
        "# DevContainer lifecycle diagnostic log\n",
        `operation: ${input.operation}\n`,
        `started: ${startedAt}\n`,
        `workspace: ${input.workspacePath}\n`,
      ].join(""), { encoding: "utf8", mode: 0o600, flag: "wx" });
      chmodSync(path, 0o600);

      const metadata: LifecycleLogMetadata = { operation: input.operation, path, startedAt };
      this.latest = metadata;
      return new FileLifecycleLogRun(path, this.maxBytes, (outcome, warning) => {
        this.latest = {
          ...metadata,
          completedAt: this.now().toISOString(),
          outcome,
          ...(warning === undefined ? {} : { warning }),
        };
        this.recordFailure(input.operation, path, outcome);
      });
    } catch (error) {
      const warning = `Lifecycle diagnostic log unavailable: ${messageFor(error)}`;
      this.lastWarning = warning;
      // No path, but the failure still has to be reportable: "the log is missing" must not turn into
      // "nothing happened".
      return new UnavailableLifecycleLogRun(warning, (outcome) => this.recordFailure(input.operation, undefined, outcome));
    }
  }

  /**
   * Take the newest unreported lifecycle failure, clearing it.
   *
   * Take-and-clear is the contract: the facade injects the result into the next turn's system prompt, and a
   * failure that stayed queued would be re-injected every turn for the rest of the session.
   */
  takeFailure(): LifecycleLogFailure | undefined {
    const failure = this.lastFailure;
    delete this.lastFailure;
    return failure;
  }

  private recordFailure(
    operation: LifecycleLogOperation,
    path: string | undefined,
    outcome: LifecycleLogOutcome,
  ): void {
    if (outcome.state === "completed") return;
    this.lastFailure = {
      operation,
      state: outcome.state,
      ...(path !== undefined ? { path } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  /**
   * Progress of the newest operation: its size and how long since it last grew.
   *
   * Deliberately returns only NUMBERS. The transcript is secret-bearing, so a UI notice built from this can say
   * "still working" or "possibly stalled" without ever printing captured output (`src/lifecycle-progress.ts`).
   */
  progress(): { operation: LifecycleLogOperation; path: string; bytes: number; idleMs: number } | undefined {
    const latest = this.latestRun();
    if (latest === undefined || latest.persisted === true) return undefined;
    try {
      const stats = statSync(latest.path);
      return {
        operation: latest.operation,
        path: latest.path,
        bytes: stats.size,
        idleMs: Math.max(0, Date.now() - stats.mtimeMs),
      };
    } catch {
      // The file was pruned/removed between the two reads: no progress to report.
      return undefined;
    }
  }

  latestRun(): LifecycleLogMetadata | undefined {
    if (this.latest !== undefined) return this.latest;
    try {
      const newest = readdirSync(this.directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".log"))
        .map((entry) => ({ name: entry.name, path: join(this.directory, entry.name), mtimeMs: statSync(join(this.directory, entry.name)).mtimeMs }))
        .sort((left, right) => right.mtimeMs - left.mtimeMs)[0];
      if (newest === undefined) return undefined;
      const operation = parseOperation(newest.name);
      return operation === undefined ? undefined : { operation, path: newest.path, startedAt: new Date(newest.mtimeMs).toISOString(), persisted: true };
    } catch {
      return undefined;
    }
  }
  latestWarning(): string | undefined {
    return this.latest?.warning ?? this.lastWarning;
  }


  private prune(now: Date): void {
    const cutoff = now.getTime() - this.retentionDays * 24 * 60 * 60 * 1_000;
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
      const path = join(this.directory, entry.name);
      if (statSync(path).mtimeMs < cutoff) {
        unlinkSync(path);
      }
    }
  }
}

class FileLifecycleLogRun implements LifecycleLogRun {
  private stdoutStarted = false;
  private stderrStarted = false;
  private outputBytes = 0;
  private capped = false;
  private finished = false;
  private writeWarning?: string;

  constructor(
    readonly path: string,
    private readonly maxBytes: number,
    private readonly onFinish: (outcome: LifecycleLogOutcome, warning?: string) => void,
  ) {}

  setCommand(argv: readonly string[]): void {
    this.writeControl(`command: ${JSON.stringify(argv)}\n`);
  }

  stdout(chunk: string | Uint8Array): void {
    if (!this.stdoutStarted) {
      this.stdoutStarted = true;
      this.writeControl("\n--- stdout ---\n");
    }
    this.writeOutput(chunk);
  }

  stderr(chunk: string | Uint8Array): void {
    if (!this.stderrStarted) {
      this.stderrStarted = true;
      this.writeControl("\n--- stderr ---\n");
    }
    this.writeOutput(chunk);
  }

  note(message: string): void {
    this.writeControl(`note: ${message}\n`);
  }

  finish(outcome: LifecycleLogOutcome): void {
    if (this.finished) return;
    this.finished = true;
    const effectiveOutcome: LifecycleLogOutcome = {
      ...outcome,
      ...(this.capped || outcome.outputTruncated === true ? { outputTruncated: true } : {}),
    };
    this.writeControl([
      "\n--- outcome ---\n",
      `state: ${effectiveOutcome.state}\n`,
      `exitCode: ${effectiveOutcome.exitCode ?? "n/a"}\n`,
      `durationMs: ${effectiveOutcome.durationMs ?? "n/a"}\n`,
      ...(effectiveOutcome.error === undefined ? [] : [`error: ${effectiveOutcome.error}\n`]),
      `outputTruncated: ${effectiveOutcome.outputTruncated === true}\n`,
    ].join(""));
    this.onFinish(effectiveOutcome, this.writeWarning);
  }

  private writeOutput(chunk: string | Uint8Array): void {
    if (this.capped || this.writeWarning !== undefined) return;
    const buffer = Buffer.from(chunk);
    const remaining = this.maxBytes - this.outputBytes;
    if (remaining <= 0) {
      this.cap();
      return;
    }

    const written = buffer.subarray(0, remaining);
    this.write(written);
    this.outputBytes += written.byteLength;
    if (written.byteLength < buffer.byteLength) this.cap();
  }

  private cap(): void {
    if (this.capped) return;
    this.capped = true;
    this.writeControl("\n--- lifecycle log output truncated at configured byte limit ---\n");
  }

  private writeControl(text: string): void {
    if (this.writeWarning !== undefined) return;
    this.write(text);
  }

  private write(content: string | Uint8Array): void {
    try {
      appendFileSync(this.path, content);
    } catch (error) {
      this.writeWarning = `Lifecycle diagnostic log write failed: ${messageFor(error)}`;
    }
  }
}

class UnavailableLifecycleLogRun implements LifecycleLogRun {
  constructor(
    readonly warning: string,
    private readonly onFinish: (outcome: LifecycleLogOutcome) => void = () => undefined,
  ) {}

  setCommand(_argv: readonly string[]): void {}
  stdout(_chunk: string | Uint8Array): void {}
  stderr(_chunk: string | Uint8Array): void {}
  note(_message: string): void {}
  finish(outcome: LifecycleLogOutcome): void {
    this.onFinish(outcome);
  }
}

function safeTimestamp(value: string): string {
  return value.replaceAll(":", "-");
}

function safeSuffix(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_") || "run";
}

function parseOperation(filename: string): LifecycleLogOperation | undefined {
  const match = /-(up|build|rebuild|setup|stop|remove)-[^/]+\.log$/.exec(filename);
  return match?.[1] as LifecycleLogOperation | undefined;
}

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
