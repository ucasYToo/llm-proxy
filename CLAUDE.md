# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Messaging channels and localization

- Only local dashboard requests may manage or test messaging channels. Redact credentials on nonlocal configuration reads. Preserve native confirmation dialogs in the macOS panel.
- Keep the platform selector, bot list and account actions in Messaging Channels. The browser preference is `claude-proxy.locale`. Use `ui/src/i18n` for interface text, format arguments for user data and `src/lib/locale.ts` for service messages. Keep the English `README.md` and Simplified Chinese `docs/README.zh-CN.md` aligned. Only the English README belongs at the package root.
- Feishu and Lark share `remoteBridge.feishu.bots[]`. Missing platform means Feishu. Use the platform’s SDK domain and a private token cache per bot. Preserve legacy Feishu source IDs. Use `sourceBotId` for Lark runtime delivery, the config ID for dashboard operations and platform-specific pairing and webhook switches for each scope.
- WeChat is a private iLink adapter for the QR owner only. Require local dashboard authorization for account changes. Keep credentials, context and cursor out of logs, the generic configuration API and exports. Check the original binding, account, session, permitted cwd and single-use quote on each turn. Remote chat and resume use CLI delivery. Keep Codex separate.
- Test with isolated HOME, CLAUDE_CONFIG_DIR and CODEX_HOME. Use fixtures for iLink and SDK transports. Never start a live login or send real messages in automated tests.

## Project Overview

`llm-proxy-view` provides the `claude-proxy` CLI:

- a local LLM proxy for Claude Code requests
- multi-target and multi-channel routing
- Claude Code settings integration
- HTTP hook capture for Claude Code sessions
- a separate Codex hooks surface with optional local Rollout Trace inspection
- SQLite-backed logs, hook events, cost records, and remote bridge state
- a React/Vite dashboard
- Web and Feishu remote conversation support for creating or continuing Claude Code sessions

Release target in this working tree: **3.0.0**.

## Common Commands

```bash
npm install
npm run dev
npm run dev:ui
npm test
npm test -- --runInBand
npx tsc --noEmit
npx vite build
npm run build
```

CLI smoke checks:

```bash
node bin/cli.js --help
node bin/cli.js start --help
node bin/cli.js hook status
node bin/cli.js channel status
```

Remote bridge local run:

```bash
claude-proxy start --ui
claude-proxy hook install --port 1998
claude-proxy channel install --scope project --port 1998
```

`claude-proxy start` 默认在后台启动，就绪后输出地址并返回。服务日志位于 `~/.claude-proxy/server.log`。在终端排查请求时使用 `--foreground --verbose`。

## Local service and capture

- Use `start` to exercise the default background mode and `start --foreground` for supervised processes. A matching `/health` instance identifies a successful start or upgrade.
- Use `hook install` to repair managed hooks. SessionStart, Stop and StopFailure use the local forwarder. Keep its credential in local service settings. Run hook, capture and upgrade tests with an isolated home, Claude settings and npm prefix.
- `raw-bodies install` enables Claude file capture. Use `--timing` separately for local OTLP. Preserve byte cursors, idempotent billing, and Claude content filtering on both ingestion paths.
- The Feishu notification panel selects the group webhook or a plain-text private notification. Users continue with Feishu’s native Reply action. New notification-only bots accept a single-use binding command and replies to their notifications.
- Feishu local resume uses the bot, app, recipient, private chat, session and cwd recorded with the notification. Quote routing runs before the ordinary thread fallback. A received final text can be quoted once for the next turn.

## Architecture

```text
bin/
  cli.js                  # published CLI entry
  channel.js              # published MCP channel entry
src/
  cli/                    # Commander commands
  server/                 # Express server, API routes, SSE, proxy route
  core/                   # Claude Code settings/session helpers
  storage/                # SQLite persistence
  remote/                 # Web/Feishu/channel remote bridge domain logic
  channel/                # MCP channel server process
  notify/                 # macOS, DingTalk, Feishu webhook notifications
  cost/                   # pricing, aggregation, health
ui/
  src/                    # React dashboard
app/macos-status-bar/     # Swift status bar helper
```

Important runtime files:

```text
~/.claude-proxy/config.json
~/.claude-proxy/logs.db
~/.claude-proxy/codex-logs.db
~/.claude-proxy/codex-rollout-traces/
~/.claude/settings.json
~/.codex/hooks.json
```

`config.json` stores targets, channels, notifications, budgets, and `remoteBridge`.
`logs.db` stores logs, hooks, cost records, projects, remote threads/messages/instances/permissions/cards.
`codex-logs.db` stores Codex hook events and Rollout Trace bundle path indexes; trace payload bodies remain in Codex-owned files and are read on demand. Do not merge it into the Claude database or Dashboard state.

## Codex Notes

The Codex dashboard is intentionally separate from the Claude dashboard. Codex Remote Bridge delivery is out of scope for now.

- Codex hooks are command handlers in `~/.codex/hooks.json` and relay to `/api/codex/hooks/:event` without blocking Codex when the dashboard is unavailable.
- Hook trust is currently managed through `/hooks` in the Codex CLI; the desktop App composer does not expose that slash command.
- Do not change Codex authentication, `openai_base_url`, `chatgpt_base_url`, or its model request path for logging.
- Build conversation summaries from `UserPromptSubmit` and root `Stop`; tool and lifecycle hooks remain visible in the event stream.
- Raw Rollout Trace capture is opt-in through `CODEX_ROLLOUT_TRACE_ROOT`, defaults off, and requires a full Codex restart after either toggle.
- Codex webhook settings live under `codexNotifications`; keep them separate from Claude's `notifications`. Codex maps the notification event option to `PermissionRequest`.
- Keep trace bundles under `~/.claude-proxy/codex-rollout-traces/`, enforce the 1 GB oldest-first budget, and store only bundle paths/index metadata in SQLite.
- Trace detail may render local Codex reasoning when the user explicitly enables capture; this exception does not relax the prohibition on exposing Claude hidden thinking.

## Remote Bridge Notes

The embedded console shares the host Feishu clients for connection status and explicit allowlisted test messages.

The SuperAgent workspace selects Claude Code or Codex CLI. The host can supply the Codex executable through `CLAUDE_PROXY_SUPERAGENT_CODEX_COMMAND`.

Binding a SuperAgent bot prepares its workspace before the first message. The npm package owns the starter files and reads workspace defaults beneath personal memory overrides.

A private message from an unlisted SuperAgent user receives their own app-scoped open ID and setup guidance. The operator grants access in the bot settings. The assistant package owns the per-message Typing reaction lifecycle.

The optional `superagent` bot handler uses the locked `claude-super-agent` dev dependency in source. The build copies its runtime and license into `dist/vendor` while npm installs the runtime dependencies through the host. Its adapter in `src/remote/superagent.ts` mounts `/superagent/` and resolves the bot, authorized scope and existing SDK client for each delivery. Test the vendored archive from both a standalone consumer and the compiled host when refreshing it.

Remote bridge has two delivery paths:

- `cli`: default production path, runs Claude Code print mode with stream JSON.
- `channel`: experimental MCP channel path for Claude Code channels when available.

Keep `cli` as the default unless a task explicitly targets custom channels. The current fallback command must include:

```text
-p --output-format stream-json --verbose --include-partial-messages --include-hook-events
```

Feishu input uses one or more self-built Feishu app long connections under `remoteBridge.feishu.bots`; each bot can bind its own `defaultCwd`. The old webhook robot remains only a notification output channel and cannot receive user messages.

Feishu output behavior:

- send one interactive progress card per inbound user message
- patch that same card with coalesced progress updates
- send the final Claude answer as normal text
- send user-requested files as Feishu file messages through the protected local remote API
- in CLI fallback, an explicit `remote_reply` is the sole final text reply for that turn; do not also forward the CLI result
- do not use Feishu `reply_in_thread` for remote progress or final answers
- preserve `sourceBotId` on Feishu remote threads/messages/cards so replies are sent by the same bot that received the inbound message
- install/update the project-local `feishu-remote` skill from Dashboard per Feishu bot `defaultCwd`; do not make users configure this through CLI

## API Surface

Dashboard query endpoints live in `src/server/routes.ts`; Codex-only endpoints live in `src/server/codex-routes.ts`.
Remote bridge internal endpoints live in `src/server/remote-routes.ts`.

Channel/internal Remote endpoints require `remoteBridge.authToken` through one of:

- `x-remote-bridge-token`
- `Authorization: Bearer <token>`

Same-origin dashboard calls may use the local server origin check for Web send/permission actions, but the token must not be returned in the public config payload. Do not add cross-origin remote write paths.

Config export/import is intentionally credential-safe: exports clear target auth values, credential-like headers, notification webhook credentials, `remoteBridge.authToken`, and Feishu bot secrets. Imports must pass structural/reference validation and preserve current local credentials only when both target ID/URL or bot ID/platform/appId match. Keep the CLI and Dashboard on the same helpers in `src/config/store.ts`.

Feishu file upload uses `/api/remote/feishu/send-file` and requires `remoteBridge.authToken`. The CLI fallback child process receives the remote context in environment variables so the installed skill helper can call this API without exposing the token in argv or dashboard config.

## Persistence

Claude SQLite migrations are append-only in `src/storage/db.ts`. The physically separate Codex database owns its append-only migrations in `src/storage/codex.ts`.

Rules:

- Add new migrations at the end of `MIGRATIONS`.
- Do not reorder existing migrations.
- Keep `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, and additive `ALTER TABLE` style migrations.
- Consider old local DBs that may already be at any previous `user_version`.

## Frontend Notes

The dashboard is a working console, not a marketing page. Keep layouts compact and scan-friendly.

The Claude and Codex tabs share the ⌘K / Ctrl+K session finder UI. Each supplies only its own loaded summaries. Keep trace bodies out of search and keep remote drafts tied to their session. The Pasa link opens public documentation on demand and sends no dashboard state.

Remote UI expectations:

- remote status belongs near project/session context
- composer should stay compact
- event rows should show event name plus one-line summary with ellipsis
- avoid nesting large cards inside cards
- keep forms usable on narrow screens

## Coding Conventions

- TypeScript strict mode is enabled.
- Prefer existing storage/config/service helpers over direct file or DB access.
- Use structured JSON parsing/building for Feishu card payloads and CLI stream events.
- Keep remote security boundaries explicit: cwd allowlist, token checks, optional Feishu user allowlist.
- Avoid hidden thought content in progress surfaces; show only observable events, tool names, statuses, errors, and final text.
- Do not revert unrelated user changes in this repository.

## Release Checklist

Publish only with explicit release authorization. Push a new stable `vX.Y.Z` tag matching the version on a commit in `main`. The [release workflow](.github/workflows/release.yml) tests the installed archive, publishes `llm-proxy-view` through npm Trusted Publishing and verifies the npm download before creating the GitHub release. The verified v3.2.1 status bar tree can ship from Linux. Any change under `app/macos-status-bar` selects macOS and requires a fresh Swift build. Use **Re-run failed jobs** to keep the original archive on retry.

Before release:

```bash
npx tsc --noEmit
npm test -- --runInBand
npx vite build
npm run build
```

Also check:

- `package.json` and `package-lock.json` version match the release.
- `README.md`, `docs/README.zh-CN.md`, `CHANGELOG.md`, `CLAUDE.md`, and `AGENTS.md` describe current behavior.
- `bin/cli.js` and `bin/channel.js` are executable and included in `package.json.files`.
- Remote Bridge Feishu behavior is card progress plus normal final text, not Feishu topics.
