# Troubleshooting

> **Docs:** [Index](README.md) · [Installation](installation.md) · [Configuration](configuration.md) · [Security](security.md) · [Compatibility](compatibility.md) · [Troubleshooting](troubleshooting.md)

Every failure is reported as a **typed** error, not a generic crash. Command
output and tool output both use the shape:

```text
[<kind>] <message>
<remedy, when the error carries one>
```

`kind` is one of fifteen values from `src/errors.ts`:
`executable-missing`, `spawn-permission-denied`, `daemon-unavailable`,
`authorization-denied`, `devcontainer-cli-failure`, `docker-cli-failure`, `no-candidate`,
`ambiguous-candidate`, `target-stopped`, `target-refreshing`, `policy-denied`, `timeout`,
`cancelled`, `parse-failure`, `unexpected`.

## Error kinds

| Kind | What it means | What to do |
|---|---|---|
| `no-candidate` | No registry entry matched the requested workspace, or the workspace itself is not a valid target. | `/devcontainer list`, then `/devcontainer use <path>`. |
| `ambiguous-candidate` | Two or more **running** containers map to the same workspace. Docker result order is never used to guess. | `/devcontainer use <container-id>` with one of the ids in the message. |
| `target-stopped` | A target is selected but its container is not running. | `/devcontainer up` (re-resolves the selection for you). A container that appears **later** is adopted automatically — see below. |
| `target-refreshing` | A selection is mid-refresh (a registry re-check has not finished yet). | Retry the operation; the state resolves on its own. |
| `lifecycle-in-flight` | An `up`/`build`/`rebuild` is already running for that workspace. | Wait for it (progress is in the operation log), then retry. |
| `policy-denied` | A policy gate refused the operation. The message names the reason (`workspace-not-allowed`, `destructive-operation-disabled`, `host-execution-disabled`, `environment-variable-denied`, or a container-only path on a host command). | Fix the specific grant named in the message, or use the surface the policy expects. |
| `daemon-unavailable` | The Docker executable is missing or the daemon is unreachable. | Start Docker / Docker Desktop; confirm `docker ps` works in a host shell. |
| `authorization-denied` | The OS refused the Docker or Dev Containers CLI spawn (permissions). | Check the account's permission to run `docker` (for example `docker` group membership on Linux). |
| `executable-missing` | A configured executable could not be resolved. | Check `dockerPath` / `devcontainerPath`, or install the CLI. |
| `devcontainer-cli-failure` | The CLI could not be run, or returned a structured failure for `up`/`build`/`exec`. | Re-run the operation; read the CLI output included in the error. |
| `docker-cli-failure` | The Docker CLI returned a nonzero exit for `stop`/`remove`; the exit code is carried on the error. | Check Docker daemon reachability and the container state. |
| `timeout` | The operation exceeded its timeout (`maxTimeoutSeconds` ceiling). | Raise `maxTimeoutSeconds`, or narrow the command. |
| `cancelled` | The operation was cancelled; the whole process group was killed. | Nothing to fix. |
| `parse-failure` | A CLI/Docker response could not be parsed. | Usually a CLI version mismatch — check the pinned `@devcontainers/cli@0.88.0` (`0.89.0` also verified). |
| `unexpected` | Anything else, including a **nonzero container-side exit code**. | For a nonzero exit, read the command output printed with the error; the exit code is intentional, not a bug. |

Every spawn failure names the OS error code, so the three ways a command can fail to start are
distinguishable from the error text alone: `executable-missing` (`ENOENT`) means the binary is
not resolvable, `authorization-denied` (`EACCES`/`EPERM`) means it cannot be executed, and
`unexpected` with an errno in the message means the process could not start for another reason —
see [the host cannot start any executable](#the-host-cannot-start-any-executable-enotconn) for
the one that looks least like a spawn problem.

## Common situations

### `DevContainer runtime not initialized; run /reload or restart pi.`

The extension's runtime is composed on `session_start`, so a command or tool
invoked before that (or during a reload) fails closed rather than falling back to
the host. Run `/reload`, or restart Pi.

### The extension is dormant in my project (it did not take over `bash`)

That is the default, and it is deliberate. The extension is loaded for every
workspace, so it decides **per session** whether to engage at all:

| # | Evidence | Result |
|---|---|---|
| 1 | `activation: "never"` | dormant |
| 2 | `activation: "always"` | engaged |
| 3 | the session cwd owns a DevContainer configuration (`.devcontainer/devcontainer.json`, a named `.devcontainer/<name>/devcontainer.json`, `.devcontainer.json`, or a root `devcontainer.json`) | engaged |
| 4 | a **running** container is labelled `devcontainer.local_folder` for the cwd | engaged |
| 5 | you ran `/devcontainer use`/`up`, or a selection for this workspace was restored | engaged |
| 6 | none of the above | **dormant** |

Dormant means nothing was registered: `bash`, `!`/`!!`, and the host file tools
behave exactly as in a Pi without this extension. `/devcontainer list`, `status`,
`use`, and `up` still work — they are how you engage it:

```text
/devcontainer use <workspace>     # engage this session against that target
/devcontainer off                 # hand the session back to the host
```

Step 4 costs one bounded `docker ps` (2.5 s cap) and only runs when every cheaper
signal missed; any failure there counts as "no evidence". To force a decision, set
[`activation`](configuration.md#activation) in the project or global configuration.

### `[policy-denied] Requested workspace … is not the selected target workspace`

You are standing in one DevContainer project while a different target is selected.
Routing from *outside* any project is allowed — that is how you drive a selected target
from a plain repository — but a request from another project's workspace is refused on
purpose, because it would act on a different repository than the one you are in. Run
`/devcontainer use` for the project you are standing in, or issue the command from a
directory that is not another project.

### `/devcontainer up` looks like it does nothing

It is running. Slash commands render their result only when the handler returns, so a long build shows a blank
screen. Three things make that bearable now:

- a **progress notice every ~20 s** with elapsed time, the operation-log size, and how long the log has been idle
  (`no new output for 4m — it may be stalled`);
- the **operation log** named by `/devcontainer status` (`lifecycle log: …`), which holds the CLI's own output;
- a **single-flight refusal**: a second `up`/`build`/`rebuild` for the same workspace is rejected with
  `lifecycle-in-flight` instead of starting a duplicate build. Two concurrent builds of one image double the work
  and can leave both clients waiting on the same step — observed on a real project, where removing the duplicate
  immediately unstuck the survivor.

If the notice says the log has been idle for minutes and the step is a package fetch (apt/curl/pip), suspect a dead
keep-alive connection: cancel, then give that tool a timeout (`Acquire::http::Timeout` for apt) so it retries
instead of waiting forever.

### I started the container outside Pi and `bash` still says `target-stopped`

Fixed behaviour (see `openspec/changes/stale-target-self-heal/design.md`). A session resolves its target once, at
the moment it first needs one. If nothing is running then, the selection is parked as `selected-stopped`, and the
container may be started afterwards by VS Code, a host shell, or another Pi session.

The live path now **re-derives** that parked selection from the registry, so the next container-routed call
adopts the running container carrying this workspace's `devcontainer.local_folder` label — no `/reload`, no
`/devcontainer up`, no `/devcontainer use`.

Two things this deliberately does **not** do:

- **It never resurrects a target you stopped.** `/devcontainer stop` leaves an `exited` container, and only a
  **running** candidate is ever adopted, so the refusal stays until you start it again — `/devcontainer restart`
  is that action (see below). `/devcontainer off` is respected the same way (the session is `opted-out`, so
  nothing is auto-selected).
- **It never lets Docker's listing order decide.** Two running containers for one workspace stays
  `ambiguous-candidate`; that choice needs you (`/devcontainer use <container-id>`).

If you are on an older revision, the cheap recovery is `/devcontainer off` followed by any container-routed
call (`off` is the only state that re-enables auto-selection). `/devcontainer list` does **not** repair this
status, and `/devcontainer up` works but rebuilds nothing and is not needed.

### The container stopped — what restarts it WITHOUT rebuilding?

Three verbs look similar and are not:

| Verb | What it runs | Image | Container |
|---|---|---|---|
| `/devcontainer restart` | `docker start <id>` | untouched | the SAME container, restarted |
| `/devcontainer up` | Dev Containers CLI `up` | builds only if no container exists | REUSES the existing one; creates (and may build) when none exists |
| `/devcontainer rebuild` | CLI `up --remove-existing-container` | rebuilt (plus `--build-no-cache` with `--no-cache`) | DELETED and recreated |

So after a reboot, a `docker stop`, or a Docker daemon restart, the cheap and non-destructive answer is
`/devcontainer restart`: it is `docker start` on the container the registry already resolved, it never builds,
it never touches the image, and it needs no `destructive` grant or confirmation (it is the inverse of `stop`).
On success the selection is re-resolved, so the next command works — a session parked in `selected-stopped`
does not need `list`, `use`, or a `/reload`.

If the container no longer EXISTS, nothing can be started: `restart` answers
`[selected-missing] Nothing to restart for this session. … run /devcontainer up`, and `up` (which can build and
create) or `rebuild` (which replaces it deliberately) are the correct next steps.

### `workspace-not-allowed` (and a project that is outside Pi's directory)

The policy allows a container to be operated on only when its workspace is:

- the **session cwd** (the directory Pi was started in — always included), or
- a directory **beneath** it, or
- one listed in **`allowedWorkspaceRoots`** in the **global** config
  (`${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions/pi-devcontainer-manager.json`).
  A project config can only NARROW that list, never widen it.

So the common trap is a devcontainer one level **up**: Pi started in `repo/packages/app` while the container is
labelled for `repo`, which is a *parent* and therefore refused. The refusal now names the requested workspace, the
session cwd and the effective roots, so this is diagnosable without guessing.

Fix it by starting Pi in the project root that contains `.devcontainer` (or its parent), or by granting the root in
the global file, then `/reload`.

The registry applies the same rule: a labelled container outside the allowed roots is **not** listed as a target
(it used to be listed, selectable, and then refused on every operation). A warning names the container and the
roots when one is dropped.

### `bash` refuses to run anything

That is the fail-closed contract. `bash` is routed into the selected
DevContainer, so it needs a **running** selected target:

- nothing selected → the route fails closed (`no-candidate`);
- selected but stopped → `target-stopped` → run `/devcontainer up`, unless the container merely appeared after
  the session started (the next section).

Before a target is selected, the workspace Pi started in is auto-selected as a
default **only** if it has its own DevContainer configuration; an explicit
`/devcontainer use` always wins.

### A file that exists in the container is not readable by `read`/`grep`/`ls`

Expected. Pi's file tools always act on the **host** filesystem. The workspace
bind mount covers the host workspace, so those files are visible — but paths that
exist only inside the container (extra mounts, named volumes, container-local
clones) are not. Reach them by executing a container-side command
(`devcontainer_exec` with `cat`/`find`), which keeps the access on the audited
execution pathway.

### `bash` says `PI_*` variables are not available

Intentional. The replacement `bash` tool registers with
`exposeSessionEnvironment: false`, so Pi session metadata never reaches a
container. The same reason applies to environment variables: only names in
`environmentAllowlist` are forwarded, and names starting with `PI_` or matching
secret patterns are always denied.

### Docker says the label does not match / a project is missing from the registry

Discovery is scoped and bounded: only the session cwd and
`allowedWorkspaceRoots` are scanned, to `discovery.maxDepth` (default 3), and
`discovery.excludedDirectories` (default `node_modules`, `.git`, `.pi`, `dist`,
`build`) plus hidden directories are never traversed (`.devcontainer` is).
A directory whose real path escapes the allowed root is skipped as a symlink
escape. Check the registry for diagnostics — `/devcontainer list` prints them
alongside the entries.

### Docker-only containers appear as registry entries with no config path

That is a **diagnostic** entry. A container carrying a
`devcontainer.local_folder` label but no discoverable configuration is retained
so you can see the orphan rather than having it silently dropped.

### `/devcontainer stop` or `/devcontainer remove` refuses to run

Both need **two** things: the policy grant in the *effective* config
(`destructive.allowStop` / `destructive.allowRemove`, which must be `true` in
both the global and project file) **and** an interactive confirmation naming the
exact container. In a noninteractive (print/JSON) session you get
`[confirmation-required]` and nothing happens; there is no bypass.

### `/devcontainer setup` says `confirmation-required` or `setup-failed`

`setup` installs a global npm package, so it needs an interactive confirmation —
it cannot run in print/JSON mode. `[setup-failed]` means the `npm install -g
@devcontainers/cli` exit was nonzero (the reason is included), or the CLI did not
become resolvable on PATH afterwards. See
[Security → `/devcontainer setup`](security.md#devcontainer-setup).

### A command says the container "is not the bound target"

`logs`, `stop` and `remove` act only on the container the session currently has selected — a stopped
selection is fine (that is what these are for), but a *different* container is not. If the refusal
names a container other than the one you expected, the session's selection changed (or nothing is
selected at all, in which case the error says which state it is in); run `/devcontainer status` to see
the target, then `/devcontainer use` to select the one you meant. This check exists so a stale id cannot make the service operate on a container the session
never authorized.

### `devcontainer_host_exec` is denied

Host execution is **granted by default**, so a denial means a configuration is
withholding it. Check, in order:

1. `<session-cwd>/.pi/pi-devcontainer-manager.json` — does it set
   `hostExecution.allow: false`? (It is only read at all when the project is
   trusted by Pi.) A project `false` withholds the default grant.
2. `${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions/pi-devcontainer-manager.json` —
   the same key, global. A global `false` cannot be widened by a project `true`.
3. Did you change either file in this session? The effective configuration is
   composed at `session_start`, so a change needs `/reload` (or a restart).

Delete the `hostExecution` block (or set `allow: true`) in **every** file that has
the `false` — a global deny is not widened by a project, and both layers are read —
then `/reload`.

One more case: a file that exists but cannot be parsed, or whose `hostExecution` is
not an object with a boolean `allow`, is reported as a diagnostic and **withholds**
host execution rather than falling back to the granted default. Fix the file rather
than looking for a `false` that is not there. A denial here is not a signal to retry the command in
the container: check which surface the command actually needs.

### Nothing is written to the audit directory

Check, in order: `audit.enabled` (when the effective value is `false`, records
are accepted but never persisted), `audit.directory` (global-only — a project
file cannot relocate it), and whether you are looking at the platform default
path (see [Configuration → `audit`](configuration.md#audit)). Retention
(`audit.retentionDays`) is only applied by the writer's `prune` method; the
shipped extension does not schedule pruning, so rotate the dated `.jsonl` files
yourself if you need bounded disk usage.

### `build` or `up` fails with `Failed to download package for ghcr.io/…`

The Dev Containers CLI fetches a Feature over OCI **before** any Docker work, with its own HTTP
client, and a Feature's proxy build args (`build.args`) do not cover that fetch — they only reach the
Docker build that comes later. The CLI resolves its proxy from `process.env` (`proxy-agent` →
`proxy-from-env`), so the extension passes the operator's proxy variables through to it: `HTTP_PROXY`,
`HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` and the lower-case spellings. If `env | grep -i proxy` shows
them in the shell that started `pi`, the download has them too.

If `pi` was started without them, the CLI connects directly. The manifest and token requests can
still succeed (they are small) while the blob download fails — `Error getting blob:
AggregateError` in the output at `--log-level trace`, then `Failed to download package for
ghcr.io/…`. Start `pi` from the shell that has the proxy set (or export it in whatever launches the
session) and `/reload`.

The proxy is never read from the extension's own configuration: the value is site-specific and
already belongs to the session environment.

### I changed `devcontainer.json` or the Dockerfile and nothing changed

`up` REUSES an existing container: the CLI finds it by its id labels and starts it, without ever
comparing it against the configuration. A changed `devcontainer.json` (features, `runArgs`,
`containerEnv`, mounts) or a changed Dockerfile therefore takes effect only when the container is
REPLACED:

```
/devcontainer rebuild             # delete the container, recreate it from the current configuration
/devcontainer rebuild --no-cache  # …and rebuild the image without layer cache
```

`rebuild` is a removal followed by a create, so it needs the same grant as `/devcontainer stop` /
`remove` — `"destructive": { "allowRemove": true }` in the effective configuration, in **both**
layers if both set it — plus the interactive confirmation naming the container it is about to
delete; `/reload` after adding the grant. Two things that do NOT need it:

- the extension's host↔container mapping (the system-prompt block and the container-path guard) is
  re-read from `devcontainer.json` on every command, so edits there apply immediately;
- `/devcontainer build` alone only produces the image — it never replaces the container that is
  running.

`up` says when it reused a container (`reused: <id> already existed — configuration changes are NOT
applied to an existing container`), so a silent no-op is no longer silent.

`/devcontainer restart` is NOT an exception to this and is not a shortcut for it: it runs
`docker start <existing id>` and never reads `devcontainer.json`, so a changed mount, port, feature or
`remoteUser` cannot apply through it — those are written into the container spec when the container is
CREATED, and Docker has no operation that adds a mount to a running container. Verified on a fixture:
adding `"mounts": ["source=/tmp/x,target=/mnt/probe,type=bind"]` then running `restart` → same
container id, unchanged mount list; `up` → same (reused); `rebuild` → new container id with the extra
mount, readable from inside with `cat /mnt/probe/probe.txt`.

That also means `rebuild` is usually cheaper than it sounds: it recreates the CONTAINER and reuses the
existing image layers, so the cost is the lifecycle scripts (`postCreateCommand` and friends), not a
toolchain reinstall. `--no-cache` is what rebuilds the image.

### `/devcontainer` prints `[devcontainer-manager] …` warnings

Those are discovery diagnostics: the host scan could not finish. Typical lines are `cannot read
directory <dir>`, `max depth N reached; not traversing <dir>`, `not traversing <dir>: resolves
outside allowed workspace root`, and `docker ps output truncated at N bytes; DevContainer containers
beyond that point are missing from the registry`. Each distinct line is reported **once per
session** (the sink dedupes, because the registry is re-read on every command), and they are shown
to you only — they never enter the model's context and are never written to the audit file. An
empty workspace scan and a scan that stopped half way used to look identical; now they do not.
Fix the reported cause (permissions on a workspace root, a `discovery.maxDepth` that is too
shallow) or ignore the line if the workspace it names is irrelevant.

Discovery lists the DevContainer-labelled containers only — the label IS the container's workspace
identity — so the unrelated containers on a dev host are not reported. A `truncated` line is the
one to act on: containers past the cut are absent from the registry, DevContainer ones included.
The listing uses at least 1 MiB (`DISCOVERY_MAX_OUTPUT_BYTES`) regardless of `maxOutputBytes`, so
reaching that cap means a very large fleet; raise `maxOutputBytes` and `/reload` if you have one.

### The host cannot start any executable (`ENOTCONN`)

Symptom: a container is up and running, yet `devcontainer_exec` and the routed `bash` fail, and
the error text carries `ENOTCONN` — for example
`Failed to spawn: devcontainer (ENOTCONN) — the host cannot traverse part of PATH`. Other
extensions report `spawn ENOTCONN` at the same time, and a host shell can still run commands.

Cause: a **filesystem mount inside `PATH` is half-dead**. The usual offender on Linux desktops is
an AppImage launcher (for example Orca) whose runtime mount under `/tmp/.mount_*` was left behind
after an unclean exit or a restart: the daemon is gone but the mount stays, so `ls` on it reports
`Transport endpoint is not connected`. glibc's `execvp` **aborts the whole `PATH` search** when it
reaches such a directory, which is why bare-name spawns fail while absolute paths still work and
why a shell — which skips the bad entry — makes the binary look resolvable.

Fix (no root needed; it also repairs processes that are already running, because the leftover
mount point becomes an ordinary empty directory):

```bash
for d in /tmp/.mount_*; do [ -d "$d" ] && ! ls "$d" >/dev/null 2>&1 && fusermount3 -u "$d"; done
```

Verify with `env node --version` and `devcontainer --version` in the same terminal Pi was started
from — the first one reproduces the failure and the second proves the CLI itself was never the
problem. Then retry: Pi does not need a restart, because the fix is in the filesystem, not in the
environment it inherited.

### My global configuration seems to be ignored

Check the path first: the global config follows Pi's config directory —
`${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions/pi-devcontainer-manager.json`. If
`PI_CODING_AGENT_DIR` is set (for example to `/data/work/pi`), a file under
`~/.pi/agent/extensions/` is **not** read.

The failure is quiet: a value in the wrong file does not error, it simply never
applies. Which direction that hurts depends on the value — a **withholding** value
(`destructive.*`, `hostExecution.allow: false`, a narrower allowlist) in a file the
runtime does not read leaves the restrictive behaviour in place, while a **grant**
in that file does nothing at all. `hostExecution.allow` is the one grant that ships
enabled, so `host-exec` failing with `policy-denied` means a file the runtime DOES
read sets `false` (see
[`devcontainer_host_exec` is denied](#devcontainer_host_exec-is-denied)), not that a
grant was misplaced. If an edit to the global file appears to do nothing, run
`echo "$PI_CODING_AGENT_DIR"`, place the file accordingly, then `/reload`.

Two other causes of the same symptom: the project file is ignored unless Pi reports
the project trusted, and a `routeMode` other than `container-required` is rejected
at load (which surfaces as an error, not a silent no-op).

### The extension does not load at all

`npm install -g <package>` does **not** register a Pi extension. Use
`pi install npm:pi-devcontainer-manager` (or a tarball/git path) and then
`/reload`. See [Installation](installation.md).

## DeepSeek Harness (dsh)

### `permission (@deepseek-ai/dsh-permission-presets): … does not confine (no sandboxMode)`

dsh's permission **presets** bundle a host sandbox mode and refuse an executor that cannot
confine. Under this bundle `ctx.shell` runs commands inside the DevContainer, so a host sandbox
mode cannot be honoured — the refusal is correct. The shipped bundle already disables that row.

Seeing it means the `permission` disable is not reaching the profile: check with
`dsh --profile <name> --dump-config | grep -A2 'id: permission'` that `disabled: true` is present,
and that the package is installed in that profile (`dsh plugin --profile <name> add …`) rather
than merely linked elsewhere. A profile that re-enables the row will hit the error again by
design.

See [dsh support](dsh.md) for what the bundle replaces and what disabling the presets costs.

### My edit to `$DSH_HOME/profiles/<name>/cordis.patch.yml` has no effect

On dsh 0.2.1-rc.2 the user patch layers are not always composed: the row can be silently
dropped from the tree, with no diagnostic, while the identical file works as an overlay.

```bash
dsh --profile <name> --patch /path/to/overrides.yml --dump-config | grep -A3 "<your row id>"
```

If it appears only with `--patch`, that is the whole story — pass the file explicitly (or rely on
the plugin defaults). Bundle layers (`dsh.bundle.patch`) are unaffected, which is why this
package's own disables/inserts always apply. See [dsh support](dsh.md).

### dsh: `No DevContainer target is selected`

The provider adopts the workspace's own container automatically, so this refusal means one of:

| Cause | Check | Remedy |
|---|---|---|
| no container for this workspace exists (or it is stopped) | `devcontainer status`, or `devcontainer list` | `devcontainer up` |
| the shell runs for a DIFFERENT workspace than the running container | the container's `devcontainer.local_folder` label vs the workdir | run from the project, or `devcontainer use <workspace\|container-id>` |
| more than one container matches | the refusal names `selected-ambiguous` instead | `devcontainer use <container-id>` |
| the session ran `devcontainer off` | adoption stays suspended until an explicit `use`/`up` | `devcontainer use <workspace>` |

Adoption never starts a container: a project that is not running stays refused, which is why the
remedy is an explicit verb.

### dsh: `The host executor (@deepseek-ai/dsh-bash-sandbox) could not be mounted`

Commands in a workspace **without** a devcontainer config are delegated to the harness's own host
executor. If that module cannot be resolved from the process that launched dsh, the message lists
every base that was tried. Managed workspaces keep working; only unmanaged ones are affected.

```yaml
- id: devcontainer-shell
  name: 'pi-devcontainer-manager/dsh'
  config:
    hostExecutorModule: '/abs/path/to/@deepseek-ai/dsh-bash-sandbox/lib/index.js'
```

The default looks for the bin's realpath (so an npm/pnpm shim works), then the argv path, the node
executable and the cwd. A container-only deployment can also set `hostFallback: refuse`.

### `dsh` says `patch: name mismatch for "bash-sandbox" … skipping`

A patch row in an older copy of this bundle tried to *rename* the base provider row. dsh only
accepts a patch whose `name` matches the targeted row; the bundle now disables `bash-sandbox` and
inserts its own row instead. Re-install the package (or refresh the linked checkout) so the
current `cordis.patch.yml` is used.

### Every command is refused with `[policy-denied] … workspace-not-allowed`

`allowedWorkspaceRoots` ships empty and fails closed, and a project layer cannot widen it. Grant
the roots in the **global** layer this bundle reads (`globalConfigPath`, by default the same file
the Pi extension uses) or in the plugin's `config` row.

## Still stuck?

Open an issue with the failing surface, the typed error line, and the relevant
section of your effective configuration (redact the audit directory and any
paths you consider private):
<https://github.com/ahaeureka/pi-devcontainer-manager/issues>.
