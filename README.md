# llm-proxy-view

**English** · [简体中文](https://github.com/ucasYToo/llm-proxy/blob/v3.2.1/docs/README.zh-CN.md)

`llm-proxy-view` provides the `claude-proxy` CLI, a local Claude Code proxy and a dashboard for requests, sessions, hooks and costs. Use Feishu, Lark or WeChat to receive a completion notice and reply to continue work on your computer. The separate Codex dashboard reads hooks and optional local traces.

**Version 3.2.1** · [Release notes](https://github.com/ucasYToo/llm-proxy/blob/v3.2.1/CHANGELOG.md)

> Lark and WeChat passed simulated protocol tests. Live accounts have not been tested. WeChat supports private text messages from the QR owner only. Group chats, file transfers and interactive cards are unsupported.

## Start locally

Use Node.js 22.16 or newer for the bundled SuperAgent. Install Claude Code, sign in and verify that `claude` runs in a project before enabling remote execution.

```bash
npm install -g llm-proxy-view
claude-proxy start --ui --port 1998
claude-proxy hook install --port 1998
claude-proxy hook status
```

To build from source, run `npm ci` and `npm run build`, then substitute `node bin/cli.js` for `claude-proxy` in these commands. Open [the dashboard](http://localhost:1998/) and start a new Claude Code session. The command returns when the background service is ready. Logs go to `~/.claude-proxy/server.log`. For foreground debugging, stop the existing instance first, then start on the same port with `--foreground --verbose --no-statusbar`. Running two instances with the same configuration can connect the same bots twice.

The browser selects Simplified Chinese for a Chinese locale and English otherwise. Use **English / 简体中文** in the sidebar or the language control in the menu bar panel to change it. This reloads the page and remembers the choice on this origin. Save edits first. The CLI and the service use `LLM_PROXY_LANG`, then `LC_ALL`, `LC_MESSAGES` and `LANG`. Run `LLM_PROXY_LANG=en claude-proxy --help` to see the English CLI help. Set the environment before starting the service to select outgoing notification text. The macOS menu and VS Code commands use their host language. Session text, user names, external diagnostics and the separately packaged SuperAgent workspace retain their original language.

Keep the service on loopback. Protect any remote dashboard access with an authenticated gateway. Requests, logs and configuration can contain private data. Pairing, channel settings and test sends require the local dashboard. Remote configuration reads hide credentials. Session history and logs still need access protection.

## Connect a messaging channel

Open **Dashboard → Messaging Channels**. Choose a service on the left or use the selector on a narrow screen. Connection status applies to application bots and accounts. An enabled webhook has no persistent connection. Test messages go to the actual recipient.

| Channel | Completion alerts | Reply to resume | Start new tasks |
| --- | --- | --- | --- |
| Feishu / Lark group webhook | Yes | — | — |
| Feishu / Lark custom app | Private chat | Native Reply | Remote bot only |
| Personal WeChat via iLink | Private chat | Native quote or one-time reference | Opt in per account |
| DingTalk / macOS | Webhook / desktop | — | — |

For remote tasks, enable **Remote Bridge**, keep CLI delivery and choose the permitted projects. The bridge accepts dashboard projects, configured `allowedCwds` and bot project directories. Keep the normal Claude permission policy. A directory grants real access to files and commands in the local account. Use the smallest possible allowlist.

### Feishu and Lark

1. Use the matching [Feishu](https://open.feishu.cn/app) or [Lark](https://open.larksuite.com/app) developer console. Create a custom app with a bot, grant the necessary receive/send permissions, subscribe to `im.message.receive_v1` over a persistent connection and make the app available to your user. Some tenants require a running connection before saving the subscription. Save the bot locally first in that case. Grant card updates, file upload or reaction permissions only for features you use.
2. For completion alerts, select the platform, open **Notifications**, choose **Replyable DM** and select an existing app bot or enter its App ID and App Secret. Click **Pair direct messages**. Send the single-use command to that bot in a private chat within ten minutes. Enable **Stop** and complete a local task. Use the chat client's own **Reply** on the plain-text notice or subsequent final answer. This retains the bot, application, sender, chat, session and working directory. No card callback is required.
3. For ordinary remote conversations, also enable **Feishu and Lark bots** in Remote Bridge. Open the platform’s **Remote bots** and configure each bot, default project and authorized user IDs. A regular Bridge bot with an empty list accepts all senders. Restrict it before making the app available. A notification-only bot only handles pairing and replies to notices.
4. Try `/help`, `/status`, `/projects`, `/threads` and `/sessions`. Use `/new <project> <task>` to start work, `/continue <threadId> <task>` to continue a thread or `/continue-session <sessionId> <task>` to resume Claude Code. In groups, mention the bot or reply to it. Progress updates one card. Final output is normal chat text. An explicit `remote_reply` takes precedence over the CLI result.
5. For file return, install the project-local `feishu-remote` skill from that bot’s settings. The protected API permits regular files within the thread’s project only, up to 30 MB. Replies, updates and uploads use the originating app.

For one-way notifications, add a signed custom bot to a group. Select **Group webhook**, enter the full URL and signing secret, and save. Turn on **Enable notifications** and select **Stop** or the other events you want. Each platform uses one delivery method for a selected event. Feishu uses `open.feishu.cn` and Lark uses `open.larksuite.com`. Both use the [official Node SDK](https://github.com/larksuite/node-sdk). See the [Lark custom bot guide](https://open.larksuite.com/document/ukTMukTMukTM/ucTM5YjL3ETO24yNxkjN?lang=en-US).

Configuration keeps both platforms in `remoteBridge.feishu.bots[]`. Each bot has a unique local ID and a `platform` of `feishu` or `lark`. Omitted platforms and legacy single-bot configurations retain Feishu behavior. No arbitrary API host is required. Webhook credentials stay in `notifications.feishu` and `notifications.lark`.

### WeChat

This adapter implements the [Tencent iLink bot protocol](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) for personal accounts with access to the feature. Availability depends on the account, client and service. It supports private text messages. Group chats, interactive cards, file return, SuperAgent and Codex are outside this adapter.

1. From the local dashboard, select **WeChat → Connect by QR**. Scan with your own WeChat account and approve on the phone. If prompted, enter the verification code. Only the account owner returned by iLink is authorized. A QR code expires and can be replaced.
2. Send the bot a private message such as “hello” to establish reply context. Then enable **Completion alerts** and save. An empty project path covers allowed projects. A selected path narrows the scope. Start a local Claude task in an allowed project.
3. Enable Remote Bridge in CLI mode to send instructions. Quote the latest completion message in WeChat. If the client omits quote details, send the displayed `#resume-<code>` followed by the instruction as a new message. A reference is single-use, expires after seven days and is tied to this account, binding, session and directory. Use the most recent reply for the next turn.
4. To allow independent tasks, choose an authorized project path and enable **Start remote chats**. Use `/new <task>`, follow up with text or send `/stop` for the active standalone chat. Long responses arrive as text parts.
5. Polling resumes from a per-account cursor after transient failures. Repeated messages are deduplicated. If authorization expires, scan again and send a fresh private message. **Disconnect** removes the local account and its saved authorization. Credentials and conversation context stay in private files under `~/.claude-proxy/wechat/`. Never share these files.

## Other features

- **Proxy routing** — In **Settings**, add an upstream target and select it for a proxy channel. Use `http://localhost:1998/proxy` or `http://localhost:1998/<channel>/proxy` as the client base URL. Directory routes override a channel’s target for selected projects. Connecting Claude Code writes its settings. Hooks work independently of the proxy.
- **Inspection** — Use **Logs** for request details and diffs, **Analytics** for estimated costs and budgets, and **Projects** for notes. In either dashboard, press ⌘K or Ctrl+K to search loaded sessions. Raw body and stream capture can contain sensitive material.
- **Codex** — Run `claude-proxy codex hook install --port 1998`, review and trust the configuration with `/hooks` in Codex CLI, then open a new session. Codex keeps its own DingTalk, Feishu and Lark webhooks under `codexNotifications`. Its dashboard does not proxy model traffic or change sign-in. Local Rollout Trace capture is off by default. Use `claude-proxy codex trace start`, `status` or `stop`. Quit and restart Codex after changing capture. Trace bundles may contain sensitive data. The oldest are removed first at 1 GB, with only index metadata in `codex-logs.db`.
- **SuperAgent** — Select this handler for a Feishu or Lark remote bot. With no allowed users only a private open-ID lookup is available. Add the authorized user to that bot, then open `/superagent/` locally. The workspace can run Claude Code or a separately signed-in Codex CLI. Existing project files and memory are retained. The bundled workspace has its own interface.
- **Maintenance** — Check hooks with `claude-proxy hook status`. To troubleshoot connections, verify the selected platform, app permissions, event subscription, allowlist and local project path. A webhook cannot receive replies. Use the sidebar to check npm updates. Wait for running tasks to finish before updating.

## Backup and development

```bash
claude-proxy config export --output ./proxy-settings.json
claude-proxy config import --file ./proxy-settings.json
```

Exports remove target credentials, sensitive headers, webhook secrets, bridge tokens, bot secrets, pairings and WeChat accounts. A matching local target ID and URL or bot ID, platform and app ID are required to restore the corresponding credentials. Reconnect accounts on another computer. Never copy live configuration or databases into a public issue.

```bash
npm ci
npx tsc --noEmit
npm test -- --runInBand
npx vite build
npm run build
node bin/cli.js --help
```

See [the Chinese reference](https://github.com/ucasYToo/llm-proxy/blob/v3.2.1/docs/README.zh-CN.md) for the full command list, API and configuration examples. The repository includes the locked SuperAgent archive used during the build. The VS Code extension builds separately in `vscode-extension/`.
