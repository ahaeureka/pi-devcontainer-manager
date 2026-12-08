# Changelog

All notable changes to `pi-devcontainer-manager` are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/) and this project adheres
to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **`/devcontainer restart`** — `docker start` on the selected container. The container stopping (reboot,
  `docker stop`, a Docker daemon restart) previously had only two answers, and neither is "bring it back
  unchanged": `up` goes through the Dev Containers CLI, which builds and creates when it finds no container,
  and `rebuild` deletes the container first. `restart` runs one docker command against the container the
  registry already resolved, so it cannot touch an image by construction. It is the inverse of `stop`, so it
  needs no `destructive` grant and no confirmation; on success the selection is re-resolved, so a session
  parked in `selected-stopped` works on the very next command without `list`, `use` or `/reload`. When the
  container no longer EXISTS it refuses with a remedy pointing at `up` (audited as `operation: "restart"`,
  transcript under the usual lifecycle-log directory).
- **Documented which verb reads the configuration.** `restart` runs `docker start` and never reads
  `devcontainer.json`; `up` reads it only when no container exists; only `rebuild` applies a changed
  mount, port, feature or `remoteUser`. Verified on a fixture by adding a bind mount and running all
  three: `restart` and `up` left the mount list unchanged (same container id), `rebuild` produced a new
  container with the extra mount, readable from inside. Docker has no operation that adds a mount to an
  existing container, so this is a mechanism boundary rather than a design choice. Recorded in
  `docs/usage.zh-CN.md` (a comparison table plus the measurement) and in
  `docs/troubleshooting.md` under "I changed devcontainer.json or the Dockerfile and nothing changed";
  the `restart` help notes now say it too.
- **`/devcontainer help`** — the verb catalogue, rendered from a single `VERB_HELP` table in
  `src/commands.ts` that the interactive picker, the no-UI notice and the dsh command's usage text also use.
  The four hand-maintained lists had already drifted (the picker described `up` without the reuse caveat and
  `rebuild` without saying it is a removal). A test asserts catalogue ⇄ handler parity, that the gated verbs
  are exactly the destructive ones, and that `up`/`rebuild` state the caveats that cost operators real time.
- **[docs/usage.zh-CN.md](docs/usage.zh-CN.md) — a practical usage guide (Chinese).** The reference pages
  answer "what does this key do"; nothing answered "I want to get work done, what do I type". Covers the
  one-screen mental model, a five-minute start for Pi and for dsh (web/acp), how automatic target
  adoption behaves, the run/select/rebuild/logs/host-escape task manual, the minimum viable
  configuration with the merge rules that actually bite, five real workflows (first run, changed
  Dockerfile, several projects, dsh, network-restricted builds), an error lookup table, the
  security posture in operator terms, and uninstall/rollback.
- **`/devcontainer rebuild [<path>] [--config <name|path>] [--no-cache]`** — deletes this workspace's
  container and recreates it from the configuration as it is NOW (`devcontainer up
  --remove-existing-container`, plus `--build-no-cache` for the image). `up` reuses a container the CLI
  finds and never compares it against the configuration, so a changed `devcontainer.json` or Dockerfile
  had no way to reach a workspace that had already run; `build` produces an image but replaces
  nothing. Because it is a removal, `rebuild` is gated exactly like `remove` — `destructive.allowRemove`
  in the effective configuration — and asks for an interactive confirmation naming the container it is
  about to delete. The confirmation is required even when no container could be resolved, so the gate
  never depends on a discovery result. Audited as `operation: "rebuild"`, with the container it creates
  as the record's `targetId`.
- **Lifecycle diagnostic transcripts** — `up`, `build`, `rebuild`, `setup`, `stop`, and `remove` persist raw stdout/stderr under the current project's `.pi/devcontainer-manager/lifecycle-logs/` (directory `0700`, files `0600`, 10 MiB each, 14-day retention, gitignored). This is intentionally separate from the redacted audit JSONL; transcripts can contain secrets and are never sent to model context. `/devcontainer status` reports only the latest transcript path, and the current session's outcome when available.
- **A failed lifecycle operation now hands the agent the log path and asks for analysis.** A failed `up`/`build`/`rebuild`/`setup`/`stop`/`remove` reports a fixed failure class (`post-start-failed`, `post-create-failed`, `setup-install-failed`, `policy-denied`, `docker-daemon-unavailable`, …), bounded metadata, and the **absolute path** to its transcript; when the class does not explain the root cause the packet says `incomplete` and instructs the agent to read the transcript and report the cause. The packet still carries no captured process output — the agent reads the file itself, so the read is visible in the session instead of happening inside the extension. A failed `/devcontainer <verb>` also reaches the agent through the next turn's context block, because slash-command output goes to the operator UI and the model would otherwise never see the failure.

### Changed

- **Behaviour change — host children inherit the Pi environment.** `composeHostEnvironment` no longer composes a minimal environment (`PATH`, `HOME`, `XDG_STATE_HOME`, proxy variables); every HOST-side child — `docker`, the Dev Containers CLI, lifecycle commands, the host escape hatch, `npm` in `/devcontainer setup` — now inherits Pi's environment. Host tooling therefore behaves exactly as it does in a terminal: a `devcontainer.json` using `${localEnv:USER}` gets a real `USERNAME` build arg, an `initializeCommand` running `id -u "$USER"` writes a usable `.env`, and `build.options: ["--ssh", "default"]` finds `SSH_AUTH_SOCK` instead of failing with `ERROR: invalid empty ssh agent socket`. **This is an accepted exposure:** an arbitrary host command can now read whatever Pi's process can read, including provider credentials and `*_TOKEN` values. It is bounded by `hostExecution.allow`, the audit trail (fingerprint by default), and in-session host-run visibility — not by an environment filter. The CONTAINER side is unchanged: `environmentAllowlist` and the credential-name refusal still apply there, so the host side is now deliberately the more permissive one. See `docs/security.md`.
- **`/devcontainer up` says when it REUSED a container.** The CLI reuses a container it finds (it never
  compares one against the configuration), so an `up` on a workspace that already had a container was
  indistinguishable from one that applied something. When the returned container id was already in the
  registry, the result now carries `reused: <id> already existed — configuration changes are NOT applied
  to an existing container; run /devcontainer rebuild to recreate it`. The start itself is unchanged.
- **Behaviour change — the container surfaces refuse a host path.** `devcontainer_exec` now fails
  closed (`policy-denied`, naming the container path to use) when an argv element IS the host workspace
  path or lies beneath it, and the workspace's configuration mounts it somewhere else. Before this, such
  a command ran in the container against whatever that path means there — a different file, or nothing
  at all. Routed-shell text (`bash`, `!`/`!!`) is deliberately NOT inspected: the detection is reliable
  on literal argv and would be a guess over shell text. No mapping, or a mapping that keeps the host
  path, means no refusal.
- **`/devcontainer use` offers a container picker when a workspace has several running containers**,
  instead of only refusing with the candidate ids. Docker result order still never decides the target —
  you pick, and cancelling keeps the refusal. The explicit `/devcontainer use <container-id>` path is
  unchanged.
- The in-session host-run summary renders a PROGRAM NAME only when the token is a single program word
  (`[A-Za-z0-9._+-]`, leading alphanumeric) and renders `(no command)` for anything else — no path segment, host,
  query, fragment or userinfo is rendered. Eleven adversarial passes each found a credential reaching the summary
  through a richer rule, so the rendering no longer parses structure at all; the count still shows how many host
  commands ran, and the audit trail remains authoritative.
- Host runs are now visible in-session: `/devcontainer status` reports how many host command attempts the
  session has made and WHICH PROGRAMS they named (e.g. `docker`, `systemctl`), and the first attempt of a
  session is announced on the operator channel with, in the same notice, whether a record was written at
  all. The visibility deliberately stores **no command text** — a count and a program name give an operator
  the drift signal without creating a place a credential could be rendered, and the audit trail remains the
  authoritative record with its own capture policy (`audit.commandCapture`).
- **Behaviour change — `/devcontainer host-exec` takes structured argv.** The command used to accept
  shell-like free text and split it with a narrow quote-aware regex, which silently reinterpreted
  escaped quotes, concatenated segments and empty arguments on the one surface that then executes the
  result on the host. It now takes one flag per argument, verbatim:

  ```
  /devcontainer host-exec --argv hostname
  /devcontainer host-exec --argv printf --argv %s --argv hello world
  /devcontainer host-exec --argv= --argv x        # the first argument is empty
  ```

  There is no quote or shell processing: **quotes are ordinary characters**, so `--argv 'x'` passes the
  three characters `'x'` and not `x`. A value ends at the next `--argv` word, and the whitespace before
  it is the separator (`--argv=a b` is the single argument `a b`; use `--argv=` when a value must be
  empty or must keep leading spaces). An argument that must contain ` --argv ` or must end in a space
  is only expressible through the `devcontainer_host_exec` tool, whose `argv` array is exact. The old
  free-text form fails closed with the usage line, and a `--argv` without a value is refused. The
  host runner still receives literal argv with no shell, the container-path guard still evaluates the
  same arguments, and the audit record still fingerprints exactly what ran. `devcontainer_host_exec`
  (the tool) already took a structured `argv` array and is unchanged.
- A container identity is now bound, not accepted: `logs`, `stop` and `remove` verify the container
  they were asked to act on against the session's selected target and refuse anything else with a
  typed `policy-denied` **before** Docker runs, recording the refusal without ever writing the
  caller-supplied id as the audit target. The operator-facing commands are unaffected (they already
  pass the selected target), and a **stopped** target stays actionable — reading an exited
  container's logs, stopping it and removing it are what those operations are for. `exec` enforced
  this all along; the four operations now share one invariant.
- Workspace containment has one implementation. A sibling whose name merely starts with the
  workspace's name (`/repo/app` vs `/repo/application`) is no longer treated as inside it, and a
  symlinked spelling of the workspace is recognized as the same workspace instead of being refused by
  one check and accepted by another — which is what three separate implementations used to do.
- **Behaviour change — host execution is now granted by default.** `hostExecution.allow` shipped as
  `false`, so `devcontainer_host_exec` and `/devcontainer host-exec` answered "Host execution is
  disabled by policy" in every project on a machine without a global configuration file. The host
  escape hatch now works out of the box, and a configuration **withholds** it: `false` in either the
  project file or the global file denies it, and a global `false` cannot be widened by a project
  `true`. **If you were relying on deny-by-default, set `false` in your global file** (or in a
  project file, which must be trusted) and `/reload`. Everything recorded about a host run is
  unchanged — same audit operation and initiator, same literal-argv transport, same
  `hostExecution.allow: false` denial text for the withholding case, and `/devcontainer setup` is
  still ungated by this policy.
- The session selection is one persisted contract now. `/devcontainer off` appends an **opt-out**
  that survives `/reload` — it suppresses the workspace-derived activation and in-session
  auto-selection until you select a target again (an explicit `activation: "always"` still takes
  over, and a project file can still withhold it) — and the selected configuration travels with the
  selection: it drives the prompt context,
  the exec-path presentation and the host container-path guard instead of those falling back to the
  workspace's primary configuration. Sessions written before this change restore unchanged.
- `/devcontainer use` engages the container surfaces only when it actually established a target: a
  `use` that matched nothing, hit an ambiguous workspace, or was cancelled leaves `bash`, `!`/`!!`
  and the file tools exactly as they were.
- `timeoutSeconds` on `devcontainer_exec` and `devcontainer_host_exec` must now be
  **positive**: `0` and negative values are rejected by the tool schema instead of
  becoming an immediate abort (`timeout: Command timed out after 0s`). Omitted still
  means "no tool timeout", and fractional values still work.
- The host registry no longer returns the `configOnly` / `orphanDockerCandidates`
  collections (nothing read them — the same information lives in `entries`), and the
  diagnostics discovery already produced — an unreadable directory, a symlink escaping
  the allowed root, `maxDepth` pruning, a Docker candidate without its
  `devcontainer.local_folder` label, an unparsable `docker ps` record — are now surfaced
  as warnings after a `/devcontainer` command instead of being computed and discarded.
- Audit redaction replaces a **whole** authentication value instead of the prefix
  that happened to match a character class, so a value containing `,`, `;`, `:` or
  non-ASCII characters no longer leaves its tail in the audit file.
- Two error kinds are now distinct: `target-refreshing` (a selection is mid-refresh;
  retry the operation) and `docker-cli-failure` (a `stop`/`remove` failed in the
  Docker CLI, which previously reused `devcontainer-cli-failure`). Both are listed in
  `docs/troubleshooting.md`.
- Refusals, the spawn-error mapping, the runner invocation and the fallback output cap
  each have a single owner: refusal records are written by the same builder as every
  other audit record, the three runtime adapters share one spawn-error mapper and one
  bounded-invocation helper (removing six compile-time-only `unreachable … path`
  throws), the five fallback caps collapsed into `DEFAULT_MAX_OUTPUT_BYTES` plus a
  named `LOGS_MAX_OUTPUT_BYTES`, and the unused `resolveTool` wrapper in
  `extensions/index.ts` is gone. No operator-visible behaviour changes beyond the two
  kinds above and the redaction fix.

### Fixed
- **A workspace outside the allowed roots is no longer advertised as a target.** The registry offered a labelled container (`container-only` entry, selectable with `/devcontainer use`) whose workspace the policy would refuse with `workspace-not-allowed`, so the extension advertised a target it would never drive. The registry now applies the policy's own containment rule (session cwd plus `allowedWorkspaceRoots`) and reports a warning naming the container and the roots when one is dropped.
- **`workspace-not-allowed` says which workspace, what the roots are, and what to change.** The refusal used to be one sentence plus "review … policy"; it now lists the requested workspace, the session cwd (always allowed) and the effective roots, and names the global config file to edit — with the reminder that a project config can only narrow that list, and that `/reload` is required.
- **A long `up` is no longer a silent screen, and a duplicate one is refused.** `/devcontainer up|build|rebuild` render only when the handler returns, so a fifteen-minute build looked like a no-op; they now emit a progress notice every ~20 s with elapsed time, operation-log size and how long the log has been idle (flagging "may be stalled" after two minutes). A second `up`/`build`/`rebuild` for the same workspace is rejected with the new `lifecycle-in-flight` error instead of starting a duplicate build — two concurrent builds of one image double the work and can leave both clients waiting on the same step, which is exactly what happened on a real project.
- **The host escape hatch is a documented fallback, not a prohibition.** `devcontainer_host_exec`'s prompt guidelines said "use it ONLY for host administration" and "do NOT route project work here", which a compliant model treats as authoritative even when the operator explicitly asks for a host build or test — the rule outranks conversational permission, so no AGENTS.md edit or verbal authorization could override it. The guidelines now keep the container as the PREFERRED surface while permitting project builds/tests on the host when no container target can run them (a dormant session, or a toolchain the container lacks). Enforcement is unchanged: `hostExecution.allow`, the container-path guard, and the audit trail are the only gates, and they never classified commands.
- **A container started outside Pi is adopted by the live session.** A session that resolves its target while nothing is running parks the selection as `selected-stopped`; a container started after that — by VS Code, a host shell, or another Pi session — used to stay invisible until `/reload`, so every container surface kept refusing `target-stopped` even though Docker reported a running container carrying the workspace's own label. The live path now re-derives that parked selection from the registry (once per refused call, on the cached read), so the next call adopts the running container. Only a **running** candidate is ever adopted, so `/devcontainer stop` stays authoritative and `/devcontainer off` stays respected; an ambiguous workspace still fails closed instead of letting Docker's listing order decide. Documented in `docs/troubleshooting.md`.

- **The Dev Containers CLI can reach a registry through the operator's proxy again.** The host child
  environment was a fixed `PATH`/`HOME`/`XDG_STATE_HOME` literal, so `HTTP_PROXY`/`HTTPS_PROXY` (and
  the other spellings) never reached the CLI — whose Feature download is an HTTP request of its own,
  resolved from `process.env`. On a host whose egress needs the proxy, `devcontainer build` failed
  with `Failed to download package for ghcr.io/…` even though the manifest and token requests had
  already succeeded (the blob fetch is what needs the route), and no configuration could fix it: a
  Feature's proxy build args only apply to the Docker build that comes later. Every host child is now
  composed by one function (`composeHostEnvironment`), which now INHERITS the Pi environment —
  see "Host children inherit the Pi environment" under Changed.
- **Discovery lists only DevContainer-labelled containers, and says so when the listing is cut.** It
  asked Docker for every container on the host, so each unrelated one produced a `… has no
  devcontainer.local_folder label` warning on the first `/devcontainer` command of a session — the
  normal case reported as a discovery failure — dozens of lines on one developer host, burying the
  diagnostics that were real. A listing was also bounded like a command's output, which it is not:
  at roughly 1–3 KiB per labelled record the 50 KiB default covered only ~20 containers, the rest
  were silently dropped from the registry, and whichever record the cut landed inside was blamed on
  a parse error (`unparseable … record`) rather than the truncation that caused it. Discovery now
  filters with `--filter label=devcontainer.local_folder`, uses a 1 MiB floor for the listing, and
  reports a capped listing as truncation naming the containers that are missing from the registry.
- **An empty `devcontainer.local_folder` label is no longer treated as a workspace.**
  `canonicalWorkspaceKey("")` resolves to the process cwd, so a container labelled
  `devcontainer.local_folder=` registered as the extension's own working directory. Absent and empty
  are both "no workspace identity", which the registry reports instead of inventing one.
- A refused `/devcontainer setup` install (npm missing, the install timing out, an abort) is
  now audited and reported through the structured `[setup-failed] …` path. The install stage
  used to run without a `try`/`catch`, so it skipped its `setup` audit record entirely and
  reached the handler as an unnormalized error — while the version probe below it was already
  normalized. One attempt now always writes exactly one `setup` record.
- A structured execution no longer drops stderr when the command also wrote stdout.
  `devcontainer_exec` and `devcontainer_host_exec` show both streams, with the stderr
  section labelled `--- stderr ---`, instead of falling back to stdout alone.
- A refused execution is audited. No target selected, an ambiguous or stopped target, a
  store mid-refresh, or a failing auto-select now writes a record carrying the failure
  (policy authorized, target state refused) before the typed error is rethrown, matching
  how policy denials were already recorded.
- DevContainer configurations are parsed with a string-safe JSONC reader. A `//` inside an ordinary
  string value (a URL such as `https://registry.example.com//v2`, or `"bash // bootstrap"`) used to
  truncate the document, which made the derived host<->container mapping disappear and, with it, the
  host container-path guard that depends on it — a fail-open in a safety check. A configuration that
  cannot be parsed is now reported as a diagnostic instead of looking like one that declares no
  mapping.
- A restored container ID is validated against the fresh registry: a rebuilt container's stale ID no
  longer reselects it (the workspace's current candidate is resolved instead), while an ambiguous
  workspace still fails closed rather than letting Docker's result order decide.
- A successful `/devcontainer up` refreshes the registry before reconciling, so the target becomes
  usable immediately instead of lingering as `selected-missing` right after a successful start.
- Auto-selection commits atomically (`TargetStore.selectIfNone`): an explicit `/devcontainer use`
  that lands while discovery is still running can no longer be overwritten by it.
- The container-only mounts the execution context advertises are populated again: the runtime reads
  them from the same parsed configuration that produces the workspace mapping, instead of leaving
  the prompt field permanently empty.
- Every spawn failure now names the OS error code, and `ENOTCONN` gets its own explanation:
  `Failed to spawn: devcontainer` used to be the whole message for *any* failure other than
  `ENOENT`/`EACCES`, which made a half-dead filesystem mount inside `PATH` (the case behind one
  2026-09-15 misdiagnosis) look exactly like a missing binary. See
  [Troubleshooting](docs/troubleshooting.md#the-host-cannot-start-any-executable-enotconn).
- The three surfaces that still discarded stderr do not any more: `/devcontainer host-exec`
  (the command, not just the tool), `docker logs` (the container's stderr half was dropped
  entirely), and `stop`/`remove`, whose failure message now carries what Docker actually said
  instead of only the exit code.
- A positive timeout that rounds to zero (`0.0004`) no longer means "abort immediately": the
  millisecond budget is floored at 1 ms at both entry points, and a sub-second deadline is
  reported in milliseconds instead of as `timed out after 0s`.
- `/devcontainer setup` reports what actually happened: a signal-killed install names the signal
  instead of `exited null`, the `setup` record is written after the verification step so a failed
  probe can no longer leave a success-shaped record behind, a failing audit sink is surfaced in
  the result instead of escaping unnormalized, and the failure text handed back to the operator
  and the model is redacted the same way the audit copy is.
- Discovery diagnostics are delivered even when a verb handler throws (the drain moved into a
  `finally`), and `/devcontainer <verb>` prints its result again: Pi's command dispatcher ignores
  a handler's return value, so `list`, `status`, `logs` and the rest were producing no output at
  all.

## [1.0.0] - Unreleased

First release. Initial governed multi-DevContainer extension for Pi on Linux and
macOS.

### Added


- Named DevContainer configurations (`.devcontainer/<name>/devcontainer.json`) are
  discovered as candidates for their workspace and selectable with
  `/devcontainer use <workspace> --config <name|path>`; the selected configuration is
  carried through selection into `up`/`build`/`exec` as `--config <path>`.
- `activation` (`"workspace"` (default) | `"always"` | `"never"`): the extension now
  decides **per session** whether to take over the execution surfaces. In a workspace
  with no DevContainer evidence it stays dormant and registers nothing, so Pi's
  built-in `bash`, `!`/`!!`, and host file tools are untouched.
- `/devcontainer off`: clears the target and hands the session back to the host.
- Configuration diagnostics for two formerly silent outcomes: a project file ignored
  because Pi does not trust the project, and a project value clamped by a host
  ceiling (reported at session start and by `/devcontainer status`).
- Host-side Pi extension for governed multi-DevContainer discovery, selection,
  and execution.
- Bounded DevContainer configuration discovery (`devcontainer.json`,
  `.devcontainer/devcontainer.json`, `.devcontainer.json`) across allowed
  workspace roots, merged with Docker label candidates into a single workspace
  registry; config-only (never-started) projects are first-class entries, and
  several running containers for one workspace stay `ambiguous` instead of being
  resolved by Docker result order.
- Selection state machine with seven explicit states, immutable operation
  context binding, and versioned session-entry persistence
  (`devcontainer-manager:selection`, version 1). The persisted selection is
  re-resolved against the live registry on `session_start` and after a
  successful `up`.
- Shared execution service behind every command surface: `devcontainer_exec`
  tool, routed Pi `bash`, `!`/`!!`, `up`, `build`, `stop`, `remove`, and `logs`
  — one policy snapshot, environment filter, audit, output accounting,
  cancellation, and timeout path.
- Dev Containers CLI (`up`/`build`/`exec`) and Docker adapters (read-only
  discovery/inspection, bounded `logs`, confirmed `stop`/`remove`) with fixed
  argv, `shell: false`, and sanitized environments.
- Default-deny configuration and policy: monotonic merge, `PI_*`/secret
  environment exclusion, per-action confirmation tokens for destructive
  actions, and an explicit policy-gated audited host escape hatch
  (`devcontainer_host_exec` / `/devcontainer host-exec`).
- `/devcontainer setup` — confirmed, audited installation/upgrade of the Dev
  Containers CLI (`npm install -g @devcontainers/cli`) with a fixed argv, a 300 s
  timeout, and a `--version` verification probe.
- Host-local JSONL audit with a 90-day retention window (writer `prune(now)`
  removes expired files; the v1 runtime does not schedule it) and
  fingerprint-only command capture by default. `audit.enabled` and
  `audit.directory` are honored (`enabled: false` accepts records but persists
  nothing; `directory` is global-only).
- Deterministic unit tests, capability-gated real-Docker integration/e2e tests,
  packed-tarball smoke tests, and CI/integration/release workflows with an exact
  `@devcontainers/cli@0.88.0` pin.
- Operator documentation: installation, a configuration reference, the security
  model, the v1 compatibility matrix, and a typed-error troubleshooting guide,
  plus a documentation index and a contributing guide.

### Changed

- Routing from outside the selected target: a container operation may now be issued
  from a workspace that is not itself a DevContainer project (it runs against the
  selected target), and the audit record carries the executed workspace **and** the
  request's `requestedCwd`. A request whose cwd is itself another DevContainer project
  is still refused with `policy-denied`, and the CLI always receives the target
  workspace, so authorization scope, execution, and audit cannot disagree.

- Audit records for a request inside the target no longer claim a sub-directory was
  the workspace: `workspace` is always the executed target, with the caller's cwd in
  `requestedCwd` when it differs.

### Fixed

- While dormant, the `bash` tool delegates to Pi's own local bash operations instead of a
  hand-rolled host shell, so the surface matches the built-in exactly (shell resolution,
  environment, truncation) and dormancy can only ever restore the default.
- `/devcontainer up` no longer discovers the registry twice per invocation (the resolved
  entries are handed to the selection reconcile step).

- Discovery and the pinned CLI disagreed about which configuration forms exist: a
  legacy root `devcontainer.json` was listed as a first-class form but was invisible to
  `devcontainer up --workspace-folder`, so such a target could be selected and never
  started, while named `.devcontainer/<name>/devcontainer.json` forms were not
  discovered at all. Every accepted form is now covered by a contract test that runs
  the real pinned CLI, and the non-default forms are passed explicitly with `--config`.

- The global configuration file now follows Pi's config directory
  (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`) instead of being hard-coded to
  `~/.pi/agent/extensions/`. With a relocated agent directory the previous path
  silently ignored the file and applied the restrictive defaults, so a misplaced
  grant looked like a policy denial. `defaultConfigPaths` now takes injectable
  `env`/`home` arguments (mirroring `defaultAuditDirectory`) and is unit-tested.

### Security

- The "no silent host fallback" invariant is now **per workspace**. While dormant the
  extension registers nothing, so `bash` is Pi's built-in host shell by design — that
  restores default behavior rather than widening host access. The audited,

- `bash` replacement registered with `exposeSessionEnvironment: false`; session
  metadata never reaches a container.
- No silent host fallback from `container-required` routes.
- Audit records and error/command text are redacted before write; records never
  contain environment values.
- `/devcontainer setup` is deliberately not gated by `hostExecution.allow`
  because it cannot execute caller-supplied argv; it requires an interactive
  confirmation and is audited as `operation: "setup"`.



[Unreleased]: https://github.com/ahaeureka/pi-devcontainer-manager/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/ahaeureka/pi-devcontainer-manager/releases/tag/v1.0.0

[Unreleased]: https://github.com/ahaeureka/pi-devcontainer-manager/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/ahaeureka/pi-devcontainer-manager/releases/tag/v1.0.0

### Follow-up round (routing hardening)

- One workspace discovery per `devcontainer_exec` instead of two: the routing guard's mapping and the presentation
  hook share a bounded 500 ms read cache (`src/short-cache.ts`), the guard delegates to the one resolver, and a
  refresh after a mutation the extension performed bypasses the cache.
- The container picker's labels are unique: two containers whose ids share their first 12 characters no longer
  collapse onto one selectable row (the colliding label falls back to the full id).
- `/devcontainer host-exec` validates its grammar BEFORE the policy gate, so a malformed invocation is a usage
  error in both configurations, is not counted as a host attempt, and cannot consume the session's one-shot notice.
- The reverse guard's same-path skip uses the shared path predicate, so an equivalent spelling of a same-path
  mapping is recognised instead of refused; the unknown-verb diagnostic renders through the enforced renderer.
- Docs: the README and `docs/security.md` state the posture that ships (host execution granted by default, withheld
  with `false`), the ASCII-only limitation of the program-name rendering, the audit-side query/fragment gap, the
  all-stopped ordering caveat, and the CLI version the host resolves (`0.89.0`).
