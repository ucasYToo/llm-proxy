# AGENTS.md

Instructions for Codex and other coding agents working in this repository.

## Scope

This file applies to the whole repository.

## Project

`llm-proxy-view` ships the `claude-proxy` CLI, a local proxy and dashboard for Claude Code, plus a physically separate Codex hooks tab with opt-in local Rollout Trace inspection. Remote conversations support Web, Feishu, Lark and WeChat. The package also ships an experimental MCP channel binary.

## Messaging channels and localization

- Only local dashboard requests may manage or test messaging channels. Redact credentials on nonlocal configuration reads. Preserve native confirmation dialogs in the macOS panel.
- Keep the platform selector, bot list and account actions in Messaging Channels. The browser preference is `claude-proxy.locale`. Use `ui/src/i18n` for interface text, format arguments for user data and `src/lib/locale.ts` for service messages. Keep the English `README.md` and Simplified Chinese `docs/README.zh-CN.md` aligned. Only the English README belongs at the package root.
- Feishu and Lark share `remoteBridge.feishu.bots[]`. Missing platform means Feishu. Use the platform’s SDK domain and a private token cache per bot. Preserve legacy Feishu source IDs. Use `sourceBotId` for Lark runtime delivery, the config ID for dashboard operations and platform-specific pairing and webhook switches for each scope.
- WeChat is a private iLink adapter for the QR owner only. Require local dashboard authorization for account changes. Keep credentials, context and cursor out of logs, the generic configuration API and exports. Check the original binding, account, session, permitted cwd and single-use quote on each turn. Remote chat and resume use CLI delivery. Keep Codex separate.
- Test with isolated HOME, CLAUDE_CONFIG_DIR and CODEX_HOME. Use fixtures for iLink and SDK transports. Never start a live login or send real messages in automated tests.

## Commands

Use these checks before handing work back:

```bash
npx tsc --noEmit
npm test -- --runInBand
npx vite build
```

For release or packaging work, also run:

```bash
npm run build
node bin/cli.js --help
```

Useful development commands:

```bash
npm run dev
npm run dev:ui
node bin/cli.js start --ui
node bin/cli.js hook status
node bin/cli.js channel status
node bin/cli.js codex status
```

`node bin/cli.js start --ui` 默认在后台启动，就绪后输出地址并返回。后台日志位于 `~/.claude-proxy/server.log`。在终端排查端点或请求日志时使用 `--foreground --verbose`。

## Architecture Map

- `src/cli/`: Commander CLI commands.
- `src/server/`: Express server, API routes, SSE, and proxy routing.
- `src/storage/`: SQLite-backed persistence.
- `src/remote/`: Remote Bridge orchestration, Feishu input/output, progress aggregation, CLI fallback, channel hub.
- `src/channel/`: MCP channel process used by `claude-proxy-channel`.
- `ui/src/`: React dashboard.
- `app/macos-status-bar/`: Swift status bar helper.

Runtime state:

- `~/.claude-proxy/config.json`
- `~/.claude-proxy/logs.db`
- `~/.claude-proxy/codex-logs.db`
- `~/.claude-proxy/codex-rollout-traces/`
- `~/.claude/settings.json`
- `~/.codex/hooks.json`

## Working Rules

- Do not revert unrelated user changes.
- Prefer existing helpers in `src/config`, `src/storage`, `src/remote`, and `src/server`.
- Add Claude SQLite migrations only at the end of `MIGRATIONS` in `src/storage/db.ts`; append Codex-only migrations to `MIGRATIONS` in `src/storage/codex.ts` and keep the two databases separate.
- Keep channel/internal remote write APIs protected by `remoteBridge.authToken`; same-origin dashboard exceptions must not expose the token.
- Keep config exports credential-free and config imports structurally validated; round-trip imports may restore current local credentials only when target ID/URL or bot ID/platform/appId both match.
- Keep cwd validation strict through Dashboard-discovered projects, `remoteBridge.allowedCwds`, and each Feishu bot's `defaultCwd`.
- Do not expose Claude hidden thinking in UI, Feishu cards, logs, or docs.
- Keep the Codex Dashboard, queries, SSE events, and `codex-logs.db` separate from Claude state. Rollout Trace SQLite rows contain only path/index metadata; payloads remain in Codex-owned files and are read on demand.
- Keep Codex DingTalk/Feishu webhook credentials and switches under `codexNotifications`; do not reuse Claude's `notifications` config.
- Codex Rollout Trace capture must remain opt-in and default-off, enforce a 1 GB oldest-first budget, and revoke its environment switch when the user ends capture. It may display local Codex reasoning; never apply that exception to Claude hidden thinking.
- Codex currently supports hooks plus optional local trace inspection. Do not proxy Codex API traffic or route Codex through Remote Bridge unless a task explicitly expands that scope.
- Feishu remote replies should not use topic replies; progress is one patched card and final output is normal text.
- In CLI delivery mode, an explicit `remote_reply` is the final text for that turn; do not also forward the CLI result.
- For SuperAgent, an empty allowlist permits the private open-ID lookup only. Authorize messages before dispatching them to either workspace engine (Claude or Codex). The package marks accepted private messages on receipt, using the bot that received them.
- Let the package initialize the allowed workspaces of enabled SuperAgent bots on binding and reload. Existing project files and personal memory must survive.
- Resolve console test messages against the current enabled SuperAgent bot, its workspace and its authorized recipient before sending.
- Route each bot to its configured handler once. Stage the locked SuperAgent dev dependency via `scripts/stage-superagent.cjs` during the build. Keep its runtime dependencies in the host manifest and verify an installed tarball without the source tree. The host owns authorization, workspace resolution and existing Feishu connections in `src/remote/superagent.ts`.
- Feishu Remote Bridge may run multiple bots; preserve `sourceBotId` on threads/messages/cards so outbound text and card patches use the original bot, and keep each bot's `defaultCwd` independent.
- Feishu remote file return is handled by the Dashboard-installed project skill under each bot's `defaultCwd`; keep its API token-protected and keep file paths constrained to the remote thread cwd.
- Use the default `cli` Remote Bridge delivery mode unless a task explicitly targets Claude Code custom channels.

- Keep SessionStart forwarding single-shot and preserve unrelated hooks in mixed groups. Serialize writes to Claude settings. Use an isolated home and Claude config directory for tests that install hooks or collection settings.
- Claude file capture owns its dedicated directory. Commit log and cost changes before consuming files. File/proxy correlation uses upstream identifiers within a session. Keep missing durations out of averages.
- Configure replyable Claude notifications in the Feishu notification panel. A local, single-use pairing command binds an application to a private chat. Route each selected notification through one transport and keep Codex webhooks independent.
- Send completion notices as plain text and use Feishu’s native message reply. Feishu local resume requires the same bot, application, bound recipient and private chat on every delivery. Preserve the exact session and cwd when consuming a notification or a quoted final answer.
- Exercise automatic updates using a temporary npm prefix and local package fixtures. Verify the health instance changes and the SQLite database survives the restart.

## Frontend Guidance

- Treat the dashboard as an operational console.
- Keep SessionFinder local to the active dashboard. Search loaded summaries only. Switching sessions must keep timeline requests and remote drafts scoped to their session.
- Keep the optional Pasa sidebar link static. Never attach session data or initiate background requests to Pasa.
- Keep remote controls compact and close to project/session context.
- Avoid card-in-card layouts.
- Ensure long text truncates cleanly in event rows, session rows, and remote status labels.
- Make forms usable on narrow screens.

## Documentation

When changing user-visible behavior, update the relevant docs:

- `README.md` and `docs/README.zh-CN.md` for usage and setup
- `CHANGELOG.md` for release notes
- `CLAUDE.md` for Claude Code working guidance
- `AGENTS.md` for agent working guidance

## Release Checklist

Publish only with explicit release authorization. Push a new stable `vX.Y.Z` tag matching the version on a commit in `main`. The [release workflow](.github/workflows/release.yml) tests the installed archive, publishes `llm-proxy-view` through npm Trusted Publishing and verifies the npm download before creating the GitHub release. The verified v3.2.1 status bar tree can ship from Linux. Any change under `app/macos-status-bar` selects macOS and requires a fresh Swift build. Use **Re-run failed jobs** to keep the original archive on retry.

- Version is updated in `package.json` and `package-lock.json`.
- `README.md`, `docs/README.zh-CN.md`, `CHANGELOG.md`, `CLAUDE.md`, and `AGENTS.md` match the current behavior.
- `npm run build` succeeds.
- Feishu Remote Bridge smoke path is understood: inbound text -> compact progress card -> final normal text, with optional skill-driven file upload back to Feishu.
