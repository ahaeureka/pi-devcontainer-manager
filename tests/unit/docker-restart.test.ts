/**
 * `restart` must be exactly "docker start": no build, no image, no recreation.
 *
 * The requirement comes from how the extension is used: a container that stopped (reboot, an operator
 * `docker stop`, a Docker restart) has to come back CHEAPLY and unchanged. `up` cannot promise that —
 * it is the Dev Containers CLI, which builds and creates when it finds nothing — and `rebuild` deletes
 * the container first. So this verb is pinned on the docker argv it produces and on what it refuses to
 * do, not on a rendered message.
 */
import { describe, expect, it, vi } from "vitest";
import { NodeDockerLifecycleAdapter } from "../../src/runtime/docker-lifecycle.js";
import type { DockerContainer } from "../../src/runtime/docker-adapter.js";

const CONTAINER: DockerContainer = {
  id: "abcdef1234567890",
  name: "vsc-project",
  image: "vsc-project-image",
  state: "exited",
  labels: {},
} as unknown as DockerContainer;

function adapterWith(exitCode: number, stdout = "abcdef123456\n", stderr = "") {
  const calls: { file: string; args: readonly string[] }[] = [];
  const runner = {
    exec: vi.fn(async (file: string, args: readonly string[]) => {
      calls.push({ file, args });
      return { exitCode, signal: null, durationMs: 1, truncated: false, stdout, stderr };
    }),
  };
  const adapter = new NodeDockerLifecycleAdapter(runner as never, {
    dockerPath: "docker",
    env: {},
    cwd: "/ws",
    maxOutputBytes: 1024,
  });
  return { adapter, calls };
}

describe("docker restart", () => {
  it("runs exactly `docker start <id>` — no build, no rm, no up", async () => {
    const { adapter, calls } = adapterWith(0);
    const result = await adapter.restart(CONTAINER, undefined);
    expect(result).toEqual({ status: "done", action: "restart", containerId: CONTAINER.id });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["start", CONTAINER.id]);
    // A regression that "restarts" by recreating would show up here first.
    const joined = calls[0]!.args.join(" ");
    expect(joined).not.toContain("build");
    expect(joined).not.toContain("rm");
    expect(joined).not.toContain("up");
    expect(joined).not.toContain("--remove-existing-container");
  });

  it("needs no confirmation token (it is the inverse of stop, not a destructive action)", async () => {
    const { adapter } = adapterWith(0);
    await expect(adapter.restart(CONTAINER, undefined)).resolves.toMatchObject({ status: "done" });
  });

  it("reports a docker failure as a typed error carrying the daemon's reason", async () => {
    const { adapter } = adapterWith(1, "", "Error response from daemon: No such container");
    await expect(adapter.restart(CONTAINER, undefined)).rejects.toMatchObject({
      kind: "docker-cli-failure",
    });
    await expect(adapter.restart(CONTAINER, undefined)).rejects.toThrow(/No such container/);
  });

  it("never claims a container name it did not verify", async () => {
    // The outcome type carries only what the docker call proved (status/action/id); the rendered name
    // the picker shows comes from the registry, not from this result.
    const { adapter } = adapterWith(0);
    const result = await adapter.restart(CONTAINER, undefined);
    expect(Object.keys(result).sort()).toEqual(["action", "containerId", "status"]);
  });
});
