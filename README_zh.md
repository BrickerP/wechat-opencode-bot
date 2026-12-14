# wechat-opencode-bot

[English](README.md) | 中文

连接微信和 [OpenCode](https://opencode.ai) 的桥接程序。你发给 bot 的每条消息都会变成一个任务：本机的守护进程在本地 OpenCode 服务上新开一个会话执行它，再把结果发回聊天。支持文字、图片、语音、权限审批、定时任务，以及多个 bot 和多个项目，也能把图片和文件发回微信。

## Demo

```text
你：  @eng 修一下登录页的 500
Bot： 工程：已定位到 src/auth/session.ts：过期 token 没有清 cookie。
      改了 session.ts 和对应测试，npm test 通过。
你：  继续，补一个 e2e
Bot： 工程：补了 tests/e2e/login.spec.ts，本地通过。 /tasks 可以看本次用了多少 token。
```

以上为示意；bot 默认用中文回复，你用其他语言时它也会跟随。

## 架构

```mermaid
flowchart LR
  wechat["微信<br/>(iLink bot API)"] -- "长轮询" --> daemon["bot 守护进程<br/>(Node.js)"]
  daemon <--> db[("state.db<br/>任务队列、待发队列、定时任务")]
  daemon -- "检索、保存" --> memory[("agentmemory<br/>你的记忆")]
  daemon -- "HTTP API" --> server["OpenCode 服务"]
  server --> orch["orchestrator 会话<br/>(每个任务一个)"]
  orch --> general["wechat-general"]
  orch --> explore["wechat-explore"]
  daemon -- "经待发队列回复" --> wechat
```

### 组件

| 组件 | 进程 / 运行时 | 作用 |
|---|---|---|
| 微信、iLink bot API | 腾讯的服务，`ilinkai.weixin.qq.com` | 通过长轮询把你的消息交给守护进程，并投递它的回复 |
| bot 守护进程 | `node dist/main.js --daemon`，Node.js | 分派消息、排队任务、通过 HTTP 驱动 OpenCode、发回结果 |
| OpenCode 服务 | `opencode serve`，监听 `127.0.0.1:4096` | 运行 agent 会话，调用模型 |
| orchestrator | primary agent `wechat-orchestrator` 和 `wechat-orchestrator-read` | 规划每个任务、分派工作、撰写回复 |
| 子 agent | `wechat-general`（能改文件）和 `wechat-explore`（不能） | 干活：读代码、跑命令、改文件 |
| `state.db` | SQLite（`node:sqlite`），位于数据目录 | 任务、待发队列、定时任务、每个聊天的设置 |
| agentmemory | 你的记忆引擎，REST 在 `127.0.0.1:3111`；可选 | 保存所有记忆：任务开始前检索，结束后写入。bot 自己不存记忆 |
| launchd | 两个 macOS 用户级任务，可选 | 让服务和守护进程常驻（[docs/DEPLOY.md](docs/DEPLOY.md)） |

### 任务生命周期

1. 守护进程长轮询 iLink，忽略不在 `WECHAT_ALLOWED_IDS` 里的人。每条消息都会刷新这个聊天的 `context_token`，每次回复都要用到它。
2. `y`/`n` 回答正在等待的权限请求，`/` 命令直接得到回复。其余消息都交给任务：守护进程下载第一张图片，把文字分派给一个 bot 和一个项目。聊天有未结束的任务时，没有前缀的消息先交给任务分派器（见“路由”），它可能把消息并入某个任务、交给运行中的任务，或停止某个任务；否则守护进程把新任务存进 `state.db`。前面还有任务时，它会回复 `⏳ 已排队：任务 #N（前面还有 X 个任务）` 和预计等待时间。
3. worker 领取最早可以运行的任务，在项目根目录（没有项目时在聊天的工作目录）新开一个 OpenCode 会话。OpenCode 会加载该目录的 `AGENTS.md` 和 `opencode.json`，其中的规则优先于记忆和最近任务。分派器接到已结束任务上的消息则接着那个任务的会话做（见“路由”），重试也接着失败的那个会话。
4. 新会话的上下文由 prompt 携带：时间、附件、bot 的角色、项目、与消息相关的至多 8 条 agentmemory 记忆（各带 id 和日期），以及最近 8 个任务（各带会话 id，最近 2 个附回复摘录）。消息需要某个早先任务做过什么时，编排器让 `wechat-explore` 用 `--session <id>`（prompt 里给出路径）读那个会话，而不是去搜。
5. orchestrator 把工作交给 `wechat-explore` 或 `wechat-general`，同时最多 3 个，每个任务最多 6 个。权限请求发到微信。orchestrator 用 `wechat_reply` 发的简短说明会作为过程说明发到聊天；守护进程自己的进度通知（已运行时长、正在运行的工具、子 agent 数量）默认关闭。
6. orchestrator 用 `wechat_report` 给出最终答复：`status`（`done`、`needs_input`、`blocked` 或 `failed`）、`reply`、`summary`，以及可选的 `memory` 和 `files`。两个工具都来自 `plugin/wechat-bridge.js`。子任务在后台运行时，即使父会话暂时空闲，守护进程也会等所有结果送达父会话，再取这一轮的最终报告。如果缺少报告，只提醒一次；仍然没有就报失败，不发送之前的答复。守护进程保留回复、把最多 5 条事实存进 agentmemory（以某条记忆的 id 开头的事实会更新那一条），保存摘要、状态、本任务各轮的 token 用量和文件路径，并在文字之后发送文件。已完成任务的状态不是 `done` 时，`/tasks` 和分派器会显示出来，比如 `完成·等你回复`。
7. 接着做的会话只在下一轮收到新的内容：时间、任务编号、附件、相关记忆和消息，因为会话里已经有之前的工作。结果加上 bot 的回复前缀后只进入待发队列一次，按 2048 字分段；失败显示 `⚠️ 任务 #N 失败：…`，重启中断显示 `⏹ 任务 #N 已中断…`。

### 路由

数据目录里的 `bots.json` 和 `projects.json` 定义 bot 和项目。两者在首次使用时生成，每条消息都会重新读取；生成之后由你自己维护。默认 bot 有 `chief`（默认，无前缀）、`research`（只读，`研究：`）、`eng`（`工程：`）和 `ops`（`Ops：`）。首次生成的 `projects.json` 为基础目录的每个子目录建一个条目，目录名就是它的别名之一；基础目录本身含 `.git`、`AGENTS.md` 或 `opencode.json` 时，再加一个 `base`。

| 消息 | bot | 项目 |
|---|---|---|
| `@research …`（开头是 bot 别名） | 该 bot | 从其余文字识别 |
| `@myproj …`（开头是项目别名） | 默认 bot，或紧随其后的 `@bot` | 该项目 |
| `@base …` | 默认 bot，或紧随其后的 `@bot` | 无，在聊天的工作目录运行 |
| `@all …`、`@everyone …` | 默认 bot，把各部分分给专长 bot，同时最多 3 个，最后合并成一条回复 | 从其余文字识别 |
| `新话题：…`（或 `换个话题`、`new topic`） | 从其余文字识别 | 从其余文字识别 |
| 聊天有未结束任务时的其他消息 | 分派器把它接到哪个任务上就用那个任务的（见下），否则同上 | 同左 |

- 没有 `@` 时由默认 bot 回答；bot 不会根据正文猜测。项目取正文任意位置出现的 2 字及以上别名（ASCII 别名须整词匹配），没有就不指定。只认 `projects.json`：正文里的路径不会被当作目录打开。与 bot 别名相同的项目别名会被丢弃。
- 以表中前缀（`@bot`、`@项目`、`@base`、`@all`、`新话题`）开头的消息总是新任务。其他消息在聊天有未结束的任务时先交给任务分派器（`src/task-router.ts`）：经 OpenCode 的 `POST /api/experimental/generate/text` 调用一次路由模型，不建会话、不用工具，约 2 秒，最长 15 秒。未结束的任务指运行中、排队中，以及 24 小时内结束且会话仍在的任务，取最新的 6 个，接着做的同一段对话只算一个。分派器能看到每个任务的状态、时间、bot、项目、输入、摘要，以及回复结尾问用户的问题（如果有），然后给出下面之一：
  - attach #N：消息是在接着、修正、缩小或回答任务 #N。它还在排队，文字就追加到它的输入里（`↪️ 已合并到排队中的任务 #N`）。它正在运行，就由它在下一个步骤把消息送进会话；若这一轮已经答完，就给这条消息单独一轮，任务仍只回复一次（`↪️ 已追加到正在运行的任务 #N…`）。它已经结束，消息就成为新任务，用 #N 的 bot 和项目，接着 #N 的会话做，因此能看到之前的全部工作；会话已不存在时，新任务另开一个会话。图片总是单独成为一个任务，跟在 #N 后面。
  - stop #N：排队中的任务被取消（`🗑 已取消任务 #N`），运行中的任务单独停止（`⏹ 已停止任务 #N`）。`/stop` 仍然停止所有运行中的任务。
  - new：新任务，按上表分派。
- 调用失败或超时，或回答里没有未结束的任务编号时，都按新任务处理，日志会写明原因。日志记录每次分派的结果和耗时，从不记录消息内容。`--simulate` 用它自己的任务以同样方式分派，但遇到 stop 只打印不执行。

### 并发

- 每个账号通常最多同时运行 `OWB_MAX_TASKS` 个任务（默认 3），还有一个槽位专供续接会话。SQLite 原子领取最早的可运行任务；同一会话不会同时执行两轮。
- 同一注册项目的原目录已被其他任务占用时，只有单仓库根目录会为新任务建立独立 Git worktree。基础目录、非仓库和四层内含嵌套仓库的项目仍在原地并行。建树失败时，该任务等待原目录释放，其他项目照常运行。
- 新 worktree 的 HEAD 是分离的。任务会被要求在修改前创建分支、提交修改并在回复里给出分支名。续接沿用原会话的 worktree；所有相关会话删除后才清理，未提交的改动不会被强删。
- 只读 bot 仍用 `wechat-orchestrator-read`。同一聊天的消息逐条发送。排队 24 小时会过期，重启会中断运行中的任务。

### 模型路由与容错

- 任务优先使用聊天里 `/model` 设置的模型；没有时使用 `bots.json` 中该 bot 的 `model`；都没有时使用主控实际生效的模型。为保证续聊使用相同模型，请让它与 `OPENCODE_DEFAULT_MODEL` 保持一致。普通任务由 `plugin/wechat-bridge.js` 按角色统一路由子 agent 模型：`OPENCODE_GENERAL_MODEL` 指定 `wechat-general` 实现模型，`OPENCODE_EXPLORE_MODEL`（默认等于 `OPENCODE_DEFAULT_MODEL`）固定 `wechat-explore` 只读模型。聊天或 bot 显式选模型、或切换到备用模型时，两个角色覆盖都会清空，整个会话树统一走本轮模型；项目明确指定的子任务模型仍优先。
- `bots.json` 的每个 bot 可以选填 `model`（`provider/model[#variant]`）；`/model` 会覆盖所有 bot，`/model default` 恢复各 bot 自己的 model。
- 上游失败会在 `OPENCODE_FALLBACK_MODEL` 上重试一次，前提是设置了它、且服务器此刻的模型列表（`GET /api/model`）里有它；模型可能在 bot 运行期间被移除，所以每次使用前、启动时和 `/doctor` 都会核对。设置了但列表里没有的备用模型不会被尝试，任务的错误会说明原因；没有设置时，上游失败不重试。上游失败包括 429 或额度不足、5xx 或过载、超时、连接错误、鉴权以外的 `provider.*` 错误，以及模型首次输出前沉默 120 秒、或两次进展之间沉默 180 秒。进展包括正在流式输出的推理、正文和工具参数，守护进程从 OpenCode 的事件流（`GET /api/event`）读取它们；消息快照要等它们输出完才看得到。事件流断开时只靠轮询判断进展，`/doctor` 会提示。重试接着同一个会话、换成备用模型，用一段简短的 prompt 说明第一次尝试为何停下，并要求先检查它改过什么再继续；会话已不存在时，新开一个会话并给完整 prompt。你只会看到最终结果。
- 不重试：鉴权、权限、4xx 和未知错误，本地服务的错误，以及单轮 30 分钟的上限。
- 每个网关有一个熔断器，状态只在内存里。连续 3 次上游失败会打开它：只要服务器列出了备用模型，新任务就直接用备用模型，聊天收到一条通知；没有可用的备用模型时，任务仍用主模型。10 分钟后下一个任务会再试这个网关；成功则关闭熔断，失败则等待时间翻倍，最长 1 小时。另外，30 分钟内 3 个任务失败会发一条 `🚨` 告警，之后 30 分钟内不再发。
- 过程说明：orchestrator 的每次 `wechat_reply` 调用在执行后加上 bot 的回复前缀发到聊天。每个任务最多 3 条（含重试），每条截断到 800 字；重试时重复的文字不再发送。它尽力而为：不进待发队列，也从不重试。最终回复只经待发队列发送一次。orchestrator 在这两个工具之外写的文字从不发到聊天。
- 进度通知属于诊断信息，默认关闭。设置 `OWB_PROGRESS_ENABLED=true` 后，任务运行 20 秒时发 `⏳ 任务 #N 运行中…`，附已运行时长、正在运行的工具和已派出的子 agent 数；之后在派出新子 agent 时或每 5 分钟再发，间隔至少 90 秒，每个任务最多 4 条。即使开启，`OWB_PROGRESS_MAX=0` 也会关掉它们。
- 每个结果在发送前先存入待发队列（`pending_notices`），按从旧到新的顺序发出。发送失败后依次等待 30 秒、2 分钟、10 分钟、1 小时，等待结束后在你的下一条消息或某个任务结束时重试。

### 换模型与重载

从 [config/model-routing.env](config/model-routing.env) 开始。这个可选配置记录了 2026-12-14 在 OpenCode 2.5.1 验证过的分工。换模型时先在本机 OpenCode 注册 `provider/model#variant`，再改对应的一行。密钥、网关地址和微信账号只留在本机。普通 OpenCode 的 Build 和 Plan 设置保持不变。

| 角色 | 配置变量 | 已验证的选择 | 选型依据 |
|---|---|---|---|
| 新消息分派 | `OPENCODE_ROUTER_MODEL` | Sol 6.2 low | 只需判断续聊、停止或新话题，检查 15 秒内能否返回有效 JSON |
| 主控、只读主控 | `OPENCODE_DEFAULT_MODEL` | Sol 6.2 medium | 侧重工具调度、追问和合并结果 |
| 只读检索 | `OPENCODE_EXPLORE_MODEL` | DeepSeek V4.1 Flash max | 看代码库问答和长上下文表现 |
| 工程与运维执行 | `OPENCODE_GENERAL_MODEL` | Sol 6.2 xhigh | 看代码修改和终端任务的完成质量 |
| 上游失败后重试一次 | `OPENCODE_FALLBACK_MODEL` | DeepSeek V4.1 Flash max | 保证能调用工具，优先选独立上游 |

按 [Artificial Analysis 单任务成本](https://artificialanalysis.ai/models/comparisons/gpt-6-3-astra-vs-gpt-6-2-sol)比较同一评测的相邻档位。Sol medium 和 xhigh 在 AutomationBench-AA 上分别为 70.3% 和 70.6%，综合评测每任务分别为 $0.41 和 $0.65，因此主控用 medium。新模型只需复测受影响的角色。另查[代码库问答](https://artificialanalysis.ai/agents/coding-agents/comparisons/codex-vs-deepseek-harness)，再用实际任务核对延迟、重试和费用。一次微信任务可调用模型多次，基准价格不能直接换算为账单。

```bash
node scripts/sync-models.mjs          # 预览变更的变量名
node scripts/sync-models.mjs --apply  # 备份并更新 ~/.wechat-opencode-bot/env
```

确认任务队列空闲后，按[重载和验证](docs/DEPLOY.md#reload-model-routing)依次重启专用 OpenCode 服务和 Bot，检查分类与两个子任务。同步命令本身不会重启进程。只换模型无需重新构建或编辑 `current/`。保留配置中的 `OPENCODE_CONFIG_CONTENT`，让两个主控都引用同一个默认模型。已有自定义值时按[合并说明](docs/PROVIDERS.md#switch-the-bots-models)处理。

要使用这套分工，先检查 `/model` 和 `/bots`。聊天选过模型时可用 `/model default` 清除覆盖。给单个 bot 写死 `model` 也会跳过角色分工。`config.env` 里的旧 `model` 字段不参与路由。

### 状态与保留

除非写了完整路径，下列路径都在数据目录（`OWB_DATA_DIR`，默认 `~/.wechat-opencode-bot`）下。

| 内容 | 位置 | 保留 |
|---|---|---|
| 任务、待发队列、定时任务、每个聊天的设置 | `state.db`：`tasks`、`task_sessions`、`pending_notices`、`routines`、`users` | 打开时执行迁移（`PRAGMA user_version`，只做增量变更） |
| `state.db` 的备份 | `backups/state-<time>.db` | 启动时若最新备份已超过一天就新建一份；保留 7 份 |
| OpenCode 会话 | OpenCode 服务 | 在其中运行过的最后一个任务结束 7 天后经它的 API 删除，始终保留最新 300 个任务的会话；启动时和每天检查一次 |
| 记忆 | 你的 agentmemory 引擎（`AGENTMEMORY_URL`），与你的其他 agent 共用 | 由引擎保存。prompt 展示最相关的 8 条，每条截到 600 字；每个任务最多保存或更新 5 条、每条 600 字，带概念标签 `wechat-opencode-bot`。`--simulate` 只读不写。bot 不再读取数据目录下的 `memory/` |
| 图片 | `attachments/<task>/` | 24 小时；图片任务之后 10 分钟内的文字任务会复用这些图片 |
| 日志 | `~/.wechat-opencode-bot/logs/` | 每天一个文件，保留 3 个 |

### 权限

OpenCode 请求审批时，守护进程按 `config.env` 里的模式处理。每次请求都会重新读取模式，所以 `/permission` 对正在运行的任务也生效：`default` 把每个请求发到微信，`acceptEdits` 自动批准编辑、其余发到微信，`plan` 全部拒绝，`auto` 全部批准（危险）。

- 请求会标明所属任务：`🔐 任务 #N（bot）请求权限：…`。回复 `y`（`yes`、`ok`、`是`、`允许`、`同意`）或 `n`（`no`、`否`、`拒绝`）。120 秒内没有回复即拒绝。
- 每个账号的请求排成一个队列，每次回答都给最早的那个。第 4 个等待中的请求会被直接拒绝。超时后 15 秒内发出的 `y`/`n` 不会用到下一个请求上。
- 哪些操作需要审批由你的 OpenCode 权限配置决定。`WECHAT_ALLOWED_IDS` 里的任何人都能通过 `wechat-general` 在本机执行命令，所以名单里只放你自己。

### 仓库结构

| 路径 | 内容 |
|---|---|
| `src/` | 守护进程：`main.ts`（CLI、收消息）、`task-router.ts`（消息属于哪个未结束的任务）、`orchestrator.ts`（prompt、执行、结果）、`opencode/`（HTTP 客户端、watchdog）、`tasks/`（`state.db`、槽位与 worktree）、`wechat/`（iLink 客户端）、`commands/`、`tests/` |
| `config/agents/` | 四个 agent 的提示词，见 [config/agents/README.md](config/agents/README.md) |
| `plugin/` | `wechat-bridge.js`：给两个 orchestrator 加上 `wechat_report` 和 `wechat_reply` 的 OpenCode 服务端插件 |
| `config/launchd/` | server、daemon、watchdog 三个 launchd 模板，分别经 `run-server.sh`、`run-bot.sh`、`scripts/watchdog.sh` 启动 |
| `scripts/` | `release.sh`、`deploy.sh`、`rollback.sh`、`healthcheck.sh`、`install-agents.sh`、`install-launchd.sh` |
| `docs/` | [DEPLOY.md](docs/DEPLOY.md) 和设计文档 |

## 使用

### 环境要求

- Node.js 26，即 CI 使用的版本（`node:sqlite` 至少需要 22.13）。只有 launchd 任务需要 macOS。
- OpenCode 2（`npm install -g @opencode/cli`，不是 OpenCode 1 的 `opencode-ai`），并为要用的模型配置好 provider。
- 一个用于扫码绑定的微信号；setup 会把 iLink bot token 存到 `~/.wechat-opencode-bot/accounts/`。

### 安装与设置

1. `git clone <repo> wechat-opencode-bot && cd wechat-opencode-bot && npm ci && npm run build`
2. `npm run setup`：用微信扫码，再输入基础目录（`config.env` 里的 `workingDirectory`）；项目和 `/cwd` 都必须在它里面。
3. [按角色选择模型](#换模型与重载)，将配置中的 `oneapi*` 替换为服务可用的 provider。[接入示例](docs/PROVIDERS.md)涵盖 Anthropic、OpenAI、Ollama 和自建网关。
4. 本机设置放入 `~/.wechat-opencode-bot/env`，权限设为 `600`。使用上面的同步命令或手动合并配置。
5. `scripts/install-agents.sh --apply` 把 agent 提示词链接到 `~/.config/opencode/agents/`，把桥接插件链接到 `~/.config/opencode/plugins/`；不带 `--apply` 时只列出改动。没有这个插件，任务都给不出回复；`/doctor` 会检查它。然后用它打印的命令 reload OpenCode，或者重启服务。

`accounts/`、`config.env`（`workingDirectory`、`permissionMode`）和 `logs/` 始终在 `~/.wechat-opencode-bot/`；其余内容，包括 `env`、`bots.json` 和 `projects.json`，都在数据目录。

### 运行

| 命令 | 作用 |
|---|---|
| `node dist/main.js --daemon` | 前台运行 bot。它持有 `daemon.lock`，第二个实例会打印 `already running (pid N)` 并退出 |
| `node dist/main.js --simulate "列出工作目录"` | 像收到一条微信消息那样执行一个任务，并打印回复。需要服务已在运行，使用账号 `simulate`，所有权限请求一律拒绝，只读记忆、不保存 |
| `node dist/main.js --status` | 守护进程的 pid 和 `/status` 报告（不含熔断） |
| `node dist/main.js --tasks [n]` | 最近 n 个任务 |
| `node dist/main.js --notify "<text>"` | 给聊天发一条消息。退出码 2（`no_context_token`）或 3（`send_failed`）表示它留在待发队列里 |
| `node dist/main.js --session <id\|标题>` | 只读：打印一个会话的最后一条助手文本，以及它每个子会话的标题和最后文本，最多 20000 字。什么都没找到时退出码为 1。编排器的子 agent 用它回顾早先的任务 |

在源码目录里，每次改动后都要先 `npm run build`，再使用这些命令。

常驻运行的 bot 改用 release。CI 构建每次推送到 `main` 的提交，把 `dist/` 和记录提交哈希的 `BUILD_COMMIT` 文件作为 artifact `wechat-opencode-bot-build-<commit>` 上传。`scripts/release.sh <tag> <artifact-dir>` 把已提交的 HEAD 和这个 artifact 的 `dist/` 打包，只在 `BUILD_COMMIT` 等于 HEAD 的哈希时才打包，不编译也不跑测试。artifact 要取自该提交推送到 `main` 后成功的那次 CI 运行：pull request 的运行构建的是 GitHub 临时生成的合并提交，所以 `release.sh` 会拒绝它的 artifact。`scripts/deploy.sh` 把 release 安装为 `releases/<tag>`，并让 `current` 符号链接指向它；launchd 经 `run-bot.sh` 运行 `node current/dist/main.js --daemon`。`run-bot.sh` 和 `run-server.sh` 会 `cd` 到写死的目录，先改好它们，再按 [docs/DEPLOY.md](docs/DEPLOY.md#release) 操作。部署之后重新执行 `scripts/install-agents.sh --apply`，让 agent 链接跟随 `current/`。

### 命令

| 命令 | 作用 |
|---|---|
| `/help` | 显示帮助 |
| `/status` | 工作目录、项目、bot、模型、权限模式、运行中和排队的任务、记忆来源；以及 24 小时结果、token 用量、已打开的熔断、待补发数量和消息令牌的时效 |
| `/tasks [n]` | 最近 n 个任务（默认 5 个，最多 20 个），有记录时附带 token 用量；达到 `OWB_TASK_WARN_TOKENS` 的任务标 ⚠️ |
| `/session <id\|标题>` | 直接读这台 OpenCode 上的会话：原样返回它最后一条助手文本（超过 20000 字截断）；标题匹配多个时列出最多 5 个 id |
| `/stop` | 停止所有槽位中正在运行的任务，并拒绝等待中的权限请求；`/stop all` 同时取消队列 |
| `/cancel <编号>` | 取消一个排队中的任务 |
| `/steer [#编号] <内容>` | 把一条修正交给运行中的任务，由它在下一个步骤送进会话。已经在给出回复的任务不再接收 |
| `/cwd [path]` | 查看或设置聊天的工作目录，须在基础目录内 |
| `/ls` | 列出工作目录（最多 100 项） |
| `/projects [add\|rm] …` | 列出项目，或 `add <id> [目录]` / `rm <id\|别名>` |
| `/bots` | 列出 bot：id、别名、回复前缀、model、是否默认 |
| `/model [model]` | 查看或设置之后任务的模型，覆盖所有 bot：`provider/model[#variant]` 或只写 id；`/model default` 恢复各 bot 自己的 model |
| `/models` | 列出服务上的模型 |
| `/doctor` | 自检：OpenCode、agent、桥接插件、事件流、消息令牌、待补发、数据库、agentmemory、备用模型、熔断、定时任务和运行时长 |
| `/panic` | 停止并取消所有任务、拒绝等待中的审批、切到 `plan`、停用所有定时任务 |
| `/permission [mode]` | 查看或设置 `default`、`acceptEdits`、`plan` 或 `auto` |
| `/routine …` | 列出定时任务，或对某一个执行 `add`、`rm`、`on`、`off`、`run` |
| `/version`、`/v` | 显示版本 |

其他 `/word` 形式的输入会得到 `未知命令`；命令从不变成任务。

### 指定 bot 和项目

| 你发送 | 执行方式 |
|---|---|
| `@research @myproj 看下发布流程` | 由 `research` 使用只读 orchestrator 执行，项目是 `myproj` |
| `@eng 修一下 myproj 的构建脚本` | 由 `eng` 执行，项目是 `myproj`，因为消息里提到了它 |
| `@base 列出所有仓库` | 由默认 bot 在聊天的工作目录执行 |
| `新话题：今天天气怎么样` | 由默认 bot 执行，不指定项目；不沿用上一个任务的 bot 和项目 |

### 定时任务

`/routine add 早报 daily09:00 汇总昨天的工作` 会在每天 09:00 把这段 prompt 作为普通任务排队。时间格式有 `dailyHH:MM`（Asia/Shanghai，固定 UTC+8）、`everyNm` 和 `everyNh`（5 分钟到 24 小时）。

- prompt 在添加时像普通消息一样分派，所以可以带 `@bot` 和 `@project`；之后两者固定不变。若项目后来被移动或移除，下一次任务会回退到基础工作区并记录一条警告。
- 同一个定时任务不会同时跑两个任务：到点时如果它的上一个任务还在排队或运行，这次就跳过。
- 停机期间到期的定时任务会补跑一次，之后按原计划执行；其余错过的执行直接丢弃。
- 结果经待发队列发送，所以没有较新的消息令牌时，会等你的下一条消息。

### 环境变量

每个 `node dist/main.js` 命令都会加载数据目录里的 `env`，环境里已有的变量优先。`OWB_DATA_DIR` 必须直接在环境里设置。数值型的 `OWB_*` 和 `*_TIMEOUT_MS` 变量取 `0` 或非数字时使用默认值；`OWB_PROGRESS_MAX` 例外，取 `0` 时不发任何进度通知。

| 变量 | 默认值 | 含义 |
|---|---|---|
| `OPENCODE_URL` | `http://127.0.0.1:4096` | OpenCode 服务地址 |
| `OPENCODE_PORT` | `4096` | 没有服务响应时，守护进程自行启动的服务所用端口 |
| `OPENCODE_SERVER_PASSWORD` | 空 | 服务密码，以用户 `opencode` 的 Basic auth 发送 |
| `WECHAT_ALLOWED_IDS` | 绑定的账号 | bot 接收消息的微信用户 id，逗号分隔 |
| `OPENCODE_ROUTER_MODEL` | 内置 Flash 用 `#low`，否则沿用 `OPENCODE_DEFAULT_MODEL` | 仅用于判断消息属于哪个任务 |
| `OPENCODE_GENERAL_MODEL` | 未设 | `wechat-general` 实现任务使用的较强模型，格式为服务端支持的 `provider/model[#variant]` |
| `OPENCODE_EXPLORE_MODEL` | `OPENCODE_DEFAULT_MODEL` | 普通任务里 `wechat-explore` 只读子任务固定的模型 |
| `OPENCODE_DEFAULT_MODEL` | `oneapi/DeepSeek-V4.1-Flash` | 与两个主控实际生效的模型保持一致 |
| `OPENCODE_CONFIG_CONTENT` | 空 | 可选配置通过它将专用服务上的两个主控绑定到 `OPENCODE_DEFAULT_MODEL` |
| `OPENCODE_FALLBACK_MODEL` | 无 | 上游失败后那一次重试使用的模型，即使与主模型在同一个 provider 上。只在服务器列出它时使用；启动时、`/doctor` 和每次使用前都会核对。未设置：不重试 |
| `OPENCODE_FIRST_RESPONSE_TIMEOUT_MS`、`OPENCODE_STALL_TIMEOUT_MS` | `120000`、`180000` | 首次输出前、两次进展之间允许的沉默时长（事件流上的流式输出算作进展） |
| `OWB_BREAKER_THRESHOLD`、`OWB_BREAKER_COOLDOWN_MS` | `3`、`600000` | 打开熔断所需的连续上游失败次数，以及首次冷却时长 |
| `OWB_FAILURE_ALERT_COUNT`、`OWB_FAILURE_ALERT_WINDOW_MS`、`OWB_FAILURE_ALERT_COOLDOWN_MS` | `3`、`1800000`、`1800000` | 窗口内触发告警的失败任务数、窗口长度、告警后的静默时长 |
| `OWB_ALERT_WEBHOOK` | 空 | watchdog 的每条告警也以纯文本 POST 到这个 URL，例如 ntfy 主题或 Slack 代理 |
| `OWB_ALERT_PING_URL` | 空 | watchdog 每次运行结果健康时 GET 这个 URL，供外部的 dead-man's switch（如 healthchecks.io）在收不到 ping 时告警 |
| `OWB_MAX_TASKS` | `3` | 每个账号的普通并发槽位，另留一个给续接任务 |
| `OWB_SESSION_TTL_DAYS`、`OWB_SESSION_KEEP` | `7`、`300` | 会话保留：天数，以及最近多少个已完成任务保留它们的全部会话 |
| `OWB_PROGRESS_ENABLED` | 空 | 取 `true` 时开启诊断用的进度通知，其他值都不开启。过程说明不受它影响 |
| `OWB_PROGRESS_FIRST_MS`、`OWB_PROGRESS_MIN_GAP_MS`、`OWB_PROGRESS_EVERY_MS`、`OWB_PROGRESS_MAX` | `20000`、`90000`、`300000`、`4` | 进度通知（需 `OWB_PROGRESS_ENABLED=true`）：首条时间、最小间隔、常规间隔、每个任务的上限；`OWB_PROGRESS_MAX=0` 时一条都不发 |
| `OWB_TASK_WARN_TOKENS` | `500000` | 输入 token（含缓存）达到这个数的任务会记一条警告日志，并在 `/tasks` 里标 ⚠️ |
| `OWB_ASR_URL`、`OWB_ASR_MODEL`、`OWB_ASR_API_KEY` | 空、`whisper-1`、空 | 语音没有微信自带转写时使用的 OpenAI 兼容转写接口；SILK 会先解码为 WAV |
| `AGENTMEMORY_URL` | `http://127.0.0.1:3111` | agentmemory 引擎。没有 secret 的引擎要设置它 |
| `AGENTMEMORY_SECRET` | `~/.agentmemory/secret` 的内容 | 引擎的 bearer token。它和 `AGENTMEMORY_URL` 都没有时记忆关闭，`/doctor` 会提示 |
| `OWB_DATA_DIR` | `~/.wechat-opencode-bot` | 数据目录 |
| `OWB_LOG_LEVEL` | `info` | `debug`、`info`、`warn` 或 `error` |

### 排障

| 现象 | 原因与处理 |
|---|---|
| `already running (pid N)` | 另一个守护进程持有 `daemon.lock`；`node dist/main.js --status` 会显示它的 pid、启动时间和入口。进程已不存在、或早于上次开机的锁会被接管 |
| `OpenCode 未安装…` 或 `OpenCode 服务启动失败或超时…` | `OPENCODE_URL` 上没有服务响应，守护进程也没能在 120 秒内启动 `opencode serve`。检查 `PATH` 里有没有 `opencode`，以及 `OPENCODE_PORT` 和 `OPENCODE_SERVER_PASSWORD` |
| 结果不再送达；`/status` 显示 `📮 待补发` | 发送需要较新的 `context_token`。给 bot 随便发一条消息；待发队列过了退避时间就会重试 |
| 任务一开始就用备用模型；`/status` 的 `🧯 熔断` 列出了某个网关 | 该网关的熔断会保持打开，直到显示的剩余分钟数走完。`~/.wechat-opencode-bot/logs/` 里每条 `Task finished` 日志都有 `model`、`attempts`、`fallback` 和 `errorKind`；`OWB_LOG_LEVEL=debug` 会记录更多 |
| bot 在运行，但不再回复 | launchd 上的 watchdog（`scripts/watchdog.sh`）会在约 10 分钟内重启不再写心跳的守护进程，并把重启记在 `~/.wechat-opencode-bot/logs/watchdog.log`，见 [Watchdog](docs/DEPLOY.md#watchdog)。它发现不了微信会话过期：见下一行 |
| 守护进程输出 `⚠️ 微信会话已过期，请重新运行 setup 扫码绑定` | iLink 会话已过期。重新运行 `npm run setup` |

## License

MIT，见 [LICENSE](LICENSE)。基于 [zsxink/wechat-opencode-bot](https://github.com/zsxink/wechat-opencode-bot)。

更多：[贡献指南](CONTRIBUTING.md) · [安全](SECURITY.md) · [Provider 与模型](docs/PROVIDERS.md) · [部署与回滚](docs/DEPLOY.md)
