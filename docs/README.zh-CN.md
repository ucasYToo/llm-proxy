# claude-proxy

**简体中文** · [English](https://github.com/ucasYToo/llm-proxy/blob/v3.2.1/README.md)

一个面向 Claude Code、并兼容 Codex 日志采集的本地代理、Dashboard 和远程控制工具。

它主要解决中文互联网环境里的几个实际问题：多上游模型代理、Claude Code hook 可视化、费用统计、多渠道通知，以及从 Web、飞书、Lark 和微信远程继续或新建本机 Claude Code 对话。

当前版本 **3.2.1** · [更新说明](https://github.com/ucasYToo/llm-proxy/blob/v3.2.1/CHANGELOG.md)

> Lark 和微信已通过模拟协议测试，尚未用真实账号联调。微信仅支持扫码本人私聊文本，不支持群聊、文件或交互卡片。

> **想在一个地方回看多个 Agent 的工作？** 试试我们的新项目 [Pasa](https://github.com/ucasYToo/pasa/blob/main/README.zh-CN.md)。为 Claude Code、Codex 或 DeepSeek Harness 开启本地观察后，你照常在各个仓库里工作，就能在 Pasa Club 统一查看新会话和运行轨迹。由 Pasa 派发的任务还能一路看到主助手派活、Worker 执行、影子复核和最终交付。
>
> 运行 `npx --yes pasa-cli --demo` 可先体验示例任务。两个项目独立运行，Pasa 不会自动导入本工具的历史日志。

## 适合谁

- 你在本机使用 Claude Code，但希望通过不同模型服务或中转服务访问模型。
- 你想看清 Claude Code 每次请求、工具调用、hook 事件、会话耗时和费用。
- 你希望在飞书里像聊天一样远程丢任务给本机 Claude Code，并在飞书里看到进度和最终回复。
- 你需要在公司网络、家里机器、Tailscale、内网穿透等场景下远程控制自己的开发环境。

如果你只是正常使用官方 Claude Code，并且不需要飞书、代理、费用统计或远程桥接，这个工具可能不是必需品。

## 主要功能

- **Claude Code 代理**：把 Claude Code API 请求转发到你配置的上游服务。
- **多通道路由**：不同项目目录可以路由到不同目标模型或不同代理通道。
- **Dashboard**：查看请求日志、SSE 流、hook 事件、会话、项目和费用统计。
- **Codex Dashboard**：使用与主 Dashboard 一致的项目卡片、Session 导航、实时事件筛选和详情面板，查看 Codex 用户消息、助手最终回复、工具 hooks，以及手动开启的本地 Rollout Trace 原文；保留 Codex 主题色和独立 SQLite，不接入远程对话。
- **Hook 管理**：一键写入 Claude Code hooks，捕获 SessionStart、工具调用、Stop 等事件。
- **配置备份**：从 Dashboard 或 CLI 导出脱敏配置，并安全回导目标、通道、通知和 Remote Bridge 设置。
- **远程对话**：从 Dashboard、飞书、Lark 或微信继续已有 Claude Code 会话，或按项目新建远程任务。
- **进度卡片**：飞书和 Lark 的每条远程任务消息对应一张紧凑进度卡片，执行中更新卡片，最终答案用普通聊天文本发回。
- **通知**：支持 macOS、钉钉、飞书、Lark 和微信。飞书、Lark 和微信可以直接引用完成通知续接会话。
- **macOS 状态栏**：显示当前活动和当天费用，支持防休眠。
- **SQLite 存储**：日志、费用、hook、远程线程和进度卡片都落在本地数据库。

## 安装

SuperAgent 0.3.0 随工具提供。使用该功能需要 Node.js 22.16 或更高版本。

```bash
npm install -g llm-proxy-view
```

本地开发：

```bash
npm install
npm run build
node bin/cli.js --help
```

## 快速开始

```bash
# 启动服务和 Dashboard，默认 http://localhost:1998
claude-proxy start --ui

# 安装 Claude Code hooks，让会话和工具调用进入 Dashboard
claude-proxy hook install --port 1998

# 打开 Dashboard，添加上游目标，然后点击“接入代理”
```

常用命令：

```bash
claude-proxy start --port 1998 --host localhost --ui
claude-proxy config list
claude-proxy logs --limit 20
claude-proxy hook status
claude-proxy channel status
```

后台日志写入 `~/.claude-proxy/server.log`。排查问题时，启动服务可加 `--verbose` 记录每次请求，或用 `--foreground --verbose` 在当前终端查看详细日志。改用前台调试前先停止原实例，沿用原端口，避免多个实例重复连接同一批机器人。

## 语言

控制台首次打开时跟随浏览器语言，中文环境显示简体中文，其他环境显示英文。用侧边栏或状态栏面板的语言按钮切换，浏览器会记住选择。切换会重新加载页面，请先保存编辑内容。CLI 和服务端通知依次读取 `LLM_PROXY_LANG`、`LC_ALL`、`LC_MESSAGES` 和 `LANG`。例如 `LLM_PROXY_LANG=en claude-proxy --help`，启动服务前可设为 `zh-CN` 或 `en`。macOS 原生菜单与 VS Code 跟随各自系统语言。会话原文、自定义名称、外部错误及独立打包的 SuperAgent 工作台保留原语言。

## 后台服务、会话自启动与更新

`claude-proxy start` 默认在后台启动。服务就绪后命令返回，关闭终端后仍可使用 Dashboard。重复启动会复用同一端口上正在运行的服务。`--background` 可显式选择后台模式。需要由 systemd 或容器托管时，使用 `claude-proxy start --foreground`。

执行 `claude-proxy hook install --port 1998` 后，新开的 Claude 会话会在 SessionStart 时启动本机服务并上报该事件。已有安装可用同一命令修复。安装器逐条保留用户自己的 hooks，并遵守 `CLAUDE_CONFIG_DIR`。在「配置 → 本机服务与采集」可以关闭自启动。

侧边栏可以手动检查 npm 稳定版，同一配置面板可以关闭每日检查。macOS 和 Linux 上，通过 npm 全局安装并由本工具在后台启动的服务支持点击更新。等待远程任务结束后再更新。服务会校验新 CLI 和 SQLite、备份 Claude 数据库，再按原端口重启。升级出错时查看 `server.log` 中的恢复命令，重新安装旧版本，然后运行 `claude-proxy start --background`。升级前的 Claude 数据库快照位于 `~/.claude-proxy/logs.before-update-*.db`。

## Claude 直连时采集请求

使用支持 `index.jsonl` 的 Claude Code（v2.1.274 起），可以在模型直连时查看日志、token 和费用。到「配置 → 本机服务与采集」开启文件采集，再新开 Claude 会话。完整会话历史和工具结果会短暂写入专用目录，已完成入库的请求和响应文件会清理。索引保留在目录中。耗时需要单独启用本机 OTLP，并保留用户已有的遥测配置。没有观测到的耗时显示为「—」。[Claude Code 监控文档](https://code.claude.com/docs/en/monitoring-usage#api-response-body-event)

```bash
claude-proxy raw-bodies install
claude-proxy raw-bodies install --timing --port 1998
claude-proxy raw-bodies status
claude-proxy raw-bodies uninstall --timing
claude-proxy raw-bodies uninstall
```

文件来源可在日志页筛选。同一请求同时经过代理时，会按会话和上游标识合并日志及费用。默认采集目录为 `~/.claude-proxy/raw-api-bodies`。

## Dashboard

在 **Dashboard** 或 **Codex** 页点「查找会话」，也可以按 `⌘K` 或 `Ctrl+K`。输入标题、项目路径或会话 ID 的一部分，Claude Code 还支持项目备注。用空格组合关键词，例如 `docs 登录`。用 ↑ ↓ 选择，回车打开对应时间轴，Esc 退出。查找范围限于当前看板已加载的会话摘要。

Claude 和 Codex 概览各自显示最近四个项目，其余项目列在下方。点击日志详情标题栏的 ID 可复制完整值。侧边栏折叠状态会在刷新后保留。

启动时带上 `--ui` 后，Dashboard 会由同一个代理进程提供。

- **配置**：管理上游目标、认证 header、模型映射、通道和项目目录路由。
- **日志**：查看代理请求、响应耗时、token、费用和原始 SSE 输出。
- **Dashboard**：按项目查看 Claude Code 会话、hook 事件和远程对话入口；Hooks 未完整安装或端口已变化时可直接一键修复。
- **Codex**：按项目和 Session 查看 Codex 用户消息、助手最终回复、工具事件与可选 Rollout Trace；交互与主 Dashboard 对齐，数据物理写入独立数据库。
- **分析**：查看费用趋势、模型分布、会话排行和健康状态。
- **状态栏**：配置 macOS 状态栏助手和防休眠行为。

## Codex Dashboard

Codex 看板只采集本地对话日志。若要通过飞书使用 Codex CLI，请在 [SuperAgent 工作区](#在飞书启用-superagent)选择运行引擎。Codex Tab 沿用主 Dashboard 的项目总览、Session 侧栏、事件筛选和详情抽屉，并使用独立的 Codex 主题色。它通过 Codex command hooks 采集用户消息、助手最终回复、工具调用和生命周期事件；需要排查模型原文时，可以手动开启 Codex 本地 Rollout Trace。两种方式都不代理模型请求，也不修改 ChatGPT 登录状态或 API 地址。

Codex Tab 在「消息渠道」内独立配置钉钉、飞书和 Lark 群 Webhook，不会读取或修改 Claude Dashboard 的通知开关与凭证。`Stop`、`SubagentStop` 分别推送任务和子代理完成；配置面板里的 `PermissionRequest` 用于推送 Codex 授权等待事件。

Codex 数据不会写入 Claude 的 `logs.db`，而是单独保存在：

```text
~/.claude-proxy/codex-logs.db
```

先启动服务并安装 Codex command hooks：

```bash
claude-proxy start --ui --port 1998
claude-proxy codex hook install --port 1998
```

安装或更新 hooks 后，需要在 Codex CLI 中运行 `/hooks` 检查并信任配置。Codex 桌面 App 当前不提供 `/hooks` 命令；桌面用户可以打开终端，运行 `codex` 进入 CLI，完成一次 `/hooks` 信任后再回到 App，新建任务或重启 App。之后继续按原方式登录和使用 Codex 即可；日志转发是 fail-open 的，Dashboard 未运行时不会阻塞 Codex。

模型请求原文默认关闭，可在 Codex Tab 点击“开启原文日志”，也可使用：

```bash
claude-proxy codex trace start
claude-proxy codex trace status
claude-proxy codex trace stop
```

开关通过 `CODEX_ROLLOUT_TRACE_ROOT` 控制，所以开启或关闭后都要完全退出并重开 Codex 才会作用到该 Codex 进程。Dashboard 的“结束采集”会立即撤销环境开关；由 Dashboard 开启的采集也会在服务正常退出时自动撤销。Codex 当前没有 SessionEnd hook，不能用一轮回复结束的 `Stop` 事件冒充会话关闭。

原始 bundle 保存在 `~/.claude-proxy/codex-rollout-traces/`，包含请求、响应、工具输入输出和 reasoning。总量上限为 1 GB，Dashboard 每 20 秒检查一次，超限时从最旧的 bundle 开始删除。`codex-logs.db` 只保存 bundle 路径与会话索引，点击事件详情时才读取 Codex 原文件，不复制原文正文。

常用诊断命令：

```bash
claude-proxy codex status
claude-proxy codex hook status
claude-proxy codex hook uninstall
```

## 消息渠道

在本机打开 Claude Dashboard 顶部的 **消息渠道**。请用本机 localhost 或 127.0.0.1 地址管理和测试渠道。非本机配置查询会隐藏凭据，日志和会话仍包含敏感内容，远程访问需另设身份验证。左边选择平台，窄屏用下拉菜单。已启用的 Webhook 只能单向投递；应用机器人和微信账号另有连接状态。测试按钮会实际向对应用户或群发送消息。

| 渠道 | 完成通知 | 直接引用续接 | 独立远程对话 |
| --- | --- | --- | --- |
| 飞书、Lark 群 Webhook | 支持 | — | — |
| 飞书、Lark 自建应用 | 私聊 | 支持 | 通过「远程机器人」配置 |
| 个人微信 iLink | 私聊 | 支持 | 按账号开启 |
| 钉钉、macOS | 群消息、系统通知 | — | — |

### Lark 国际版与飞书

打开对应的 [Lark 开发者后台](https://open.larksuite.com/app) 或 [飞书开放平台](https://open.feishu.cn/app)。如需群通知，在群设置里添加自定义机器人，开启签名校验，在对应平台「通知 → 群 Webhook」中保存完整地址和签名密钥。打开「启用通知」，勾选 `Stop` 或其他需要的事件。Lark 使用 `open.larksuite.com`，飞书使用 `open.feishu.cn`。每个平台的每个事件只通过所选方式投递。

如需引用回复，选择「可回复私聊」，按[私聊绑定步骤](#在飞书私聊续接本地-claude-会话)使用自建应用。需要独立发起任务时，在「Remote Bridge」开启远程对话和「飞书和 Lark 机器人」，再到相应平台的「远程机器人」配置默认项目与允许用户。建议先填自己的用户 ID 再开放应用。普通 Bridge 的空名单允许所有发送者，SuperAgent 空名单只允许私聊查询自己的 open_id。

两者共用[官方 Node SDK](https://github.com/larksuite/node-sdk)。`remoteBridge.feishu.bots[]` 里的每个机器人保留唯一 ID，`platform` 取 `feishu` 或 `lark`，旧版未填按飞书读取。两平台可以同时在线，分别绑定接收者，卡片、回复和文件始终使用接收消息的应用。开发者后台应选择长连接接收 `im.message.receive_v1`、授予收发消息等所需权限，并发布给相应用户。若保存订阅需要在线连接，可先在本机保存机器人配置。

### 微信接入

微信使用腾讯公开的 [iLink 机器人协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)，需要微信客户端和账号具备对应能力。当前支持扫码本人私聊、文本通知和 Claude Code 对话。群聊、交互卡片、文件回传、SuperAgent 和 Codex 暂不支持。

1. 在本机「消息渠道 → 微信」点「扫码连接」，本人扫码并在手机确认，按提示输入验证码。账号只允许扫码绑定的用户。先私聊机器人发一句「你好」，让它取得可用的回复上下文。
2. 勾选「完成通知」并保存。项目路径留空时接收所有已授权项目的通知，指定路径则仅接收该项目。确保已安装 Claude Hooks，并在授权目录完成一轮任务。
3. 在「Remote Bridge」启用远程对话并选择 CLI 模式。引用最新完成通知或最终回复，输入下一步要求。若客户端没有带回引用信息，可另发通知第一行的 `#resume-编号` 加空格和指令。引用仅对原账号、原绑定、原会话与原目录有效，七天内单次使用，旧引用会失效。
4. 需要独立发起任务时，选择已授权的项目路径并开启「发起远程对话」。普通文字继续当前对话，`/new 任务描述` 新建，`/stop` 停止当前独立任务。长文本会分段发送。
5. 每个账号独立保存游标、去重记录与回复上下文。短暂掉线会自动重试，授权过期后需重新扫码并发消息。授权文件只存于本机 `~/.claude-proxy/wechat/`，请勿分享。点「断开连接」可清理本机的账号和授权文件。

## 远程对话

在 Web、飞书、Lark 或微信发消息，本机 Claude Code 会在指定项目目录执行，并把结果送回原渠道。

链路图可以直接打开：[远程对话链路图](https://github.com/ucasYToo/llm-proxy/blob/v3.2.1/docs/remote-bridge-flow.html)

### 在飞书启用 SuperAgent

在助手工作台的「工作区 → 运行引擎」选择 Claude Code 或 Codex CLI。使用 Codex 前，以启动宿主的系统用户执行 `codex login`。宿主默认从 PATH 查找 `codex`，也可在启动前设置 `CLAUDE_PROXY_SUPERAGENT_CODEX_COMMAND` 为可执行文件的绝对路径。

在 `/superagent/` 的「飞书」页查看连接并测试已授权用户的私聊。机器人凭据和授权名单仍在 Remote Bridge 配置。「运行概览」和「后台 Worker」提供当前会话、任务进度与执行事件，「核心记忆」支持浏览文件和查看整理结果。

启用 SuperAgent 后，允许的工作目录会自动生成 `CLAUDE.md`、`SOUL.md`、`memory/`、派工 Skill 与 Worker 说明。已有文件会保留。直接编辑目录内的默认记忆可供项目共用，工作台保存的个人偏好按用户隔离。

在「消息渠道 → 飞书或 Lark → 远程机器人」为机器人选择 **SuperAgent**，填写允许的工作目录并保存。用户私聊机器人即可收到自己的 open_id，管理员将该 ID 填入此机器人的「允许飞书用户」并保存。私聊可以派工、用 `/jobs` 查看任务、用 `/cancel 编号` 取消。进度卡和最终回答回到发起聊天。已授权私聊的原消息会在处理期间显示 `Typing` 表情，需要机器人具备消息表情写入权限。工作台位于 `/superagent/`，也可管理 Worker、定时任务、记忆和 Webhook。机器人默认使用普通 Bridge，每个机器人可独立选择处理器。

### 当前执行链路

2.2.0 默认使用 CLI fallback：

```text
Web / 飞书
  -> llm-proxy /api/remote/send
  -> remote_threads + remote_messages 入库
  -> claude -p --output-format stream-json --verbose --include-partial-messages --include-hook-events
  -> 聚合进度快照
  -> Dashboard SSE + 飞书进度卡片
  -> 最终答案作为普通聊天文本回到飞书/Web
```

`remoteBridge.deliveryMode` 支持三种模式：

- `cli`：默认模式，使用 `claude -p`，当前最稳定。
- `channel`：使用 Claude Code MCP channel 实验能力，需要 Claude Code 本身支持 channels。
- `auto`：优先使用在线 channel instance，没有可用 channel 时回退到 `cli`。

为什么现在默认不是 channel：Claude Code channels 仍是实验能力，而且部分版本会提示 `Channels are not currently available`。为了保证飞书/Web 远程对话先稳定可用，当前发布版把 `claude -p` 作为主路径，channel 代码保留为后续增强路径。

CLI fallback 对每条入站消息只生成一份最终文本回复：如果 Claude 已显式调用 `remote_reply`，该回复会优先，代理不会再转发 CLI 的同轮最终文本。用户请求的文件上传仍会作为独立飞书文件消息发送。

### Dashboard 使用方式

1. 启动 `claude-proxy start --ui`。
2. 打开 Dashboard，进入「消息渠道 → Remote Bridge」。
3. 启用 Remote Bridge。
4. 在项目卡或 session list 中新建远程对话，或继续已有会话；Dashboard 会直接使用当前项目/session 的 cwd。

### 飞书远程 Skill

「消息渠道 → 飞书或 Lark → 远程机器人」会按每个机器人自己的 `defaultCwd` 显示 `feishu-remote` skill 状态，并支持安装、更新和移除。这个 skill 安装在项目目录的 `.claude/skills/feishu-remote/` 下，用来让远程 Claude 在用户要求“把文件发回飞书”时调用本机受保护接口上传文件。

- 安装入口在 Dashboard，不需要用户手动运行 CLI。
- 每个飞书机器人建议绑定独立 `defaultCwd`，skill 也安装在该机器人对应的项目目录。
- 文件回传只允许发送当前远程 thread 项目目录内的普通文件，单文件不超过飞书上传限制 30MB。
- skill 只读取运行时注入的远程上下文和 token；`remoteBridge.authToken` 不会通过普通配置接口返回给浏览器。

### 飞书接入方式

飞书输入使用 **飞书自建应用长连接**，不是旧的飞书自定义机器人 webhook。自定义机器人只能做通知输出，不能作为稳定的消息输入入口。

飞书应用需要具备：

- 接收 `im.message.receive_v1` 事件
- 发送普通文本消息
- 发送交互卡片
- 更新已经发送的交互卡片
- 上传并发送文件消息（如果需要远程 Claude 回传文件）

推荐配置步骤：

1. 在飞书开放平台创建自建应用。
2. 启用机器人能力，打开消息事件订阅。
3. 在「消息渠道 → 飞书 → 远程机器人」添加一个或多个飞书机器人，填入各自的默认项目路径、`appId`、`appSecret`，以及可选的 `encryptKey`、`verificationToken`。
4. 把机器人加入私聊或群聊。
5. 私聊默认继续最近 active thread；群聊里需要 @bot 或回复 bot 消息。

飞书支持的命令：

```text
/help
/status
/status <threadId>
/projects
/threads
/threads <status>
/sessions
/sessions <项目>
/new <项目别名或路径> <prompt>
/continue <threadId> <prompt>
/use <threadId>
/show <threadId>
/stop [threadId]
/use-session <sessionId>
/continue-session <sessionId> <prompt>
同意 <permissionId>
拒绝 <permissionId>
```

命令语义：

- `/status` 除了 Bridge 和当前 thread 状态，还会返回当前用户飞书 ID、完整/短远程对话 ID、当前群或私聊 Chat ID，以及当前消息链 ID，便于排查远程上下文。
- `/projects` 列出 Dashboard 已发现的项目和补充配置目录，项目备注也可以作为 `/new` 的别名。
- `/threads` 查看当前飞书聊天可见的远程对话 thread；它不会泄露其他聊天、其他用户或 Web 创建的 thread。
- `/sessions` 查看本机最近 Claude Code 会话；`/use-session` 会把当前飞书聊天绑定到本地 session，之后普通消息会通过 `claude -p --resume <sessionId>` 继续它。
- `/continue-session` 是一步到位的本地会话继续命令；`sessionId` 支持唯一前缀。
- 普通消息会继续当前飞书聊天最近使用或 `/use`、`/use-session` 绑定的远程对话。

飞书展示规则：

- 每条入站飞书消息创建一张进度卡片。
- 执行中合并并节流更新同一张卡片，避免刷屏和触发飞书频控。
- 卡片展示状态、项目、耗时、最近过程、工具摘要和错误。
- 最终 Claude 回复用普通聊天文本发送，不再塞进卡片里，也不使用飞书话题回复。

### 在飞书私聊续接本地 Claude 会话

1. 在 Claude Dashboard 顶部打开「消息渠道 → 飞书或 Lark → 通知」，选择「可回复私聊」。已有应用机器人可以直接选用。首次接入时在此填写飞书自建应用的 App ID 和 App Secret，应用需启用机器人和消息接收长连接。
2. 点「绑定私聊」，把页面生成的口令私聊发给机器人。收到确认后即启用通知。绑定口令十分钟内有效，只使用一次。
3. 保持飞书通知和 Stop 事件开启。在电脑上完成一轮 Claude 任务后，机器人会在私聊发一条普通文本通知。在这条消息的菜单里点「回复」，输入下一步指令，就能继续原项目里的同一个会话。勾选的 SubagentStop 和 Notification 也会发到同一私聊。原有群通知可在「群 Webhook」中保存切回。

可回复通知使用本机已授权项目和安装的 Claude hooks。通过通知面板新建的机器人只接受绑定和引用通知的回复。

### 可选 MCP Channel

当 Claude Code channels 可用时，可以安装项目级 MCP 配置：

```bash
cd /path/to/project
claude-proxy channel install --scope project --port 1998
claude-proxy channel status
```

注册的 MCP server 名称是 `claude-proxy-remote`，对应 binary 是 `claude-proxy-channel`。

如果你的 Claude Code 版本支持 development channels，可以这样启动：

```bash
claude --dangerously-load-development-channels server:claude-proxy-remote
```

如果 Claude Code 提示 channels 不可用，继续使用默认 `cli` 模式即可。

## 配置文件

持久配置位于：

```text
~/.claude-proxy/config.json
~/.claude-proxy/logs.db
~/.claude-proxy/codex-logs.db
```

常见 `remoteBridge` 配置：

```json
{
  "remoteBridge": {
    "enabled": true,
    "authToken": "local-shared-token",
    "web": {
      "enabled": true,
      "publicBaseUrl": "https://your-dashboard.example"
    },
    "allowedCwds": ["/Users/me/workspace/project"],
    "claudeCommand": "claude",
    "permissionMode": "default",
    "deliveryMode": "cli",
    "feishu": {
      "enabled": true,
      "ingress": "longConnection",
      "bots": [
        {
          "id": "default",
          "platform": "feishu",
          "name": "默认机器人",
          "enabled": true,
          "defaultCwd": "/Users/me/workspace/project",
          "appId": "...",
          "appSecret": "...",
          "encryptKey": "...",
          "verificationToken": "...",
          "allowedUserIds": ["ou_your_open_id"]
        }
      ],
      "progressCard": {
        "enabled": true,
        "showToolEvents": true
      }
    }
  }
}
```

安全建议：

- 不要把 Dashboard 裸露到公网；需要远程访问时使用带鉴权的反向代理、Tailscale 或隧道。
- `remoteBridge.authToken` 用于 channel/internal remote API，不会通过普通配置接口暴露给浏览器。
- Remote Bridge 可启动 Dashboard 已发现项目，以及 `allowedCwds` 和各 `feishu.bots[].defaultCwd` 中补充的目录；不要把 Dashboard 裸露给不可信用户。
- 每个 `feishu.bots[]` 建议绑定自己的 `defaultCwd`，实现“一个飞书机器人对应一个项目目录”。
- 群聊场景建议给每个 `feishu.bots[]` 配置 `allowedUserIds`，避免任意群成员触发本机 Claude Code。

## Hook 管理

```bash
claude-proxy hook install --port 1998
claude-proxy hook status
claude-proxy hook uninstall
```

当前管理的 hook 事件：

```text
SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / PostToolUseFailure /
StopFailure / PermissionDenied / Notification / SubagentStart / SubagentStop /
Stop / SessionEnd
```

Dashboard 会检查全部受管事件是否指向当前服务端口；未安装、安装不完整或端口变化时，可以直接点击“安装 Hooks”。

## 配置备份与恢复

配置页右上角可以直接导出或导入 JSON，也可以使用 CLI：

```bash
claude-proxy config export --output ./llm-proxy-config.json
claude-proxy config import --file ./llm-proxy-config.json
```

导出文件不会包含目标认证值、敏感 Header、通知 webhook 凭证、Remote Bridge token、飞书与 Lark 机器人密钥、私聊绑定或微信账号。回导到同一台机器时，只会在 target ID 与 URL、bot ID、平台与 appId 都一致时保留本机已有凭证；复制到其他机器后，需要重新填写这些凭证。导入会拒绝字段类型错误、重复 ID 或引用不存在 target/channel 的配置。

从 Dashboard 导入会立即重启飞书和 Lark 的连接；服务运行期间若改用 CLI 导入，请重启 `claude-proxy` 以应用长连接配置。

## 上游目标和通道路由

```bash
claude-proxy config list
claude-proxy config add --name "OpenAI" \
  --url "https://api.openai.com/v1" \
  --headers '{"Authorization":"Bearer sk-xxx"}' \
  --anthropic-model "claude-opus-4-7"
claude-proxy config set-active --name "OpenAI"
claude-proxy config delete --name "OpenAI"

claude-proxy config channel list
claude-proxy config channel add --name "default"
claude-proxy config channel set-active --channel <channelId> --target <targetName>
claude-proxy config channel add-cwd-route --channel <channelId> --cwd <path> --target <targetName>
claude-proxy config channel remove-cwd-route --channel <channelId> --cwd <path>
```

## API 概览

常用 Dashboard/API：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/api/query?type=config` | 当前配置 |
| GET | `/api/query?type=logs` | 代理请求日志 |
| GET | `/api/query?type=hooks` | Claude Code hook 事件 |
| GET | `/api/query?type=hook-status` | Claude Code Hooks 完整状态 |
| GET | `/api/query?type=sessions` | 最近会话 |
| GET | `/api/query?type=remote-threads` | 远程对话 thread |
| GET | `/api/query?type=remote-messages` | 远程消息 |
| GET | `/api/query?type=remote-instances` | 远程 channel instance |
| GET | `/api/events` | Dashboard SSE |
| POST | `/api/hooks/:event` | Claude Code hook 回调 |
| POST | `/api/set` | 修改配置 |
| GET | `/api/config/export` | 导出脱敏配置 |
| POST | `/api/config/import` | 校验并导入配置 |
| POST | `/api/remote/send` | Web 远程发送 |
| POST | `/api/remote/permission` | Web/飞书权限审批 |
| ALL | `/:channelId?/proxy/*` | 上游代理请求 |

内部 channel API：

| 方法 | 路径 |
| --- | --- |
| POST | `/api/remote/channel/register` |
| GET | `/api/remote/channel/events` |
| POST | `/api/remote/channel/reply` |
| POST | `/api/remote/channel/delivery` |
| POST | `/api/remote/channel/permission-request` |
| POST | `/api/remote/channel/heartbeat` |
| POST | `/api/remote/channel/offline` |

## 本地数据

运行时数据都在 `~/.claude-proxy/`：

```text
~/.claude-proxy/
├── config.json   # 上游、通道、通知、remoteBridge
└── logs.db       # 日志、hooks、费用、远程 thread/message/card
```

SQLite 表包含 `logs`、`hooks`、`cost_records`、`session_cwds`、`projects`、`remote_threads`、`remote_messages`、`remote_channel_instances`、`remote_permissions`、`remote_message_cards`。

## 开发

```bash
npm install
npm run dev          # 后端开发模式
npm run dev:ui       # Vite UI 开发服务
npm test             # Jest
npm run build        # TypeScript + UI + macOS 状态栏（可用时）
npm run build:statusbar
```

发布前常用检查：

```bash
npx tsc --noEmit
npm test -- --runInBand
npx vite build
```

## 技术栈

- Node.js + TypeScript
- Express
- better-sqlite3
- Commander.js
- React + Vite
- 飞书开放平台 SDK
- Model Context Protocol SDK
- macOS Swift 状态栏助手

## License

MIT
