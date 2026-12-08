# Documentation

`pi-devcontainer-manager` is a host-side Pi extension that discovers DevContainer
projects, lets you select one as the session's execution target, and routes
command execution into it under policy, audit, and confirmation.

Start with the [README](../README.md) if you just want to install and use it.

## Which page do I need?

| Page | Read it when |
|---|---|
| [使用指南（中文）](usage.zh-CN.md) | 日常怎么用：五分钟上手、每条路走哪儿、错误速查、真实工作流 |
| [Installation](installation.md) | Installing, loading, or uninstalling the extension; setting up the Dev Containers CLI |
| [Configuration](configuration.md) | Every configuration key, its default, and the global/project merge rules |
| [Security](security.md) | Understanding the threat model, the policy gates, the audit trail, or `/devcontainer setup` |
| [Compatibility](compatibility.md) | Checking the v1 support matrix, failure modes, and discovery/path behavior |
| [Troubleshooting](troubleshooting.md) | A typed error appeared (`target-stopped`, `no-candidate`, `policy-denied`, …) |
| [dsh support](dsh.md) | Running the same capability under DeepSeek Harness instead of Pi |
| [Contributing](../CONTRIBUTING.md) | Building, testing, and sending a change |
| [Security policy](../SECURITY.md) | Reporting a vulnerability |
| [Changelog](../CHANGELOG.md) | Seeing what changed in each release |

## Mental model in one screen

```text
HOST                                        container
┌──────────────────────────────────┐        ┌──────────────────────────┐
│  Pi session, extensions, config  │        │  project toolchain       │
│  model credentials, API keys     │        │  container-only mounts   │
│                                  │        │                          │
│  file tools (host filesystem) ───┼──────┐ │                          │
│                                  │      │ │                          │
│  devcontainer_exec ──────────────┼──────┼─▶ devcontainer exec        │
│  routed bash / ! / !! ───────────┼──────┼─▶ (selected target)        │
└──────────────────────────────────┘      │ │                          │
        ▲  same files via bind mount ◀────┘ └──────────────────────────┘
```

- **Pi stays on the host.** Nothing about Pi — session, extensions, config,
  credentials — is installed, copied, mounted, or persisted in a container.
- **File tools always act on the host filesystem.** A DevContainer's workspace is
  a bind mount, so host paths and container paths are the same files.
- **Execution is the environment-sensitive half, so it routes into the container**
  through one governed service: `devcontainer_exec`, the routed `bash` tool, and
  `!`/`!!` all share target validation, policy, environment filtering, audit,
  output accounting, cancellation, and timeout.
- **Host execution needs its own explicit surface** — the policy-gated,
  audited `devcontainer_host_exec` tool and `/devcontainer host-exec` command.
  There is no silent host fallback: a `container-required` route returns a typed
  error instead.

## Reference material that is not documentation

[`research/`](research/) holds exploratory notes that inform future decisions but
describe no shipped behavior — for example
[dsh plugin compatibility](research/dsh-plugin-compatibility.md), a measured
study of bridging DeepSeek Harness plugins.

`.rpiv/artifacts/` holds the project's own discover → research → design → plan →
validation record. It is development history, not user documentation, and some of
it describes alternatives that were rejected. The superseded pre-design proposal
lives in [`.rpiv/artifacts/proposals/`](../.rpiv/artifacts/proposals/).
