# 使用指南

> **文档：** [索引](README.md) · [安装](installation.md) · [配置](configuration.md) · [安全](security.md) · [兼容性](compatibility.md) · [排错](troubleshooting.md) · [dsh 支持](dsh.md)

这份文档讲**怎么用**：日常要做的事、每条路走哪儿、出错了看什么。
参考细节（每个配置键、威胁模型、错误码全集）在各自的页面里，这里只做指路。

---

## 1. 心智模型：一行话

**Pi（或 dsh）始终在宿主机上；被搬进容器的是"执行"，不是 Pi 本身。**

```text
宿主机                                    容器
┌───────────────────────────────┐         ┌────────────────────────┐
│ Pi 会话 / 扩展 / 配置 / 凭据   │         │ 项目工具链              │
│                               │         │ 只有容器里才有的挂载    │
│ 文件工具 read/write/edit ─────┼───┐     │                        │
│                               │   │     │                        │
│ devcontainer_exec ────────────┼───┼────▶│ devcontainer exec      │
│ bash / ! / !! （被路由）──────┼───┼────▶│ （选中的目标）          │
└───────────────────────────────┘   │     └────────────────────────┘
        ▲ 同一批文件：bind mount ────┘
```

由此推出的四条规则，记住它们就不会踩坑：

| 规则 | 含义 |
|---|---|
| 文件工具永远在宿主机 | 工作区是 bind mount，所以宿主路径和容器路径是**同一份文件**，不需要"进容器改文件" |
| 执行默认进容器 | `devcontainer_exec`、被路由的 `bash`、`!`/`!!` 走同一个受管控服务（策略、环境、审计、超时、输出上限都一致） |
| 宿主执行是**显式**入口 | `devcontainer_host_exec` / `/devcontainer host-exec`，受策略管控并被审计 |
| 没有静默回退 | 没有可用目标时返回**类型化错误**，不会偷偷在宿主机上执行 |

---

## 2. 五分钟上手

### 2.1 Pi 中

```bash
cd ~/code/my-project        # 这个项目里有 .devcontainer/devcontainer.json
pi
```

```text
/devcontainer list          # 发现了什么？现在选了谁？
/devcontainer up            # 首次：按配置构建/启动容器
bash "npm test"             # 已在容器内执行（不需要额外动作）
```

如果提示找不到 Dev Containers CLI：

```text
/devcontainer setup         # 需确认，全局安装 @devcontainers/cli，并被审计
```

### 2.2 dsh（web / acp）中

```text
devcontainer list
devcontainer up
（之后 shell 命令自动进入容器）
```

ACP 没有命令面板，改用工具调用：让 agent 执行 `devcontainer` 工具，`verb` 填 `up` / `use` / `status`。详见 [dsh 支持](dsh.md)。

### 2.3 怎么确认真的生效了

| 检查 | 期望 |
|---|---|
| `devcontainer_status`（工具）或 `/devcontainer status` | `selected-valid`，并列出容器 id |
| `bash "pwd"` | `/workspaces/<项目名>`，**不是**宿主路径 |
| `bash "whoami"` | `devcontainer.json` 的 `remoteUser`（常见 `vscode` / `node` / `root`） |

`pwd` 打出宿主路径 = 路由没生效（最常见原因：工作区没有被识别为 DevContainer 项目，见 §6.1）。

---

## 3. 自动选中目标（不必每次手动 `use`）

启动后如果当前工作区**自己**有容器在跑，扩展会自动把它设为目标；dsh 侧同理（范围放宽到"工作区或其子目录"）。

| 情况 | 结果 |
|---|---|
| 当前工作区有运行中的容器 | 自动 `selected-valid` |
| 当前工作区只有配置、没有容器 | **不会**自动启动容器；命令返回 `No DevContainer target is selected.`，处理办法是 `/devcontainer up`（容器已被删除）或 `/devcontainer restart`（容器只是停了） |
| 同一工作区有 2 个以上运行中的容器 | `selected-ambiguous`，绝不按 Docker 列表顺序猜；用 `/devcontainer use <container-id>` 指定 |
| 目标被现实推翻（容器被 stop / 被删） | 一旦出现**运行中**的候选就自动修复；`stop` 依然权威 |
| 执行过 `/devcontainer off` | 自动选用被**暂停**，直到你 `use` / `up` / `rebuild` |
| 当前工作区不是 DevContainer 项目 | 保持休眠：Pi 内置的 `bash`、`!`/`!!`、文件工具**原样不变** |
| 在非项目目录里显式 `use` / `up` / `rebuild` 且**真的选中了目标** | 会话被**显式接管**（这是唯一的接管方式）；`use` 失败/歧义/取消则什么都不改 |

---

## 4. 日常任务手册

### 4.1 看看有什么

```text
/devcontainer list      # 注册表 + 当前目标；顺带修复失效的选择
/devcontainer status    # 同样内容 + route/上限 + 本会话宿主命令尝试次数
```

输出里 `- /path/to/project [running] ▸` 的 `▸` 就是当前目标，`[config-only]` 表示只发现了配置。

### 4.2 忘了有什么动词

```text
/devcontainer help
```

输出是**唯一权威**的动词目录（选择器、无 UI 提示、dsh 的用法行都从同一张表渲染）：每个动词的用途、
用法行、注意事项，以及三类执行位置（容器内 / 宿主机 / 宿主机文件系统）。带 `⚠ destructive` 标记的需要
`destructive` 授权 + 一次确认。

### 4.3 选一个目标

```text
/devcontainer use                    # 无参数：交互式选择
/devcontainer use ~/code/other       # 按路径（支持部分匹配）
/devcontainer use <container-id>     # 歧义时按 id 精确指定
/devcontainer use . --config dev     # 一个工作区多份配置时指定
```

一个工作区可以有多份配置（`.devcontainer/<name>/devcontainer.json`）；`--config` 在这里选哪一份，`up`/`build`/`rebuild` 也认同一个参数。

### 4.4 启动 / 复用 / 重建 / 重启（最容易搞错的一块）

| 你改了什么 | 该用哪条 | 原因 |
|---|---|---|
| 容器**停了**（重启机器、`docker stop`、Docker 守护进程重启），容器还在 | **`/devcontainer restart`** | 只执行 `docker start <id>`：不构建、不动镜像、不需要确认。**这是"重启"** |
| 什么都没改，容器**已被删除** | `/devcontainer up` | 没有容器可启动，`up` 会创建（可能构建） |
| **`devcontainer.json` 或 Dockerfile** | `/devcontainer rebuild` | `up` 会**复用**已存在的容器（CLI 从不拿容器和配置做比较），配置变更不会生效。`rebuild` 先删再按当前配置重建（`--no-cache` 连镜像一起重来） |
| 只想要镜像，不想动容器 | `/devcontainer build` | 只产出镜像 |
| 只想换基础镜像/加缓存 | `/devcontainer rebuild --no-cache` | `build --no-cache` + `--remove-existing-container` |

`up` 复用了旧容器时，结果里会明说：

```text
reused: `abc123…` already existed — configuration changes are NOT applied to an existing
container; run /devcontainer rebuild to recreate it
```

`rebuild` 是**删除操作**：它和 `remove` 共用 `destructive.allowRemove`，并且会弹一次点名容器的确认。

`restart` 则相反：它是 `stop` 的逆操作，**不需要**任何授权与确认，成功后会重新解析选择，所以停在
`selected-stopped` 的会话下一条命令就能用（不必 `list`、`use` 或 `/reload`）。容器已被删除时它会明确拒绝，
并告诉你去用 `up`。

多份配置时：`up|build|rebuild` 不带 `--config` 就用"该工作区已选定的配置"，否则用发现的最高优先级那份。

#### 改了 `devcontainer.json` 为什么没生效：三个动词读不读配置

这是最容易搞错的一点，先给结论：**只有 `rebuild` 会读配置。`restart` 和 `up` 都不会。**

| 动词 | 实际执行 | 读 `devcontainer.json`？ | 容器级变更（挂载、端口、features、`remoteUser`…） |
|---|---|---|---|
| `restart` | `docker start <已有 id>` | **不读**（代码里只拿 id 拼 argv） | **不生效** |
| `up` | Dev Containers CLI `up` | 只在**找不到容器**时读 | 容器存在时**不生效**（结果是 `reused: …`） |
| `rebuild` | CLI `up --remove-existing-container` | **读，且按它重建** | **生效** |

原因是机制限制，不是实现取舍：`mounts`、`ports`、`runArgs` 这些是**创建容器时**写进容器 spec 的，Docker 没有"给已存在的容器追加挂载"这个操作。`docker start` 只是把现成的容器再跑起来。

实测（给 fixture 加一条 `source=/tmp/x,target=/mnt/probe,type=bind`，同一份配置依次跑三个动词）：

```text
restart  → 容器 dbc4079b13fd（同一个）  挂载仍只有工作区      配置未生效
up       → 容器 dbc4079b13fd（复用的）  挂载仍只有工作区      结果自带 reused 警告
rebuild  → 容器 cc894afb3075（新容器）  + /tmp/x -> /mnt/probe  配置生效
```

`rebuild` 之后在容器里 `cat /mnt/probe/probe.txt` 能读到，宿主侧改文件容器立即可见（bind 挂载是实时的）。

两个实用推论：

- **不必因为它重建镜像**：`rebuild` 默认只重建**容器**、复用已有镜像层；只有加 `--no-cache` 才连镜像一起重来。代价是跑一遍 `postCreateCommand` 之类的生命周期脚本，不是重装整条工具链。
- **只想重启就别用 `up`**：`up` 在容器存在时既不改配置、又比 `restart` 慢（要走一遍 CLI），而"容器停了"这种最常见的场景 `restart` 就够了。

> 对照记忆：`restart` = 不读配置的"重跑"；`up` = 只在无容器时创建；`rebuild` = 删掉按当前配置重建。

### 4.5 在容器里跑东西：四个入口怎么选

| 场景 | 用什么 |
|---|---|
| 需要 shell 语法（管道、重定向、`&&`） | `bash "…"`、`!`、`!!` |
| 明确的 argv，不想被 shell 解释 | `devcontainer_exec { "argv": ["npm","test","--","--watch=false"] }` |
| 长命令，想限制时间 | `devcontainer_exec` / `devcontainer_host_exec` 用 `timeoutSeconds`；`bash` 用 Pi 自己的 `timeout` 参数 |
| 想指定工作目录 | `devcontainer_exec` 的 `cwd` |

两条都走同一个 `ExecutionService`，所以策略、环境过滤、审计、输出截断、取消行为不会分叉。

**输出上限**（两个工具 `devcontainer_exec` / `devcontainer_host_exec`）：超出时只保留尾部 2000 行 / 50KB，并把**完整输出写入临时文件**，结果里给出该路径——需要完整内容时读那个文件，不要基于截断内容下结论。被路由的 `bash` 由进程边界的 `maxOutputBytes` 截断，超限时结果里带 `truncated` 标记。

**时间上限**：`maxTimeoutSeconds`（默认 900 秒）是硬上限。容器的 `devcontainer exec` 适配器、宿主命令跑者都用它作为 CLI/子进程自身的超时，所以请求里给的 `timeoutSeconds` 再大也会被它兜住。

### 4.6 需要在宿主机上跑

| 场景 | 用什么 |
|---|---|
| 管理 docker 本身、宿主服务、工作区之外的宿主路径 | `devcontainer_host_exec { "argv": [...] }` 或 `/devcontainer host-exec --argv … --argv …` |

要点：

- 这是**逃生口**，不要用它做容器里的项目工作；
- 每次都会被审计（默认只记录命令指纹，不记录命令文本）；
- 本会话第一次尝试时，操作者会收到一条提示；
- 配置可以整层关掉它（`hostExecution.allow: false`），关掉后报 `policy-denied`——这不是让你改回容器重试的信号。

### 4.7 看日志

```text
/devcontainer logs              # 最近 100 行
/devcontainer logs --tail 500
```

`up`/`build`/`rebuild`/`setup`/`stop`/`remove` 这些生命周期操作另有**原始转录**，落在当前项目下：

```text
<项目>/.pi/devcontainer-manager/lifecycle-logs/<时间戳>-<verb>-<随机>.log
```

`/devcontainer status` 会给出最近一份的路径。这些转录**可能含敏感数据**，不进模型上下文；生命周期失败时扩展会把路径交给 agent，让 agent 自己读并分析根因（读的动作因此留在会话里可见）。

### 4.8 停止 / 删除容器

```text
/devcontainer stop    # 需要 destructive.allowStop = true + 一次确认
/devcontainer remove  # 需要 destructive.allowRemove = true + 一次确认
```

默认两者都**关闭**，因为它们会破坏你正在用的环境。没有交互 UI 时返回 `confirmation-required`，绝不会静默执行。

### 4.9 收工：交还给宿主机

```text
/devcontainer off
```

之后 `bash`、`!`/`!!`、容器工具都复位为宿主语义。这个"关闭"会被**持久化**，`/reload` 不会把它撤销（除非你把 `activation` 设成 `always`）。要重新接管：`/devcontainer use`。

---

## 5. 配置：最小可用清单

两处 JSON 合并成一份生效配置：全局 `<PI_CODING_AGENT_DIR>/extensions/pi-devcontainer-manager.json`，项目 `<项目>/.pi/pi-devcontainer-manager.json`（项目文件只在 Pi 信任该项目时读取）。改完要 `/reload`（配置在 `session_start` 组装）。

合并的方向是**只能收紧，不能放宽**：

| 键 | 合并规则 |
|---|---|
| `allowedWorkspaceRoots`、`environmentAllowlist`、`discovery.excludedDirectories` | 取交集 |
| `maxTimeoutSeconds`、`maxOutputBytes`、`discovery.maxDepth`、`audit.retentionDays` | 取更严格的一方（min） |
| `destructive.allowStop` / `allowRemove` | 两层都同意才生效 |
| `hostExecution.allow` | 默认开启；任一层 `false` 即关闭，全局 `false` 不能被项目层放宽 |
| `dockerPath`、`devcontainerPath`、`activation` | 项目优先（这些不放宽权限） |

一个够用的全局配置：

```json
{
  "version": 1,
  "allowedWorkspaceRoots": ["/home/you/code"],
  "environmentAllowlist": ["HOME", "LANG", "TZ"],
  "maxTimeoutSeconds": 900,
  "audit": { "enabled": true, "retentionDays": 90, "commandCapture": "fingerprint-only" }
}
```

两个容易忽略的点：

- **当前工作区永远在策略范围内**（会话 cwd 会被自动加入允许根）。所以开箱即用时，你只为"别的项目"配根；
- **项目层不能放宽全局层**。若全局把 `allowedWorkspaceRoots` 收得很窄，项目里写更宽的列表不会生效。

其余键（`routeMode`、`discovery`、`audit`、`destructive`、`hostExecution`、`dockerPath`/`devcontainerPath`）见 [配置](configuration.md)。

---

## 6. 五个真实工作流

### 6.1 新项目第一次跑

```text
cd ~/code/newproj && pi
/devcontainer list        # 看不到？多半是配置不在识别范围内
/devcontainer up
bash "make test"
```

如果在**没有** `devcontainer.json` 的目录里工作、却想驱动别的项目的容器，显式选一次即可（这一步会接管辖本会话）：

```text
/devcontainer use ~/code/project-a
```

`list` 里找不到项目时，按顺序排查：

1. 配置文件名/位置是否是识别形式（`.devcontainer/devcontainer.json`、`.devcontainer.json`、`.devcontainer/<name>/devcontainer.json`、根 `devcontainer.json`）；
2. 是否超出了 `discovery.maxDepth`（默认 3）；
3. 目录是否在被排除/隐藏目录里（`.devcontainer` 例外）；
4. 是否在允许根之外（`allowedWorkspaceRoots`）。

### 6.2 改了 Dockerfile / devcontainer.json

```text
/devcontainer rebuild
```

不要用 `up`——它会复用旧容器，并把这件事写在结果里。想连镜像一起重来：`/devcontainer rebuild --no-cache`。

### 6.3 同时维护多个项目

会话只绑定**一个**目标，但：

- 目标选定后，从**别的目录**发起容器命令仍然作用于该目标；审计会同时记录"实际目标"和"请求的 cwd"；
- 如果请求的 cwd 是**另一个** DevContainer 项目，会被 `policy-denied` 拒绝——否则等于悄悄操作了另一个仓库；
- 想切换：`/devcontainer use <另一个项目>`。

### 6.4 在 dsh 里用（web / acp）

```text
devcontainer use /path/to/project     # web：命令面板；acp：让 agent 调工具
```

- dsh 下整个 profile 的 shell 都被这个 provider 接管，但**只有"自己带 devcontainer 配置"的工作区**才进容器；
- 没有配置的工作区委派给 harness 自带的宿主执行器（guest 的 sandbox 语义原样保留）；
- `stop` / `remove` / `rebuild` / `setup` 通过**工具**调用时会走审批，通过**命令**调用时直接拒绝（命令没有确认对话框）——这是设计，不是缺陷。

详见 [dsh 支持](dsh.md)。

### 6.5 网络受限（构建卡住/超时）

容器内直连 `github.com` 常见被 RST，而特征库/Feature 脚本里的 `curl`、`git clone` 往往**没有超时**，于是"看起来卡住"。排查顺序：

1. 找卡在哪一步：`/devcontainer status` 给出最近的 lifecycle 转录路径，读它的尾部；
2. Feature 自己的 `install.sh` 里的 URL 是**硬编码**的，你的镜像/代理变量进不去；
3. 能省掉的下载就省掉（例如 `docker-outside-of-docker` 的 `dockerDashComposeVersion: "none"`，因为 apt 版 `docker compose` 已经够用）；
4. `npm` 相关的步骤加 `--foreground-scripts --loglevel http`，否则默认看不到子脚本输出，慢和死锁无法区分。

---

## 7. 错误速查

| 你看到的 | 含义 | 处理 |
|---|---|---|
| `No DevContainer target is selected.` | 当前工作区没有运行中的容器（或已 `off`） | `/devcontainer up`；或 `use` 一个已有目标 |
| `target-stopped` | 目标被选中但容器没跑 | `/devcontainer restart`（容器还在）或 `up`（容器已不存在） |
| `ambiguous-candidate` | 同一工作区有多个运行中容器 | `/devcontainer use <container-id>` |
| `policy-denied`（`workspace-not-allowed`） | 工作区不在允许根内 | 在**全局**配置加 `allowedWorkspaceRoots`，然后 `/reload`（拒绝信息会列出请求路径、会话 cwd 和生效的根） |
| `policy-denied`（`destructive-operation-disabled`） | 没授权 stop/remove/rebuild | 两层都设 `destructive.allowStop`/`allowRemove` |
| `policy-denied`（`host-execution-disabled`） | 宿主逃生口被配置关闭 | 移除 `hostExecution.allow: false`，或别用宿主入口 |
| `confirmation-required` | 需要一次交互确认，但当前没有 UI | 在交互式会话里重跑该命令 |
| `timeout` | 超过 `maxTimeoutSeconds` 或 `timeoutSeconds` | 提高上限，或把命令拆开/放后台 |
| `devcontainer-cli-failure` / `docker-cli-failure` | CLI 本身失败 | 看 `status` 给出的转录路径；失败包会指明失败类别与是否"incomplete" |
| `executable-missing` | 找不到 `docker` 或 `devcontainer` | 检查 `PATH`、`dockerPath`、`devcontainerPath`；或 `/devcontainer setup` |
| `daemon-unavailable` | Docker 没跑 | 启动 Docker |
| `target-refreshing` | 状态正在刷新 | 重试 |

更细的分类与原因见 [排错](troubleshooting.md)。

---

## 8. 安全须知（使用相关部分）

| 面 | 默认 | 你能怎么收紧 |
|---|---|---|
| 容器命令的环境变量 | 白名单为空，只放行你登记的名字；`PI_*` 与形似凭据的名字（`*token*`、`*secret*`、`*password*`…）**始终**被拒 | `environmentAllowlist` |
| 宿主机子进程的环境变量 | **继承 Pi 进程的环境**（这是刻意的，见 [安全](security.md)） | 用 `hostExecution.allow: false` 整层关掉宿主执行 |
| 宿主执行 | 默认开启、被审计 | `hostExecution.allow: false` |
| 破坏性操作 | stop/remove 默认关闭 | 两层都开 |
| 审计 | 默认开启，90 天，只记命令**指纹** | `audit.commandCapture` 可调；`audit.enabled: false` 接受记录但不落盘 |

审计文件位置（Linux）：

```text
${XDG_STATE_HOME:-~/.local/state}/pi-devcontainer-manager/audit/YYYY-MM-DD.jsonl
```

每个操作一条记录：`operation`、`initiator`、`workspace`、`targetId`、`exitCode`、`policyAuthorized`，以及按 `commandCapture` 策略记录的指纹/文本。目录 `0700`、文件 `0600`。

---

## 9. 卸载 / 回退

```bash
pi remove /absolute/path/to/pi-devcontainer-manager   # 或 npm:pi-devcontainer-manager
```

卸载不会动你的容器、镜像，也不会删这些**宿主状态**（想清干净再手动删）：

| 位置 | 内容 |
|---|---|
| `~/.pi/agent/extensions/pi-devcontainer-manager.json` | 全局配置 |
| `${XDG_STATE_HOME:-~/.local/state}/pi-devcontainer-manager/audit/` | 审计 JSONL |
| `<项目>/.pi/devcontainer-manager/lifecycle-logs/` | 生命周期转录 |

临时回退到"完全原样"的最轻做法不是卸载，而是在配置里写 `"activation": "never"`：命令面还在，但会话永远不会被接管。

---

## 10. 常见问题

**Q：为什么 `pwd` 显示 `/workspaces/...`？**
A：因为命令在容器里跑，这就是容器内的挂载点。宿主侧同一份文件仍然是原来的路径，文件工具用的就是宿主路径。

**Q：容器里能不能看到宿主的 `PI_*` 变量？**
A：不能。`PI_*` 名一律不转发。

**Q：可以让某条命令在宿主机上跑吗？**
A：可以，用 `devcontainer_host_exec`（显式、被审计）。没有"自动回退"这回事。

**Q：`/devcontainer off` 之后 `/reload` 为什么没恢复？**
A：关闭是持久化的意图，`/reload` 不会撤销。重新 `use` 即可。

**Q：改完配置要 `/reload` 吗？**
A：扩展**自己**的配置要（在 `session_start` 组装）；`devcontainer.json` 不用（每条命令重新读取）。

**Q：两个 agent 会话能各用不同容器吗？**
A：每个会话有独立的会话内选择，可以。

**Q：为什么 dsh 里 `stop` 命令不工作？**
A：dsh 命令没有确认对话框，破坏性动词在命令面一律拒绝；改用 `devcontainer` **工具**，它会走审批。
