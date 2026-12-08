/**
 * Unit tests for the shared execution service (Slice 5).
 *
 * The service is the single funnel for `container-exec`, `routed-bash`,
 * `up`/`build`, and lifecycle operations. Fakes stand in for the adapters,
 * target store, and audit writer; assertions pin that every operation:
 * - freezes an {@link OperationPolicySnapshot} BEFORE target resolution;
 * - binds a frozen {@link ExecutionContext} (selection switch cannot
 *   redirect an in-flight operation);
 * - filters environment through `buildChildEnvironment` + the allowlist;
 * - carries nonzero target exits in the result (never throws);
 * - emits one audit record without environment values.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionService } from "../../src/execution-service.js";
import { RuntimeError } from "../../src/errors.js";
import type { AuditWriter } from "../../src/audit.js";
import type { AuditRecord, EffectiveConfig } from "../../src/types.js";
import { TargetStore, type ExecutionContext } from "../../src/target-store.js";
import type { DevcontainerAdapter, ExecResult, UpResult, BuildResult } from "../../src/runtime/devcontainer-adapter.js";
import type { DockerLifecycleAdapter, LifecycleConfirmation, LifecycleResult } from "../../src/runtime/docker-lifecycle.js";
import type { DockerContainer } from "../../src/runtime/docker-adapter.js";
import { testConfig } from "../fixtures/config.js";

function makeConfig(overrides: Partial<EffectiveConfig> = {}): EffectiveConfig {
  // This suite asserts the environment FILTER, and the shipped default allowlists nothing.
  return testConfig({ environmentAllowlist: ["FOO"], ...overrides });
}

function fakeTargetStore(snapshotStatus: string = "selected-valid"): { store: TargetStore; bound: ExecutionContext } {
  const ctx: ExecutionContext = {
    workspaceKey: "/ws/project-a",
    candidateId: "abc123",
    candidateName: "project-a",
    boundAt: "2026-08-31T09:47:28.000Z",
  };
  return {
    store: {
      bind: () => ctx,
      // The snapshot has to agree with what bind() returns: the service verifies the requested
      // container against the snapshot, and a fake that reports no candidate made every operation
      // look like a mismatch.
      snapshot: () => ({ status: snapshotStatus, workspaceKey: "/ws/project-a", candidateId: "abc123", detail: undefined }),
    } as unknown as TargetStore,
    bound: ctx,
  };
}

/** A store whose bind() refuses the way the real one does for a non-selectable status. */
function refusingTargetStore(snapshotStatus: string, error: RuntimeError): TargetStore {
  return {
    bind: () => {
      throw error;
    },
    snapshot: () => ({ status: snapshotStatus, workspaceKey: undefined, candidateId: undefined, detail: undefined }),
  } as unknown as TargetStore;
}

interface ExecCall {
  workspace: string;
  containerId: string;
  cmd: string;
  args: readonly string[];
  options: Record<string, unknown>;
}

function fakeDevcontainer(results: ExecResult[]): { adapter: DevcontainerAdapter; calls: ExecCall[]; up: ReturnType<typeof vi.fn>; build: ReturnType<typeof vi.fn> } {
  const calls: ExecCall[] = [];
  const up = vi.fn(async (): Promise<UpResult> => {
    return { containerId: "up123", remoteUser: "vscode" };
  });
  const build = vi.fn(async (): Promise<BuildResult> => {
    return { imageName: "img:tag" };
  });
  const adapter: DevcontainerAdapter = {
    up,
    build,
    exec: vi.fn(async (workspace, containerId, cmd, args, options = {}) => {
      calls.push({ workspace, containerId, cmd, args, options });
      const next = results.shift();
      if (next === undefined) throw new Error("unexpected exec call");
      return next;
    }),
  };
  return { adapter, calls, up, build };
}

function fakeDockerLifecycle(): { adapter: DockerLifecycleAdapter; calls: Array<{ action: "stop" | "remove"; container: DockerContainer }> } {
  const calls: Array<{ action: "stop" | "remove"; container: DockerContainer }> = [];
  const adapter: DockerLifecycleAdapter = {
    logs: vi.fn(),
    restart: vi.fn(async (container: DockerContainer): Promise<LifecycleResult> => ({
      status: "done" as const,
      action: "restart" as const,
      containerId: container.id,
    })),
    stop: vi.fn(async (container: DockerContainer, confirmation?: LifecycleConfirmation): Promise<LifecycleResult> => {
      calls.push({ action: "stop", container });
      return confirmation === undefined
        ? { status: "confirmation-required" as const, action: "stop" as const, containerId: container.id, containerName: container.name, instruction: "confirm" }
        : { status: "done" as const, action: "stop" as const, containerId: container.id };
    }),
    remove: vi.fn(async (container: DockerContainer, confirmation?: LifecycleConfirmation): Promise<LifecycleResult> => {
      calls.push({ action: "remove", container });
      return confirmation === undefined
        ? { status: "confirmation-required" as const, action: "remove" as const, containerId: container.id, containerName: container.name, instruction: "confirm" }
        : { status: "done" as const, action: "remove" as const, containerId: container.id };
    }),
  };
  return { adapter, calls };
}

function makeService(
  parts: { devcontainer?: DevcontainerAdapter; dockerLifecycle?: DockerLifecycleAdapter; config?: EffectiveConfig; audit?: AuditWriter; autoSelect?: (workspace: string) => Promise<void>; snapshotStatus?: string; targetStore?: TargetStore } = {},
) {
  const devcontainer = parts.devcontainer ?? fakeDevcontainer([]).adapter;
  const dockerLifecycle = parts.dockerLifecycle ?? fakeDockerLifecycle().adapter;
  const audit: AuditWriter = {
    write: vi.fn(),
    prune: vi.fn(),
  };
  const store =
    parts.targetStore !== undefined
      ? { store: parts.targetStore, bound: fakeTargetStore().bound }
      : fakeTargetStore(parts.snapshotStatus ?? "selected-valid");
  const service = new ExecutionService({
    config: parts.config ?? makeConfig(),
    targetStore: store.store,
    devcontainer,
    dockerLifecycle,
    audit: parts.audit ?? audit,
    ...(parts.autoSelect !== undefined ? { autoSelect: parts.autoSelect } : {}),
  });
  return { service, audit: parts.audit ?? audit, store };
}

const container: DockerContainer = {
  id: "abc123",
  name: "project-a",
  state: "running",
  status: "Up 5 minutes",
  image: "devcontainer:latest",
  created: "2026-08-31T09:00:00.000Z",
  labels: {},
};

const execOk: ExecResult = { exitCode: 0, signal: null, durationMs: 12, truncated: false, stdout: "ok", stderr: "" };

describe("ExecutionService.exec", () => {
  it("freezes policy, binds the target, filters env, and returns the outcome with output", async () => {
    const { adapter, calls } = fakeDevcontainer([{ ...execOk, stdout: "line1\nline2" }]);
    const { service, audit } = makeService({ devcontainer: adapter });
    const outcome = await service.exec({
      operation: "container-exec",
      initiator: "tool",
      workspace: "/ws/project-a",
      cmd: "ls",
      args: ["-la"],
      environment: { FOO: "bar" },
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.candidateId).toBe("abc123");
    expect(outcome.policyAuthorized).toBe(true);
    expect(outcome.stdout).toBe("line1\nline2");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.containerId).toBe("abc123");
    expect(calls[0]!.options.remoteEnv).toEqual({ FOO: "bar" });
    // Audit: one record, fingerprint only, no environment values.
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as AuditRecord;
    expect(record.version).toBe(1);
    expect(record.operation).toBe("container-exec");
    expect(record.policyAuthorized).toBe(true);
    expect(record.commandFingerprint).toBeTypeOf("string");
    expect(record.commandText).toBeUndefined();
    expect(JSON.stringify(record)).not.toContain("FOO=bar");
  });

  it("throws policy-denied before touching the adapter when environment is denied", async () => {
    const { adapter, calls } = fakeDevcontainer([execOk]);
    const { service } = makeService({ devcontainer: adapter });
    await expect(
      service.exec({
        operation: "container-exec",
        initiator: "tool",
        workspace: "/ws/project-a",
        cmd: "ls",
        args: [],
        environment: { SECRET_KEY: "leak" },
      }),
    ).rejects.toMatchObject({ kind: "policy-denied" });
    expect(calls).toHaveLength(0);
  });

  it("delivers a harness-declared environment verbatim while the allowlist still governs inherited values", async () => {
    // dsh's `ShellExecRequest.env`/`dshEnv` are values a trusted in-process caller declared for THIS
    // command (hook bridges, DSH_* facts), not ambient state the allowlist governs. They must arrive
    // even though `DSH_CALL_ID` is not allowlisted — and the allowlisted inherited value must still
    // be filtered and still win for its own name.
    const { adapter, calls } = fakeDevcontainer([execOk]);
    const { service } = makeService({ devcontainer: adapter });
    await service.exec({
      operation: "routed-bash",
      initiator: "routed-bash",
      workspace: "/ws/project-a",
      cmd: "/bin/sh",
      args: ["-lc", "env"],
      environment: { FOO: "bar" },
      explicitEnvironment: { DSH_CALL_ID: "c1", CLAUDE_PROJECT_DIR: "/p" },
    });
    expect(calls[0]!.options.remoteEnv).toEqual({
      FOO: "bar",
      DSH_CALL_ID: "c1",
      CLAUDE_PROJECT_DIR: "/p",
    });
  });

  it("throws policy-denied for stop/remove when destructive grants are off", async () => {
    const { adapter, calls } = fakeDockerLifecycle();
    const { service } = makeService({ dockerLifecycle: adapter });
    await expect(
      service.lifecycle({ operation: "stop", initiator: "tool", workspace: "/ws/project-a", container, confirmation: undefined }),
    ).rejects.toMatchObject({ kind: "policy-denied" });
    expect(calls).toHaveLength(0);
  });

  it("audits a DENIED attempt before throwing", async () => {
    const { adapter } = fakeDockerLifecycle();
    const { service, audit } = makeService({ dockerLifecycle: adapter });
    await expect(
      service.lifecycle({ operation: "stop", initiator: "tool", workspace: "/ws/project-a", container, confirmation: undefined }),
    ).rejects.toMatchObject({ kind: "policy-denied" });
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as AuditRecord;
    expect(record.policyAuthorized).toBe(false);
    expect(record.policyDenialReason).toBe("destructive-operation-disabled");
  });

  it("pins the exact field set of a refusal record (characterization)", async () => {
    const { adapter } = fakeDockerLifecycle();
    const { service, audit } = makeService({ dockerLifecycle: adapter });
    await expect(
      service.lifecycle({ operation: "stop", initiator: "tool", workspace: "/ws/project-a", container, confirmation: undefined }),
    ).rejects.toMatchObject({ kind: "policy-denied" });

    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as AuditRecord;

    // A refusal is written by the same builder as every other record, so its
    // field set must not drift: exactly these keys, no command identity (a
    // refusal carries no argv), no duration or exit accounting.
    expect(record).toEqual({
      version: 1,
      at: expect.any(String),
      operation: "stop",
      initiator: "tool",
      workspace: "/ws/project-a",
      policyAuthorized: false,
      policyDenialReason: "destructive-operation-disabled",
      outputTruncated: false,
      commandCapture: "fingerprint-only",
    });
  });

  it("executes from a cwd outside the target and records which cwd asked (AC-8)", async () => {
    const { adapter, calls } = fakeDevcontainer([execOk]);
    const { service, audit } = makeService({ devcontainer: adapter });
    // A request from a workspace that is not itself a DevContainer project is the
    // explicit-selection workflow: stand in a plain repository and drive the target.
    // (The refusal of a cwd that IS another project is pinned in
    // execution-routing.test.ts, where the probe is injectable.)
    await service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/other", cmd: "ls", args: [] });
    expect(calls[0]!.workspace).toBe("/ws/project-a");
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as AuditRecord;
    expect(record.workspace).toBe("/ws/project-a");
    expect(record.requestedCwd).toBe("/ws/other");
  });

  it("sends the BOUND target workspace to the CLI, not the caller workspace", async () => {
    const { adapter, calls } = fakeDevcontainer([execOk]);
    const { service } = makeService({ devcontainer: adapter });
    await service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a/sub", cmd: "ls", args: [] });
    expect(calls[0]!.workspace).toBe("/ws/project-a");
  });

  it("audits an adapter failure for up instead of losing it", async () => {
    const throwing: DevcontainerAdapter = {
      up: vi.fn(async () => {
        throw new RuntimeError({ kind: "daemon-unavailable", message: "no daemon" });
      }),
      build: vi.fn(),
      exec: vi.fn(),
    };
    const { service, audit } = makeService({ devcontainer: throwing });
    await expect(
      service.up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-a" }),
    ).rejects.toMatchObject({ kind: "daemon-unavailable" });
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as AuditRecord;
    expect(record.operation).toBe("up");
    expect(record.errorSummary).toBe("no daemon");
  });

  it("carries a nonzero container-side exit in the outcome (never throws)", async () => {
    const { adapter } = fakeDevcontainer([{ ...execOk, exitCode: 42 }]);
    const { service } = makeService({ devcontainer: adapter });
    const outcome = await service.exec({
      operation: "container-exec",
      initiator: "tool",
      workspace: "/ws/project-a",
      cmd: "exit",
      args: ["42"],
    });
    expect(outcome.exitCode).toBe(42);
  });

  it("records an error summary and rethrows adapter failures", async () => {
    const throwing: DevcontainerAdapter = {
      up: vi.fn(),
      build: vi.fn(),
      exec: vi.fn(async () => {
        throw new RuntimeError({ kind: "target-stopped", message: "gone" });
      }),
    };
    const { service, audit } = makeService({ devcontainer: throwing });
    await expect(
      service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "ls", args: [] }),
    ).rejects.toMatchObject({ kind: "target-stopped" });
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as AuditRecord;
    expect(record.errorSummary).toBe("gone");
    expect(record.exitCode).toBeNull();
  });

  it("audits a pre-spawn target refusal and rethrows the typed error", async () => {
    const refusal = new RuntimeError({
      kind: "no-candidate",
      message: "No DevContainer target is selected.",
      remedy: "Run /devcontainer list then /devcontainer use <workspace>.",
    });
    const { service, audit } = makeService({ targetStore: refusingTargetStore("none", refusal) });

    await expect(
      service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "ls", args: [] }),
    ).rejects.toMatchObject({ kind: "no-candidate" });

    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as AuditRecord;
    expect(record).toMatchObject({
      operation: "container-exec",
      initiator: "tool",
      workspace: "/ws/project-a",
      policyAuthorized: true,
      outputTruncated: false,
    });
    expect(record.errorSummary).toContain("No DevContainer target is selected.");
  });

  it("records the transient refresh refusal with its own kind", async () => {
    const refusal = new RuntimeError({
      kind: "target-refreshing",
      message: "Target state is refreshing; retry the operation.",
    });
    const { service, audit } = makeService({ targetStore: refusingTargetStore("refreshing", refusal) });

    await expect(
      service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "ls", args: [] }),
    ).rejects.toMatchObject({ kind: "target-refreshing" });

    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as AuditRecord;
    expect(record.errorSummary).toContain("refreshing");
  });

  it("omits --remote-env entirely when no environment is requested", async () => {
    const { adapter, calls } = fakeDevcontainer([execOk]);
    const { service } = makeService({ devcontainer: adapter });
    await service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "ls", args: [] });
    expect(calls[0]!.options.remoteEnv).toBeUndefined();
  });

  it("invokes autoSelect before bind when no target is selected", async () => {
    const { adapter, calls } = fakeDevcontainer([execOk]);
    const autoSelect = vi.fn(async () => undefined);
    const { service } = makeService({ devcontainer: adapter, autoSelect, snapshotStatus: "none" });
    await service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "ls", args: [] });
    expect(autoSelect).toHaveBeenCalledWith("/ws/project-a");
  });

  it("skips autoSelect when a target is already selected", async () => {
    const { adapter, calls } = fakeDevcontainer([execOk]);
    const autoSelect = vi.fn(async () => undefined);
    const { service } = makeService({ devcontainer: adapter, autoSelect, snapshotStatus: "selected-valid" });
    await service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "ls", args: [] });
    expect(autoSelect).not.toHaveBeenCalled();
  });

  it("does not auto-select for up/build (explicit workspace operations)", async () => {
    const autoSelect = vi.fn(async () => undefined);
    const { adapter, up } = fakeDevcontainer([execOk]);
    const { service } = makeService({ devcontainer: adapter, autoSelect, snapshotStatus: "none" });
    await service.up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-a" });
    expect(autoSelect).not.toHaveBeenCalled();
  });
});

describe("ExecutionService.up/build", () => {
  it("up freezes policy, calls the adapter, audits targetId, and returns container identity", async () => {
    const { adapter, up } = fakeDevcontainer([execOk]);
    const { service, audit } = makeService({ devcontainer: adapter });
    const outcome = await service.up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-a" });
    expect(up).toHaveBeenCalledTimes(1);
    expect(outcome.candidateId).toBe("up123");
    expect(outcome.remoteUser).toBe("vscode");
    expect(outcome.policyAuthorized).toBe(true);
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as AuditRecord;
    expect(record.operation).toBe("up");
    expect(record.targetId).toBe("up123");
    expect(record.workspace).toBe("/ws/project-a");
  });

  it("build passes optional flags and audits the image name", async () => {
    const { adapter, build } = fakeDevcontainer([execOk]);
    const { service, audit } = makeService({ devcontainer: adapter });
    const outcome = await service.build({ operation: "build", initiator: "tool", workspace: "/ws/project-a", noCache: true, imageName: "img:tag" });
    expect(build).toHaveBeenCalledWith(
      "/ws/project-a",
      expect.objectContaining({ noCache: true, imageName: "img:tag" }),
    );
    expect(outcome.imageName).toBe("img:tag");
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as AuditRecord;
    expect(record.operation).toBe("build");
  });
});

describe("ExecutionService.rebuild", () => {
  // `rebuild` deletes the container first, so it answers to the removal grant (see policy).
  const granted = () => makeConfig({ destructive: { allowStop: false, allowRemove: true } });

  it("refuses without a confirmation and audits the refusal", async () => {
    const { adapter, up } = fakeDevcontainer([execOk]);
    const { service, audit } = makeService({ devcontainer: adapter, config: granted() });

    const result = await service.rebuild({ operation: "rebuild", initiator: "tool", workspace: "/ws/project-a" });

    expect(result.status).toBe("confirmation-required");
    expect(up).not.toHaveBeenCalled();
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as AuditRecord;
    expect(record.operation).toBe("rebuild");
    expect(record.errorSummary).toBe("confirmation required");
    expect(record.exitCode).toBe(null);
  });

  it("requires the confirmation to name the workspace being replaced", async () => {
    const { adapter, up } = fakeDevcontainer([execOk]);
    const { service } = makeService({ devcontainer: adapter, config: granted() });

    const result = await service.rebuild({
      operation: "rebuild",
      initiator: "tool",
      workspace: "/ws/project-a",
      confirmation: { token: "fresh", workspaceKey: "/ws/other-project" },
    });

    expect(result.status).toBe("confirmation-required");
    expect(up).not.toHaveBeenCalled();
  });

  it("recreates the container and audits the resulting target", async () => {
    const { adapter, up } = fakeDevcontainer([execOk]);
    const { service, audit } = makeService({ devcontainer: adapter, config: granted() });

    const result = await service.rebuild({
      operation: "rebuild",
      initiator: "slash-command",
      workspace: "/ws/project-a",
      noCache: true,
      confirmation: { token: "fresh", workspaceKey: "/ws/project-a", containerId: "old123" },
    });

    expect(result.status).toBe("done");
    if (result.status !== "done") throw new Error("unreachable");
    expect(result.outcome).toMatchObject({ operation: "rebuild", candidateId: "up123", policyAuthorized: true });
    // The flag that makes `up` delete instead of reuse is this operation's whole point.
    expect(up).toHaveBeenCalledWith("/ws/project-a", expect.objectContaining({ removeExistingContainer: true, noCache: true }));
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as AuditRecord;
    expect(record.operation).toBe("rebuild");
    expect(record.targetId).toBe("up123");
    expect(record.exitCode).toBe(0);
  });

  it("denies a rebuild without the removal grant, before the adapter runs", async () => {
    const { adapter, up } = fakeDevcontainer([execOk]);
    const { service, audit } = makeService({
      devcontainer: adapter,
      config: makeConfig({ destructive: { allowStop: false, allowRemove: false } }),
    });

    await expect(
      service.rebuild({
        operation: "rebuild",
        initiator: "tool",
        workspace: "/ws/project-a",
        confirmation: { token: "fresh", workspaceKey: "/ws/project-a" },
      }),
    ).rejects.toMatchObject({ kind: "policy-denied" });
    expect(up).not.toHaveBeenCalled();
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as AuditRecord;
    expect(record.policyDenialReason).toBe("destructive-operation-disabled");
  });
});
describe("ExecutionService.lifecycle", () => {
  it("requires confirmation when none is provided (noninteractive cannot bypass)", async () => {
    const { adapter, calls } = fakeDockerLifecycle();
    const { service } = makeService({ dockerLifecycle: adapter, config: makeConfig({ destructive: { allowStop: true, allowRemove: false } }) });
    const result = await service.lifecycle({
      operation: "stop",
      initiator: "tool",
      workspace: "/ws/project-a",
      container,
      confirmation: undefined,
    });
    expect(result.status).toBe("confirmation-required");
    expect(calls).toHaveLength(1);
  });

  it("performs a confirmed stop and audits it", async () => {
    const { adapter, calls } = fakeDockerLifecycle();
    const { service, audit } = makeService({
      dockerLifecycle: adapter,
      config: makeConfig({ destructive: { allowStop: true, allowRemove: false } }),
    });
    const confirmation: LifecycleConfirmation = { token: "fresh", action: "stop", containerId: "abc123" };
    const result = await service.lifecycle({ operation: "stop", initiator: "tool", workspace: "/ws/project-a", container, confirmation });
    expect(result.status).toBe("done");
    expect(calls).toHaveLength(1);
    const record = (audit.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as AuditRecord;
    expect(record.operation).toBe("stop");
    expect(record.targetId).toBe("abc123");
    expect(record.exitCode).toBe(0);
  });
});

describe("bound container identity (L3-07)", () => {
  // `makeService`'s fake store binds container `abc123` for workspace `/ws/project-a`; anything else
  // names a container the service did not authorize.
  const recordList = (audit: AuditWriter): AuditRecord[] =>
    (audit.write as unknown as { mock: { calls: [AuditRecord][] } }).mock.calls.map(([record]) => record);

  /** The fake lifecycle answers `logs` with a bounded empty read, like the real adapter does. */
  const lifecycle = (): DockerLifecycleAdapter => ({ ...fakeDockerLifecycle().adapter, logs: vi.fn(async () => ({ exitCode: 0, output: "log-line", truncated: false })) });

  it("refuses a logs request for a container that is not the bound target", async () => {
    const { service, audit } = makeService({ dockerLifecycle: lifecycle() });

    await expect(
      service.logs({ initiator: "slash-command", workspace: "/ws/project-a", containerId: "sibling" }),
    ).rejects.toMatchObject({ kind: "policy-denied" });

    // Refused before Docker runs, and the trail never records the caller's identity as the target.
    const records = recordList(audit);
    expect(records.every((record) => record.targetId !== "sibling")).toBe(true);
    expect(records.some((record) => record.errorSummary?.includes("is not the selected target"))).toBe(true);
  });

  it("acts on the bound container and records the bound identity", async () => {
    const { service, audit } = makeService({ dockerLifecycle: lifecycle() });

    await service.logs({ initiator: "slash-command", workspace: "/ws/project-a", containerId: "abc123" });

    const records = recordList(audit);
    expect(records.at(-1)?.targetId).toBe("abc123");
    expect(records.at(-1)?.operation).toBe("logs");
  });

  it("refuses a stop request for a container that is not the bound target, before the adapter runs", async () => {
    const { service, audit } = makeService({ dockerLifecycle: lifecycle() });
    const sibling: DockerContainer = { ...container, id: "sibling", name: "sibling" };

    await expect(
      service.lifecycle({
        operation: "stop",
        initiator: "slash-command",
        workspace: "/ws/project-a",
        container: sibling,
        confirmation: { token: "t", action: "stop", containerId: "sibling" },
      }),
    ).rejects.toMatchObject({ kind: "policy-denied" });

    expect(recordList(audit).some((record) => record.targetId === "sibling")).toBe(false);
  });

  it("still runs the lifecycle operation for the bound container", async () => {
    const { service } = makeService({
      dockerLifecycle: lifecycle(),
      config: makeConfig({ destructive: { allowStop: true, allowRemove: false } }),
    });

    const result = await service.lifecycle({
      operation: "stop",
      initiator: "slash-command",
      workspace: "/ws/project-a",
      container,
      confirmation: { token: "t", action: "stop", containerId: "abc123" },
    });

    expect(result.status).toBe("done");
  });
});

describe("bound container identity with the REAL store (L3-07)", () => {
  // The suite above uses a fake store whose bind() always succeeds, which is exactly why the
  // over-refusal the review found (a STOPPED target could no longer be logged, stopped or removed)
  // was invisible. These drive the real TargetStore.
  const realStore = (state: "running" | "exited", status: "selected-valid" | "selected-stopped") => {
    const store = new TargetStore({ clock: () => "2026-09-16T00:00:00.000Z" });
    return store
      .select({
        status,
        workspaceKey: "/ws/project-a",
        candidate: { id: "abc123", name: "project-a", workspaceKey: "/ws/project-a", state, status: state },
      })
      .then(() => store);
  };

  const withLifecycle = (store: TargetStore, config = makeConfig()) => {
    const lifecycle: DockerLifecycleAdapter = {
      ...fakeDockerLifecycle().adapter,
      logs: vi.fn(async () => ({ exitCode: 0, output: "log-line", truncated: false })),
    };
    const audit: AuditWriter = { write: vi.fn(), prune: vi.fn() };
    return new ExecutionService({
      config,
      targetStore: store,
      devcontainer: fakeDevcontainer([]).adapter,
      dockerLifecycle: lifecycle,
      audit,
    });
  };

  it("logs a STOPPED target (reading the logs of an exited container is the point)", async () => {
    const store = await realStore("exited", "selected-stopped");
    const service = withLifecycle(store);

    await expect(
      service.logs({ initiator: "slash-command", workspace: "/ws/project-a", containerId: "abc123" }),
    ).resolves.toMatchObject({ output: "log-line" });
  });

  it("stops and removes a STOPPED target (cleanup must not need a running container)", async () => {
    const store = await realStore("exited", "selected-stopped");
    const service = withLifecycle(store, makeConfig({ destructive: { allowStop: true, allowRemove: true } }));
    const stoppedContainer: DockerContainer = {
      id: "abc123",
      name: "project-a",
      state: "exited",
      status: "exited",
      image: "",
      created: "",
      labels: {},
    };

    await expect(
      service.lifecycle({
        operation: "remove",
        initiator: "slash-command",
        workspace: "/ws/project-a",
        container: stoppedContainer,
        confirmation: { token: "t", action: "remove", containerId: "abc123" },
      }),
    ).resolves.toMatchObject({ status: "done" });
  });

  it("still refuses a container that is not the selected candidate, with the real store", async () => {
    const store = await realStore("running", "selected-valid");
    const service = withLifecycle(store);

    await expect(
      service.logs({ initiator: "slash-command", workspace: "/ws/project-a", containerId: "sibling" }),
    ).rejects.toMatchObject({ kind: "policy-denied" });
  });

  it("refuses with the store's own typed error when nothing is selected at all", async () => {
    const store = new TargetStore({ clock: () => "2026-09-16T00:00:00.000Z" });
    const service = withLifecycle(store);

    // The refusal is the selection's, not a generic denial: `no-candidate` names the remedy.
    await expect(
      service.logs({ initiator: "slash-command", workspace: "/ws/project-a", containerId: "abc123" }),
    ).rejects.toMatchObject({ kind: "no-candidate" });
  });
});

describe("a parked target is re-derived before the refusal escapes (stale-target self-heal)", () => {
  // `/devcontainer up` output goes to the operator UI, and lifecycle slash commands render there too; this is
  // the live path that used to fail closed forever after a container appeared out-of-band. The rule itself is
  // unit-tested in `target-repair.test.ts`; these pin the TRIGGER: which statuses may attempt a repair, and that
  // a successful repair lets the very same call proceed.
  const parkedStore = (status: string, onRepair?: () => void) => {
    let current = status;
    const bound: ExecutionContext = {
      workspaceKey: "/ws/project-a",
      candidateId: "appeared",
      candidateName: "project-a",
      boundAt: "2026-09-28T00:00:00.000Z",
    };
    const store = {
      bind: () => {
        if (current === "selected-valid") return bound;
        throw new RuntimeError({ kind: "target-stopped", message: `Selected target for /ws/project-a is stopped.` });
      },
      snapshot: () =>
        current === "selected-valid"
          ? { status: current, workspaceKey: "/ws/project-a", candidateId: "appeared", detail: undefined }
          : { status: current, workspaceKey: "/ws/project-a", candidateId: undefined, detail: "parked" },
      select: async () => {
        current = "selected-valid";
        onRepair?.();
      },
    } as unknown as TargetStore;
    return store;
  };

  const withHook = (store: TargetStore, autoSelect: (workspace: string) => Promise<void>) =>
    new ExecutionService({
      config: makeConfig(),
      targetStore: store,
      devcontainer: fakeDevcontainer([{ exitCode: 0, signal: null, stdout: "ok", stderr: "", truncated: false, durationMs: 1 }]).adapter,
      dockerLifecycle: fakeDockerLifecycle().adapter,
      audit: { write: vi.fn(), prune: vi.fn() },
      autoSelect,
    });

  for (const status of ["selected-stopped", "selected-missing"] as const) {
    it(`attempts a repair for ${status} and succeeds when the hook adopts the running container`, async () => {
      let repaired = false;
      const store = parkedStore(status, () => {
        repaired = true;
      });
      const archive = fakeDevcontainer([{ exitCode: 0, signal: null, stdout: "ok", stderr: "", truncated: false, durationMs: 1 }]);
      const service = new ExecutionService({
        config: makeConfig(),
        targetStore: store,
        devcontainer: archive.adapter,
        dockerLifecycle: fakeDockerLifecycle().adapter,
        audit: { write: vi.fn(), prune: vi.fn() },
        autoSelect: async () => {
          await (store as unknown as { select: (t: unknown) => Promise<void> }).select({ status: "selected-valid" });
        },
      });

      const outcome = await service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "echo", args: ["hi"] });

      expect(repaired).toBe(true);
      expect(outcome.exitCode).toBe(0);
    });
  }

  it("does not attempt a repair for a fail-closed status that is not reality-derived", async () => {
    for (const status of ["selected-ambiguous", "selected-policy-denied", "refreshing"] as const) {
      const hook = vi.fn(async () => undefined);
      const service = withHook(parkedStore(status), hook);

      await expect(
        service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "echo", args: [] }),
      ).rejects.toMatchObject({ kind: "target-stopped" });
      expect(hook).not.toHaveBeenCalled();
    }
  });

  it("still refuses when the repair finds nothing to adopt", async () => {
    const service = withHook(parkedStore("selected-stopped"), async () => undefined);

    await expect(
      service.exec({ operation: "container-exec", initiator: "tool", workspace: "/ws/project-a", cmd: "echo", args: [] }),
    ).rejects.toMatchObject({ kind: "target-stopped" });
  });
});

describe("one lifecycle operation per workspace (single-flight)", () => {
  // Two sessions can point at the same workspace. Each used to spawn its own `devcontainer up` + buildx build for
  // the SAME image; on a real project both then stalled on one build while a fresh fetch of the mirror was fast.
  // The duplicate is refused with a message that says what is already running and what to do.
  const slowUp = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Only the FIRST workspace blocks, so a test can prove a different workspace is not blocked by it.
    const up = vi.fn(async (workspace: string) => {
      if (workspace === "/ws/project-a") await gate;
      return { candidateId: "c1", reused: false, workspace, configPath: undefined, version: "0.89.0", outcome: "success" };
    });
    return { up, release };
  };

  it("refuses a second up for the same workspace with a friendly, typed error", async () => {
    const { up, release } = slowUp();
    const archive = fakeDevcontainer([]);
    const service = new ExecutionService({
      config: makeConfig(),
      targetStore: fakeTargetStore().store,
      devcontainer: { ...(archive.adapter as object), up } as unknown as DevcontainerAdapter,
      dockerLifecycle: fakeDockerLifecycle().adapter,
      audit: { write: vi.fn(), prune: vi.fn() },
    });

    const first = service.up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-a" });
    const error = await service
      .up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-a" })
      .catch((thrown: unknown) => thrown);

    expect((error as RuntimeError).kind).toBe("lifecycle-in-flight");
    expect((error as RuntimeError).message).toContain("`up` is already running for /ws/project-a");
    expect((error as RuntimeError).message).toMatch(/started \d+s ago/);
    expect((error as RuntimeError).remedy).toMatch(/operation log/i);
    // The duplicate must never reach the adapter.
    expect(up).toHaveBeenCalledTimes(1);

    release();
    await first;
  });

  it("releases the slot after success and after failure", async () => {
    const archive = fakeDevcontainer([{ exitCode: 0, signal: null, stdout: "ok", stderr: "", truncated: false, durationMs: 1 }]);
    const service = new ExecutionService({
      config: makeConfig(),
      targetStore: fakeTargetStore().store,
      devcontainer: archive.adapter,
      dockerLifecycle: fakeDockerLifecycle().adapter,
      audit: { write: vi.fn(), prune: vi.fn() },
    });

    await service.up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-a" });
    await expect(service.up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-a" })).resolves.toBeDefined();
  });

  it("does not block a different workspace", async () => {
    const { up, release } = slowUp();
    const archive = fakeDevcontainer([]);
    const service = new ExecutionService({
      config: makeConfig({ allowedWorkspaceRoots: ["/ws"] }),
      targetStore: fakeTargetStore().store,
      devcontainer: { ...(archive.adapter as object), up } as unknown as DevcontainerAdapter,
      dockerLifecycle: fakeDockerLifecycle().adapter,
      audit: { write: vi.fn(), prune: vi.fn() },
    });

    const first = service.up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-a" });
    await expect(service.up({ operation: "up", initiator: "slash-command", workspace: "/ws/project-b" })).resolves.toBeDefined();
    release();
    await first;
  });
});

describe("a workspace-not-allowed refusal names the facts and the fix", () => {
  // Before this the agent got "Operation 'container-exec' was denied: workspace-not-allowed." plus a generic
  // remedy: no workspace, no allowed set, no file to edit — and the allowed set ("session cwd plus configured
  // roots") is not guessable. A reported session could only guess.
  const service = () =>
    new ExecutionService({
      config: makeConfig({ allowedWorkspaceRoots: ["/ws/project-a"] }),
      targetStore: fakeTargetStore().store,
      devcontainer: fakeDevcontainer([]).adapter,
      dockerLifecycle: fakeDockerLifecycle().adapter,
      audit: { write: vi.fn(), prune: vi.fn() },
      policyContext: {
        sessionCwd: "/ws/project-a",
        globalConfigPath: "/agent/extensions/pi-devcontainer-manager.json",
      },
    });

  it("lists the requested workspace, the session cwd and the effective roots", async () => {
    const error = await service()
      .exec({ operation: "container-exec", initiator: "tool", workspace: "/other/project", cmd: "pwd", args: [] })
      .catch((thrown: unknown) => thrown);

    const message = (error as RuntimeError).message;
    expect(error).toMatchObject({ kind: "policy-denied" });
    expect(message).toContain("workspace-not-allowed");
    expect(message).toContain("requested workspace: /other/project");
    expect(message).toContain("session cwd (always allowed): /ws/project-a");
    expect(message).toContain("allowed roots: /ws/project-a");
  });

  it("names the global config file and the /reload requirement in the remedy", async () => {
    const error = await service()
      .exec({ operation: "container-exec", initiator: "tool", workspace: "/other/project", cmd: "pwd", args: [] })
      .catch((thrown: unknown) => thrown);

    const remedy = (error as RuntimeError).remedy ?? "";
    expect(remedy).toContain("/agent/extensions/pi-devcontainer-manager.json");
    expect(remedy).toContain("GLOBAL config");
    expect(remedy).toMatch(/project config can only narrow/i);
    expect(remedy).toContain("/reload");
  });

  it("keeps the generic remedy for the other denial reasons", async () => {
    const error = await new ExecutionService({
      config: makeConfig({ destructive: { allowRemove: false, allowStop: false } }),
      targetStore: fakeTargetStore().store,
      devcontainer: fakeDevcontainer([]).adapter,
      dockerLifecycle: fakeDockerLifecycle().adapter,
      audit: { write: vi.fn(), prune: vi.fn() },
    })
      .lifecycle({
        operation: "stop",
        initiator: "slash-command",
        workspace: "/ws/project-a",
        container: { id: "abc123", name: "project-a", state: "running", status: "running", image: "", created: "", labels: {} },
        confirmation: { token: "t", action: "stop", containerId: "abc123" },
      })
      .catch((thrown: unknown) => thrown);

    expect((error as RuntimeError).message).toContain("destructive-operation-disabled");
    expect((error as RuntimeError).remedy).toMatch(/Review workspace-root/i);
  });
});
