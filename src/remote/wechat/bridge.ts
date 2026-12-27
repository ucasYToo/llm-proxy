import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readConfig } from "../../config/store";
import type { WechatAccountConfig } from "../../interfaces/config";
import { claudeConfigDir } from "../../lib/local-settings";
import { tr } from "../../lib/locale";
import { getDb } from "../../storage/db";
import {
  findLatestRemoteThreadForSource,
  getRemoteThread,
  supersedeLocalNotices,
  type RemoteMessage,
  type RemoteThread,
} from "../../storage/remote";
import {
  assertAllowedCwd,
  sendRemoteMessage,
  stopRemoteThread,
  type RemoteOutboundKind,
} from "../service";
import { textParts, type Incoming } from "./protocol";
import { localNoticeBody, localNoticeTurn } from "../local-notice";

type Scope = "chat" | "local";

export interface Peer {
  binding: string;
  settings: () => WechatAccountConfig | undefined;
  send: (text: string, context?: string) => Promise<string | undefined>;
  replies: Map<string, string>;
}

interface Notice {
  id: string;
  session: string;
  cwd: string;
  thread: string | null;
  scope: Scope;
  turn: string;
}

const digest = (parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function origin(account: WechatAccountConfig, binding: string, scope: Scope) {
  return {
    source: "wechat" as const,
    sourceBotId: account.accountId,
    sourceUserId: account.ownerId,
    sourceChatId: account.ownerId,
    sourceThreadId: binding + ":" + scope,
  };
}

function matches(
  thread: RemoteThread,
  account: WechatAccountConfig,
  binding: string,
  scope: Scope,
) {
  const target = origin(account, binding, scope);
  return (
    thread.source === target.source &&
    thread.sourceBotId === target.sourceBotId &&
    thread.sourceUserId === target.sourceUserId &&
    thread.sourceChatId === target.sourceChatId &&
    thread.sourceThreadId === target.sourceThreadId
  );
}

function bridgeEnabled() {
  const bridge = readConfig().remoteBridge;
  return bridge?.enabled && (bridge.deliveryMode ?? "cli") === "cli";
}

function permits(account: WechatAccountConfig, cwd: string, scope: Scope) {
  if (scope === "chat" ? !account.remote || !account.defaultCwd : !account.notifications)
    return false;
  if (!path.isAbsolute(cwd)) return false;
  try {
    assertAllowedCwd(cwd);
    // Recheck the canonical directory on every turn, including after a settings change.
    return (
      fs.realpathSync(cwd) === cwd &&
      (!account.defaultCwd || fs.realpathSync(account.defaultCwd) === cwd)
    );
  } catch {
    return false;
  }
}

function unavailable() {
  return tr(
    "此引用已失效，请回复最新消息。",
    "This reference is no longer valid. Reply to the latest message.",
  );
}

function busy() {
  return tr("会话正在执行，请稍后再试。", "This session is busy. Try again later.");
}

function sessionBusy(session: string) {
  return getDb()
    .prepare(
      `SELECT 1 FROM remote_threads WHERE claudeSessionId=? AND status IN ('running','queued','waiting_permission')
     UNION ALL SELECT 1 FROM feishu_resume_notices WHERE session=? AND status IN ('queued','running') LIMIT 1`,
    )
    .get(session, session);
}

// Prefer iLink's server message ID. Older clients may only send quoted text,
// so keep a single-use reference on the first line for short previews.
async function deliver(
  peer: Peer,
  account: WechatAccountConfig,
  target: Omit<Notice, "id" | "turn">,
  turn: string,
  text: string,
  context?: string,
) {
  const id = randomBytes(10).toString("hex");
  const { session, cwd, thread, scope } = target;
  const { accountId, ownerId } = account;
  const db = getDb();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO wechat_notices
       (id,account,owner,binding,session,cwd,turn,thread,scope,status,created)
       VALUES (?,?,?,?,?,?,?,?,?,'sending',?)`,
    )
    .run(id, accountId, ownerId, peer.binding, session, cwd, turn, thread, scope, Date.now());
  if (!result.changes) return;
  const hint = bridgeEnabled()
    ? tr("引用此消息并输入下一步指令。", "Reply to this message with the next instruction.")
    : tr("启用远程桥的 CLI 模式后即可引用回复。", "Enable Remote Bridge in CLI mode to reply.");
  const sent: (string | undefined)[] = [];
  try {
    for (const part of textParts(text)) {
      sent.push(await peer.send(`Claude · #resume-${id}\n${part}\n\n${hint}`, context));
    }
  } finally {
    db.transaction(() => {
      if (!sent.length) {
        db.prepare("DELETE FROM wechat_notices WHERE id=? AND status='sending'").run(id);
        return;
      }
      const updated = db
        .prepare("UPDATE wechat_notices SET status='pending' WHERE id=? AND status='sending'")
        .run(id);
      if (!updated.changes) return;
      for (const messageId of sent) {
        if (messageId)
          db.prepare("INSERT OR IGNORE INTO wechat_notice_refs VALUES (?,?,?)").run(
            peer.binding,
            messageId,
            id,
          );
      }
      db.prepare(
        `UPDATE wechat_notices SET status='superseded'
         WHERE binding=? AND session=? AND status='pending' AND rowid < (
           SELECT MAX(rowid) FROM wechat_notices WHERE binding=? AND session=? AND status IN ('pending','used')
         )`,
      ).run(peer.binding, session, peer.binding, session);
    })();
  }
}

export async function localStop(peers: Peer[], payload: Record<string, unknown>) {
  const { session_id: session, hook_event_name: event } = payload;
  if (
    payload.agent_id ||
    (event !== "Stop" && event !== "StopFailure") ||
    typeof session !== "string" ||
    !/^[\w-]{1,160}$/.test(session) ||
    typeof payload.cwd !== "string" ||
    typeof payload.transcript_path !== "string" ||
    !path.isAbsolute(payload.cwd) ||
    !path.isAbsolute(payload.transcript_path)
  )
    return;
  const cwd = fs.realpathSync(payload.cwd);
  const transcript = fs.realpathSync(payload.transcript_path);
  const projects = fs.realpathSync(path.join(claudeConfigDir, "projects"));
  if (
    path.dirname(path.dirname(transcript)) !== projects ||
    path.basename(transcript) !== session + ".jsonl"
  )
    return;
  const stat = fs.statSync(transcript);
  if (!stat.isFile()) return;
  const answer = localNoticeBody(payload);
  const turn = localNoticeTurn(payload, stat.size);
  const body = [path.basename(cwd), answer].filter(Boolean).join("\n\n");
  await Promise.all(
    peers.map(async (peer) => {
      const account = peer.settings();
      if (!account || !permits(account, cwd, "local")) return;
      await deliver(peer, account, { session, cwd, thread: null, scope: "local" }, turn, body);
    }),
  );
}

// The claim, busy check and creation of the running thread are serialized across
// database connections. A replay cannot start a second turn.
function dispatch(
  peer: Peer,
  account: WechatAccountConfig,
  msg: Incoming,
  sourceMessageId: string,
) {
  const db = getDb();
  const typed = msg.text.match(/^#resume-([a-f\d]{20})\s+([\s\S]+)$/i);
  let thread: RemoteThread | null = null;
  let scope: Scope = "chat";
  let cwd: string;
  let session: string | undefined;
  let text = msg.text;
  if (msg.quote !== undefined || /^#resume/i.test(msg.text)) {
    const quoted = msg.quote?.match(/^Claude · #resume-([a-f\d]{20})\b/i);
    if (msg.quote !== undefined && typed) return unavailable();
    const ref = quoted?.[1] ?? typed?.[1] ?? null;
    const provider = msg.replyTo ?? null;
    if (!ref && !provider) return unavailable();
    const notice = db
      .prepare(
        `SELECT * FROM wechat_notices WHERE account=? AND owner=? AND binding=?
       AND (id=(SELECT notice FROM wechat_notice_refs WHERE binding=? AND providerMessageId=?)
         OR (id=? AND (? IS NULL OR NOT EXISTS (
           SELECT 1 FROM wechat_notice_refs WHERE notice=wechat_notices.id
         ))))
       AND status='pending' AND created>=?`,
      )
      .get(
        account.accountId,
        account.ownerId,
        peer.binding,
        peer.binding,
        provider,
        ref,
        provider,
        Date.now() - 7 * 86400_000,
      ) as Notice | undefined;
    if (!notice || (ref && notice.id !== ref) || !permits(account, notice.cwd, notice.scope))
      return unavailable();
    ({ session, cwd, scope } = notice);
    if (notice.thread) {
      thread = getRemoteThread(notice.thread);
      if (
        !thread ||
        !matches(thread, account, peer.binding, scope) ||
        thread.claudeSessionId !== session ||
        thread.cwd !== cwd
      )
        return unavailable();
    }
    if (sessionBusy(session)) return busy();
    if (
      !db
        .prepare("UPDATE wechat_notices SET status='used' WHERE id=? AND status='pending'")
        .run(notice.id).changes
    )
      return unavailable();
    supersedeLocalNotices(session, notice.turn);
    text = typed?.[2] ?? text;
  } else {
    if (!account.remote || !account.defaultCwd)
      return tr(
        "微信已连接。请引用完成通知继续任务。",
        "Connected. Reply to a completion notice to continue.",
      );
    cwd = fs.realpathSync(account.defaultCwd);
    if (!permits(account, cwd, "chat")) return unavailable();
    const start = text.match(/^\/new(?:\s+([\s\S]+))?$/i);
    if (start) {
      if (!start[1]) return tr("请输入 /new 和任务内容。", "Use /new followed by your task.");
      text = start[1];
    } else {
      thread = findLatestRemoteThreadForSource(origin(account, peer.binding, "chat"));
      if (thread && thread.cwd !== cwd) thread = null;
      if (text === "/stop") {
        const stopped = thread && stopRemoteThread(thread.id).ok;
        return stopped
          ? tr("正在停止。", "Stopping.")
          : tr("没有运行中的任务。", "No active task.");
      }
      if (
        thread &&
        (["running", "queued", "waiting_permission"].includes(thread.status) ||
          (thread.claudeSessionId && sessionBusy(thread.claudeSessionId)))
      )
        return busy();
    }
  }
  sendRemoteMessage({
    ...origin(account, peer.binding, scope),
    mode: thread ? "continue" : "new",
    threadId: thread?.id,
    cwd,
    claudeSessionId: session,
    sourceMessageId,
    text,
  });
  peer.replies.set(sourceMessageId, msg.context);
  return undefined;
}

export async function receive(peer: Peer, msg: Incoming, remember: () => void) {
  const account = peer.settings();
  if (!account) return;
  const key = digest([account.accountId, account.ownerId, msg.id]);
  const db = getDb();
  if (!db.prepare("INSERT OR IGNORE INTO wechat_inbound(id) VALUES (?)").run(key).changes) return;
  remember();
  if (!account.notifications && !account.remote) return;
  if (!bridgeEnabled()) {
    if (msg.quote != null || msg.text.startsWith("#resume-") || account.remote)
      await peer.send(
        tr("请先启用远程桥并选择 CLI 模式。", "Enable Remote Bridge in CLI mode first."),
        msg.context,
      );
    return;
  }
  let response: string | undefined;
  try {
    response = db.transaction(() => dispatch(peer, account, msg, key)).immediate();
  } catch {
    response = tr(
      "无法启动任务，请检查项目路径和远程设置。",
      "Could not start the task. Check the project path and remote settings.",
    );
  }
  if (response) await peer.send(response, msg.context);
}

export async function outbound(
  peer: Peer,
  thread: RemoteThread,
  message: RemoteMessage,
  kind: RemoteOutboundKind,
  id: string,
) {
  const context = peer.replies.get(id);
  if (!context || kind === "partial") return;
  peer.replies.delete(id);
  const account = peer.settings();
  const scope = thread.sourceThreadId === peer.binding + ":local" ? "local" : "chat";
  if (
    !account ||
    !bridgeEnabled() ||
    !thread.cwd ||
    !matches(thread, account, peer.binding, scope) ||
    !permits(account, thread.cwd, scope)
  )
    return;
  if (kind === "error") {
    await peer.send(
      tr("任务已停止或执行失败，请查看控制台。", "Task stopped or failed. Check the dashboard."),
      context,
    );
    return;
  }
  const session = thread.claudeSessionId;
  if (!session || !/^[\w-]{1,160}$/.test(session)) {
    for (const part of textParts(message.text)) await peer.send(part, context);
    return;
  }
  await deliver(
    peer,
    account,
    { session, cwd: thread.cwd, thread: thread.id, scope },
    "reply:" + message.id,
    message.text,
    context,
  );
}
