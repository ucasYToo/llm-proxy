import { legacyFeishuOwner } from "./feishu/platform";
import { tr } from "../lib/locale";
import fs from "fs";
import { readConfig } from "../config/store";
import { getKnownProjects } from "../core/session";
import {
  createRemotePermission,
  createRemoteThread,
  findLatestInstanceForCwd,
  findRemoteMessageBySource,
  findLatestRemoteThreadForSource,
  getRemoteChannelInstance,
  getRemoteMessage,
  getRemoteThread,
  heartbeatRemoteChannelInstance,
  insertRemoteMessage,
  markRemoteChannelInstanceOffline,
  queryRemoteChannelInstances,
  queryRemoteMessages,
  queryRemotePermissions,
  queryRemoteThreads,
  resolveRemotePermissionById,
  updateRemoteMessageStatus,
  updateRemoteThread,
  upsertRemoteChannelInstance,
  type RemoteChannelInstance,
  type RemoteMessage,
  type RemotePermissionBehavior,
  type RemoteSource,
  type RemoteThread,
} from "../storage/remote";
import { pushRemoteChannelEvent } from "./channel-hub";
import { launchClaudeSession } from "./session";
import { maintenance, getServerPort } from "../server/state";
import { installRemoteMcpConfig } from "./mcp-config";
import { runClaudePrint } from "./cli-runner";
import {
  createInitialProgressSnapshot,
  markProgressDone,
  markProgressFailed,
  markProgressRunning,
  reduceClaudeStreamEvent,
  type RemoteProgressSnapshot,
} from "./progress";

export type RemoteEventType =
  | "thread"
  | "message"
  | "instance"
  | "permission"
  | "progress";
export type RemoteOutboundKind = "final" | "partial" | "error";

type RemoteEventListener = (type: RemoteEventType, data: unknown) => void;
type RemoteOutboundSender = (
  thread: RemoteThread,
  message: RemoteMessage,
  kind: RemoteOutboundKind,
  sourceMessageId?:string|null,
) => Promise<void> | void;

const remoteEventListeners = new Set<RemoteEventListener>();
const outboundSenders = new Set<RemoteOutboundSender>();
const cliQueues = new Map<string, Promise<void>>();
const runningCliStops = new Map<string, () => void>();
const progressSnapshots = new Map<string, RemoteProgressSnapshot>();
// A CLI child can load the channel MCP config and explicitly call remote_reply.
// Track that reply for the active turn so its final text is not sent twice.
const activeCliReplyStates = new Map<
  string,
  { explicitFinalText: string | null; sourceMessageId?:string|null }
>();

export const onRemoteEvent = (fn: RemoteEventListener): (() => void) => {
  remoteEventListeners.add(fn);
  return () => remoteEventListeners.delete(fn);
};

export const registerRemoteOutboundSender = (
  fn: RemoteOutboundSender,
): (() => void) => {
  outboundSenders.add(fn);
  return () => outboundSenders.delete(fn);
};

const emitRemoteEvent = (type: RemoteEventType, data: unknown): void => {
  for (const fn of remoteEventListeners) {
    try {
      fn(type, data);
    } catch {
      // ignore listener failures
    }
  }
};

const dashboardUrlForThread = (thread: RemoteThread): string | undefined => {
  const base = readConfig().remoteBridge?.web?.publicBaseUrl?.trim();
  if (!base) return undefined;
  return `${base.replace(/\/+$/, "")}/?remoteThread=${encodeURIComponent(thread.shortId)}`;
};

const setProgressSnapshot = (snapshot: RemoteProgressSnapshot): void => {
  progressSnapshots.set(snapshot.inboundMessageId, snapshot);
  emitRemoteEvent("progress", snapshot);
};

export const getRemoteProgressSnapshot = (
  inboundMessageId: string,
): RemoteProgressSnapshot | null =>
  progressSnapshots.get(inboundMessageId) ?? null;

const initProgressSnapshot = (
  thread: RemoteThread,
  message: RemoteMessage,
): RemoteProgressSnapshot => {
  const snapshot = createInitialProgressSnapshot({
    thread,
    message,
    dashboardUrl: dashboardUrlForThread(thread),
  });
  setProgressSnapshot(snapshot);
  return snapshot;
};

const updateProgressSnapshot = (
  inboundMessageId: string,
  fn: (snapshot: RemoteProgressSnapshot) => RemoteProgressSnapshot,
): RemoteProgressSnapshot | null => {
  const current = progressSnapshots.get(inboundMessageId);
  if (!current) return null;
  const next = fn(current);
  setProgressSnapshot(next);
  return next;
};

const isCwdAllowed = (cwd: string): boolean => {
  const remoteBridge = readConfig().remoteBridge;
  const allowed = remoteBridge?.allowedCwds ?? [];
  const botDefaultCwds = remoteBridge?.feishu?.bots
    ?.map((bot) => bot.defaultCwd)
    .filter((item): item is string => !!item?.trim()) ?? [];
  const known = getKnownProjects().map((project) => project.cwd);
  const candidates = [
    ...known,
    ...allowed,
    ...botDefaultCwds,
    ...(remoteBridge?.defaultCwd ? [remoteBridge.defaultCwd] : []),
  ];
  if (!candidates.length) return false;
  const realCwd = fs.realpathSync.native(cwd);
  return candidates.some((item) => {
    try {
      return fs.realpathSync.native(item) === realCwd;
    } catch {
      return false;
    }
  });
};

const normalizeCwd = (cwd: string | null | undefined): string | null => {
  if (!cwd) return null;
  return cwd.replace(/[/\\]+$/, "");
};

export const assertAllowedCwd = (cwd: string): void => {
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(tr(`工作目录不存在或不是目录：${cwd}`, `cwd does not exist or is not a directory: ${cwd}`));
  }
  if (!isCwdAllowed(cwd)) {
    throw new Error(tr(`工作目录未列入 remoteBridge.allowedCwds：${cwd}`, `cwd is not allowed by remoteBridge.allowedCwds: ${cwd}`));
  }
};

const buildRemoteClaudeEnv = (
  thread: RemoteThread,
  message: RemoteMessage,
  config: NonNullable<ReturnType<typeof readConfig>["remoteBridge"]>,
): Record<string, string> => {
  const port = getServerPort();
  const env: Record<string, string> = {
    CLAUDE_PROXY_REMOTE: "1",
    CLAUDE_PROXY_REMOTE_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_PROXY_REMOTE_PORT: String(port),
    CLAUDE_PROXY_REMOTE_THREAD_ID: thread.id,
    CLAUDE_PROXY_REMOTE_SHORT_ID: thread.shortId,
    CLAUDE_PROXY_REMOTE_MESSAGE_ID: message.id,
    CLAUDE_PROXY_REMOTE_SOURCE: thread.source,
  };
  if (thread.source === "feishu" && config.authToken) {
    env.CLAUDE_PROXY_REMOTE_TOKEN = config.authToken;
  }
  if (thread.sourceBotId) env.CLAUDE_PROXY_REMOTE_BOT_ID = thread.sourceBotId;
  if (thread.sourceChatId) env.CLAUDE_PROXY_REMOTE_CHAT_ID = thread.sourceChatId;
  if (thread.sourceUserId) env.CLAUDE_PROXY_REMOTE_USER_ID = thread.sourceUserId;
  if (thread.sourceThreadId) env.CLAUDE_PROXY_REMOTE_SOURCE_THREAD_ID = thread.sourceThreadId;
  if (thread.cwd) env.CLAUDE_PROXY_REMOTE_CWD = thread.cwd;
  return env;
};

const selectInstanceForThread = (
  thread: RemoteThread,
): RemoteChannelInstance | null => {
  if (thread.channelInstanceId) {
    const instance = getRemoteChannelInstance(thread.channelInstanceId);
    if (instance) return instance;
  }
  return findLatestInstanceForCwd(thread.cwd);
};

const isThreadVisibleToInput = (
  thread: RemoteThread,
  input: {
    source: RemoteSource;
    sourceBotId?: string | null;
    sourceThreadId?: string | null;
    sourceUserId?: string | null;
    sourceChatId?: string | null;
  },
): boolean => {
  if (thread.source !== input.source) return false;
  if (thread.source === "feishu" && !thread.sourceBotId) {
    const owner = legacyFeishuOwner(readConfig().remoteBridge?.feishu?.bots);
    if (!owner || owner !== input.sourceBotId) return false;
  } else if (thread.sourceBotId !== (input.sourceBotId ?? null)) return false;
  if (thread.source === "wechat" &&
      (!thread.sourceThreadId || thread.sourceThreadId !== input.sourceThreadId ||
       !thread.sourceBotId || !thread.sourceUserId || !thread.sourceChatId)) return false;
  if (thread.sourceChatId && thread.sourceChatId !== input.sourceChatId) return false;
  if (thread.sourceUserId && thread.sourceUserId !== input.sourceUserId) return false;
  return true;
};

const assertThreadVisibleToInput = (
  thread: RemoteThread,
  input: {
    source: RemoteSource;
    sourceBotId?: string | null;
    sourceThreadId?: string | null;
    sourceUserId?: string | null;
    sourceChatId?: string | null;
  },
): void => {
  if (!isThreadVisibleToInput(thread, input)) {
    throw new Error(tr(`当前 ${input.source} 无权查看此对话`, `remote thread is not visible to this ${input.source} context`));
  }
};

const isInstanceBusy = (
  instanceId: string,
  exceptThreadId?: string,
): boolean => {
  const { threads } = queryRemoteThreads({ limit: 500 });
  return threads.some(
    (thread) =>
      thread.channelInstanceId === instanceId &&
      thread.id !== exceptThreadId &&
      (thread.status === "running" || thread.status === "waiting_permission"),
  );
};

const makeMessageMeta = (
  thread: RemoteThread,
  message: RemoteMessage,
): Record<string, string> => ({
  remote_thread_id: thread.id,
  remote_short_id: thread.shortId,
  remote_message_id: message.id,
  source: message.source,
  sender_id: message.sourceUserId ?? "",
  cwd: thread.cwd ?? "",
});

const dispatchToInstance = (
  thread: RemoteThread,
  message: RemoteMessage,
  instance: RemoteChannelInstance,
): boolean => {
  if (isInstanceBusy(instance.id, thread.id)) return false;
  const ok = pushRemoteChannelEvent(instance.id, {
    type: "message",
    messageId: message.id,
    threadId: thread.id,
    content: message.text,
    meta: makeMessageMeta(thread, message),
  });
  if (ok) {
    const sent = updateRemoteMessageStatus(message.id, "sent");
    const updatedThread = updateRemoteThread(thread.id, {
      status: "running",
      channelInstanceId: instance.id,
    });
    if (sent) emitRemoteEvent("message", sent);
    if (updatedThread) emitRemoteEvent("thread", updatedThread);
    updateProgressSnapshot(message.id, (snapshot) =>
      markProgressRunning(snapshot, tr("已投递到 Claude Code channel", "Sent to Claude Code channel")),
    );
  }
  return ok;
};

const emitOutboundToSource = async (
  thread: RemoteThread,
  message: RemoteMessage,
  kind: RemoteOutboundKind,
): Promise<void> => {
  for (const sender of outboundSenders) {
    try {
      await sender(thread, message, kind,activeCliReplyStates.get(thread.id)?.sourceMessageId);
    } catch (err) {
      console.warn("[remote] outbound sender failed:", err);
    }
  }
};

const insertAndDeliverOutbound = async (
  thread: RemoteThread,
  text: string,
  kind: RemoteOutboundKind,
): Promise<RemoteMessage> => {
  const message = insertRemoteMessage({
    threadId: thread.id,
    direction: "outbound",
    source: thread.source,
    sourceBotId: thread.sourceBotId,
    text,
    status: "delivered",
  });
  emitRemoteEvent("message", message);
  await emitOutboundToSource(thread, message, kind);
  return message;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const stringAt = (value: Record<string, unknown>, key: string): string | null =>
  typeof value[key] === "string" ? (value[key] as string) : null;

const pickEarlyFinalFromCliEvent = (
  event: unknown,
): { text: string; sessionId: string | null } | null => {
  const record = asRecord(event);
  const type = stringAt(record, "type");
  if (type === "result" && record.is_error !== true) {
    const text = stringAt(record, "result");
    if (text?.trim()) {
      return {
        text,
        sessionId: stringAt(record, "session_id"),
      };
    }
  }

  const payload = asRecord(record.payload);
  const hookName =
    stringAt(record, "hook_event_name") ??
    stringAt(record, "hookName") ??
    stringAt(payload, "hook_event_name");
  if (hookName !== "Stop") return null;

  const text =
    stringAt(record, "last_assistant_message") ??
    stringAt(payload, "last_assistant_message");
  if (!text?.trim()) return null;
  return {
    text,
    sessionId: stringAt(record, "session_id") ?? stringAt(payload, "session_id"),
  };
};

const dispatchToCli = (
  thread: RemoteThread,
  message: RemoteMessage,
): boolean => {
  if (!thread.cwd) return false;
  const run = async (): Promise<void> => {
    const latestThread = getRemoteThread(thread.id) ?? thread;
    const cliReplyState = {
      explicitFinalText: null as string | null,
      sourceMessageId: message.sourceMessageId,
    };
    activeCliReplyStates.set(thread.id, cliReplyState);
    let finalReplySent = false;
    let finalReplyTask: Promise<void> | null = null;
    let stoppedByUser = false;
    let currentStopper: (() => void) | null = null;
    try {
      const sendFinalReplyOnce = async (
        text: string,
        sessionId: string | null,
      ): Promise<void> => {
        if (finalReplySent) return;
        finalReplySent = true;
        const finalText = cliReplyState.explicitFinalText ?? text;
        updateProgressSnapshot(message.id, (snapshot) =>
          markProgressDone(snapshot, finalText),
        );
        const delivered = updateRemoteMessageStatus(message.id, "delivered");
        if (delivered) emitRemoteEvent("message", delivered);
        const linkedThread = updateRemoteThread(thread.id, {
          claudeSessionId: thread.source === "wechat" && latestThread.claudeSessionId
            ? latestThread.claudeSessionId
            : sessionId ?? latestThread.claudeSessionId,
        });
        if (linkedThread) emitRemoteEvent("thread", linkedThread);
        if (cliReplyState.explicitFinalText !== null) return;
        await receiveRemoteReply({
          remoteThreadId: thread.id,
          text,
          final: true,
          origin: "cli",
        });
      };
      const sent = updateRemoteMessageStatus(message.id, "sent");
      if (sent) emitRemoteEvent("message", sent);
      const runningThread = updateRemoteThread(thread.id, { status: "running" });
      if (runningThread) emitRemoteEvent("thread", runningThread);
      updateProgressSnapshot(message.id, (snapshot) =>
        markProgressRunning(snapshot),
      );

      const config = readConfig().remoteBridge;
      if (!config) {
        updateProgressSnapshot(message.id, (snapshot) =>
          markProgressFailed(snapshot, "remoteBridge config is missing"),
        );
        const failed = updateRemoteMessageStatus(
          message.id,
          "failed",
          "remoteBridge config is missing",
        );
        if (failed) emitRemoteEvent("message", failed);
        return;
      }

      const result = await runClaudePrint({
        cwd: latestThread.cwd ?? thread.cwd ?? process.cwd(),
        config,
        prompt: message.text,
        resumeSessionId: latestThread.claudeSessionId,
        env: buildRemoteClaudeEnv(latestThread, message, config),
        onChild: (child) => {
          currentStopper = () => {
            stoppedByUser = true;
            if (!child.killed) child.kill("SIGTERM");
          };
          runningCliStops.set(thread.id, currentStopper);
        },
        onEvent: (event) => {
          updateProgressSnapshot(message.id, (snapshot) =>
            reduceClaudeStreamEvent(snapshot, event),
          );
          const earlyFinal = pickEarlyFinalFromCliEvent(event);
          if (earlyFinal && !finalReplySent) {
            finalReplyTask = sendFinalReplyOnce(
              earlyFinal.text,
              earlyFinal.sessionId,
            );
          }
        },
      }).finally(() => {
        if (
          currentStopper &&
          runningCliStops.get(thread.id) === currentStopper
        ) {
          runningCliStops.delete(thread.id);
        }
      });

      if (result.ok) {
        await (finalReplyTask ?? sendFinalReplyOnce(result.text, result.sessionId));
        return;
      }

      if (finalReplySent) {
        await finalReplyTask;
        return;
      }

      if (cliReplyState.explicitFinalText !== null) {
        const delivered = updateRemoteMessageStatus(message.id, "delivered");
        if (delivered) emitRemoteEvent("message", delivered);
        return;
      }

      const failureText = stoppedByUser
        ? tr("用户已停止远程任务", "The user stopped the remote task")
        : result.error ?? "Claude CLI failed";
      updateProgressSnapshot(message.id, (snapshot) =>
        markProgressFailed(snapshot, failureText),
      );
      const failed = updateRemoteMessageStatus(
        message.id,
        "failed",
        failureText,
      );
      if (failed) emitRemoteEvent("message", failed);
      const failedThread = updateRemoteThread(thread.id, { status: "failed" });
      if (failedThread) emitRemoteEvent("thread", failedThread);
      await insertAndDeliverOutbound(
        failedThread ?? latestThread,
        stoppedByUser
          ? tr(`远程任务已停止 · #${thread.shortId}`, `Remote task stopped · #${thread.shortId}`)
          : tr(`Claude CLI 执行失败：${result.error ?? "unknown error"}`, `Claude CLI failed: ${result.error ?? "unknown error"}`),
        "error",
      );
    } finally {
      if (activeCliReplyStates.get(thread.id) === cliReplyState) {
        activeCliReplyStates.delete(thread.id);
      }
    }
  };

  const previous = cliQueues.get(thread.id) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(run)
    .catch(async (err) => {
      const latestThread = getRemoteThread(thread.id) ?? thread;
      updateProgressSnapshot(message.id, (snapshot) =>
        markProgressFailed(
          snapshot,
          err instanceof Error ? err.message : String(err),
        ),
      );
      const failed = updateRemoteMessageStatus(
        message.id,
        "failed",
        err instanceof Error ? err.message : String(err),
      );
      if (failed) emitRemoteEvent("message", failed);
      const failedThread = updateRemoteThread(thread.id, { status: "failed" });
      if (failedThread) emitRemoteEvent("thread", failedThread);
      await insertAndDeliverOutbound(
        failedThread ?? latestThread,
        tr(`Claude CLI 执行失败：${err instanceof Error ? err.message : String(err)}`, `Claude CLI failed: ${err instanceof Error ? err.message : String(err)}`),
        "error",
      );
    })
    .finally(() => {
      if (cliQueues.get(thread.id) === next) cliQueues.delete(thread.id);
    });
  cliQueues.set(thread.id, next);
  return true;
};

export const stopRemoteThread = (
  idOrShortId: string,
): { ok: boolean; thread: RemoteThread | null; message: string } => {
  const target = idOrShortId.trim().replace(/^#/, "");
  const thread = target ? getRemoteThread(target) : null;
  if (!thread) {
    return { ok: false, thread: null, message: tr(`找不到远程对话：${idOrShortId}`, `Thread not found: ${idOrShortId}`) };
  }
  const stop = runningCliStops.get(thread.id);
  if (!stop) {
    return {
      ok: false,
      thread,
      message: tr(`#${thread.shortId} 当前没有可停止的 CLI 任务`, `No running CLI task in #${thread.shortId}`),
    };
  }
  stop();
  return {
    ok: true,
    thread,
    message: tr(`已请求停止远程任务 · #${thread.shortId}`, `Stop requested · #${thread.shortId}`),
  };
};

const maybeLaunchForThread = (thread: RemoteThread): void => {
  if (!thread.cwd) return;
  const config = readConfig().remoteBridge;
  if (!config?.enabled) return;
  let mcpFile: string | null = null;
  try {
    const install = installRemoteMcpConfig(thread.cwd, getServerPort());
    mcpFile = install.file;
  } catch (err) {
    const system = insertRemoteMessage({
      threadId: thread.id,
      direction: "system",
      source: thread.source,
      text: tr(`写入 MCP channel 配置失败: ${err instanceof Error ? err.message : String(err)}`, `Could not save MCP channel settings: ${err instanceof Error ? err.message : String(err)}`),
      status: "failed",
    });
    emitRemoteEvent("message", system);
    return;
  }
  const result = launchClaudeSession(thread.cwd, readConfig().remoteBridge ?? config);
  const system = insertRemoteMessage({
    threadId: thread.id,
    direction: "system",
    source: thread.source,
    text: result.ok
      ? tr(`已写入 ${mcpFile}，并尝试拉起 Claude Code: ${result.command}`, `Saved ${mcpFile}. Attempted to start Claude Code: ${result.command}`)
      : tr(`拉起 Claude Code 失败: ${result.error ?? result.command}`, `Could not start Claude Code: ${result.error ?? result.command}`),
    status: result.ok ? "sent" : "failed",
  });
  emitRemoteEvent("message", system);
};

export const launchRemoteBridgeChannelForCwd = (
  cwd: string,
): {
  mcpFile: string;
  command: string;
  ok: boolean;
  pid?: number;
  error?: string;
} => {
  const normalized = normalizeCwd(cwd);
  if (!normalized) throw new Error(tr("请填写工作目录", "cwd is required"));
  assertAllowedCwd(normalized);
  const install = installRemoteMcpConfig(normalized, getServerPort());
  const result = launchClaudeSession(
    normalized,
    readConfig().remoteBridge ?? install.remoteBridge,
  );
  return {
    mcpFile: install.file,
    command: result.command,
    ok: result.ok,
    pid: result.pid,
    error: result.error,
  };
};

export const dispatchQueuedMessagesForInstance = (
  instance: RemoteChannelInstance,
): void => {
  const { messages } = queryRemoteMessages({
    status: "queued",
    limit: 200,
  });
  for (const message of messages) {
    if (message.direction !== "inbound") continue;
    const thread = getRemoteThread(message.threadId);
    if (!thread) continue;
    if (thread.channelInstanceId && thread.channelInstanceId !== instance.id) {
      const pinnedInstance = getRemoteChannelInstance(thread.channelInstanceId);
      if (pinnedInstance) continue;
    }
    if (thread.cwd && instance.cwd && thread.cwd !== instance.cwd) continue;
    dispatchToInstance(thread, message, instance);
  }
};

export const dispatchQueuedMessagesForInstanceId = (
  instanceId: string,
): void => {
  const instance = getRemoteChannelInstance(instanceId);
  if (!instance) return;
  dispatchQueuedMessagesForInstance(instance);
};

export interface SendRemoteMessageInput {
  source: RemoteSource;
  text: string;
  mode?: "new" | "continue";
  threadId?: string;
  cwd?: string | null;
  claudeSessionId?: string | null;
  title?: string | null;
  sourceThreadId?: string | null;
  sourceUserId?: string | null;
  sourceChatId?: string | null;
  sourceBotId?: string | null;
  sourceMessageId?: string | null;
  raw?: unknown;
}

export interface AttachRemoteSessionInput {
  source: RemoteSource;
  cwd: string;
  claudeSessionId: string;
  title?: string | null;
  sourceThreadId?: string | null;
  sourceUserId?: string | null;
  sourceChatId?: string | null;
  sourceBotId?: string | null;
}

export const attachRemoteSession = (
  input: AttachRemoteSessionInput,
): RemoteThread => {
  const cwd = normalizeCwd(input.cwd);
  if (!cwd) throw new Error(tr("请填写工作目录", "cwd is required"));
  assertAllowedCwd(cwd);
  const existing = queryRemoteThreads({ source: input.source, limit: 500 }).threads
    .filter((thread) => thread.claudeSessionId === input.claudeSessionId)
    .find((thread) => isThreadVisibleToInput(thread, input));
  if (existing) {
    const updated = updateRemoteThread(existing.id, {
      sourceThreadId: input.sourceThreadId ?? existing.sourceThreadId,
      sourceUserId: input.sourceUserId ?? existing.sourceUserId,
      sourceChatId: input.sourceChatId ?? existing.sourceChatId,
      sourceBotId: input.sourceBotId ?? existing.sourceBotId,
      cwd,
      title: input.title ?? existing.title,
      claudeSessionId: input.claudeSessionId,
    }) ?? existing;
    emitRemoteEvent("thread", updated);
    return updated;
  }

  const thread = createRemoteThread({
    source: input.source,
    sourceBotId: input.sourceBotId,
    sourceThreadId: input.sourceThreadId,
    sourceUserId: input.sourceUserId,
    sourceChatId: input.sourceChatId,
    cwd,
    claudeSessionId: input.claudeSessionId,
    title: input.title ?? tr(`本地会话 ${input.claudeSessionId.slice(0, 8)}`, `Local session ${input.claudeSessionId.slice(0, 8)}`),
  });
  emitRemoteEvent("thread", thread);
  const system = insertRemoteMessage({
    threadId: thread.id,
    direction: "system",
    source: input.source,
    sourceBotId: input.sourceBotId,
    text: tr(`已绑定本地 Claude session: ${input.claudeSessionId}`, `Linked local Claude session: ${input.claudeSessionId}`),
    status: "delivered",
  });
  emitRemoteEvent("message", system);
  return thread;
};

export const sendRemoteMessage = (
  input: SendRemoteMessageInput,
): { thread: RemoteThread; message: RemoteMessage; dispatched: boolean } => {
  if (maintenance()) throw new Error(tr("服务正在更新，请稍后重试", "The service is updating. Try again later."));
  const text = input.text.trim();
  if (!text) throw new Error(tr("请填写消息内容", "text is required"));

  const mode = input.mode ?? (input.threadId ? "continue" : "new");
  if (input.sourceMessageId) {
    const existing = findRemoteMessageBySource({
      source: input.source,
      sourceBotId: input.sourceBotId,
      sourceMessageId: input.sourceMessageId,
      direction: "inbound",
    });
    if (existing) {
      const existingThread = getRemoteThread(existing.threadId);
      if (existingThread) {
        assertThreadVisibleToInput(existingThread, input);
        return { thread: existingThread, message: existing, dispatched: false };
      }
    }
  }
  let thread: RemoteThread | null = null;
  if (mode === "continue" && input.threadId) {
    thread = getRemoteThread(input.threadId);
    if (!thread) throw new Error(tr(`找不到远程对话：${input.threadId}`, `remote thread not found: ${input.threadId}`));
    assertThreadVisibleToInput(thread, input);
    if (input.claudeSessionId && !thread.claudeSessionId) {
      thread =
        updateRemoteThread(thread.id, { claudeSessionId: input.claudeSessionId }) ??
        thread;
    }
  }
  if (!thread && mode === "continue") {
    thread = findLatestRemoteThreadForSource({
      source: input.source,
      sourceBotId: input.sourceBotId,
      sourceThreadId: input.sourceThreadId,
      sourceUserId: input.sourceUserId,
      sourceChatId: input.sourceChatId,
    });
    if (thread) assertThreadVisibleToInput(thread, input);
  }

  if (!thread) {
    const cfg = readConfig().remoteBridge;
    const fallbackCwd = input.source === "feishu" ? cfg?.defaultCwd : undefined;
    const cwd = normalizeCwd(input.cwd ?? fallbackCwd);
    if (!cwd) throw new Error(tr("新建远程对话需要工作目录", "cwd is required for a new remote thread"));
    assertAllowedCwd(cwd);
    thread = createRemoteThread({
      source: input.source,
      sourceBotId: input.sourceBotId,
      sourceThreadId: input.sourceThreadId,
      sourceUserId: input.sourceUserId,
      sourceChatId: input.sourceChatId,
      cwd,
      claudeSessionId: input.claudeSessionId,
      title: input.title ?? text.slice(0, 80),
    });
    emitRemoteEvent("thread", thread);
  }

  let message = insertRemoteMessage({
    threadId: thread.id,
    direction: "inbound",
    source: input.source,
    sourceBotId: input.sourceBotId,
    sourceMessageId: input.sourceMessageId,
    sourceUserId: input.sourceUserId,
    text,
    raw: input.raw,
  });
  emitRemoteEvent("message", message);
  initProgressSnapshot(thread, message);

  const deliveryMode = readConfig().remoteBridge?.deliveryMode ?? "cli";
  const instance =
    deliveryMode === "cli" ? null : selectInstanceForThread(thread);
  let dispatched = false;
  if (deliveryMode === "cli") {
    dispatched = dispatchToCli(thread, message);
    if (dispatched) {
      const sent = updateRemoteMessageStatus(message.id, "sent");
      if (sent) {
        message = sent;
        emitRemoteEvent("message", sent);
      }
      const updated = updateRemoteThread(thread.id, { status: "running" });
      if (updated) {
        thread = updated;
        emitRemoteEvent("thread", updated);
      }
    }
  } else if (instance) {
    dispatched = dispatchToInstance(thread, message, instance);
  } else if (deliveryMode === "auto") {
    dispatched = dispatchToCli(thread, message);
    if (dispatched) {
      const sent = updateRemoteMessageStatus(message.id, "sent");
      if (sent) {
        message = sent;
        emitRemoteEvent("message", sent);
      }
      const updated = updateRemoteThread(thread.id, { status: "running" });
      if (updated) {
        thread = updated;
        emitRemoteEvent("thread", updated);
      }
    }
  }
  if (!dispatched) {
    const updated = updateRemoteThread(thread.id, { status: "queued" });
    if (updated) {
      thread = updated;
      emitRemoteEvent("thread", updated);
    }
    if ((mode === "new" || thread.cwd) && (deliveryMode !== "channel" || !instance)) {
      maybeLaunchForThread(thread);
    }
  }

  return { thread, message, dispatched };
};

export const registerRemoteChannelInstance = (input: {
  instanceId?: string;
  pid?: number | null;
  cwd?: string | null;
  claudeSessionId?: string | null;
  metadata?: unknown;
}): RemoteChannelInstance => {
  const instance = upsertRemoteChannelInstance({
    id: input.instanceId,
    pid: input.pid,
    cwd: normalizeCwd(input.cwd),
    claudeSessionId: input.claudeSessionId,
    metadata: input.metadata,
  });
  emitRemoteEvent("instance", instance);
  dispatchQueuedMessagesForInstance(instance);
  return instance;
};

export const heartbeatRemoteChannel = (
  instanceId: string,
  claudeSessionId?: string | null,
): RemoteChannelInstance | null => {
  const instance = heartbeatRemoteChannelInstance(instanceId, claudeSessionId);
  if (instance) emitRemoteEvent("instance", instance);
  return instance;
};

export const offlineRemoteChannel = (instanceId: string): void => {
  markRemoteChannelInstanceOffline(instanceId);
  emitRemoteEvent("instance", { id: instanceId, status: "offline" });
};

export const receiveRemoteReply = async (input: {
  remoteThreadId: string;
  text: string;
  final?: boolean;
  channelInstanceId?: string | null;
  origin?: "cli";
}): Promise<RemoteMessage> => {
  const thread = getRemoteThread(input.remoteThreadId);
  if (!thread) throw new Error(tr(`找不到远程对话：${input.remoteThreadId}`, `remote thread not found: ${input.remoteThreadId}`));
  if (
    input.channelInstanceId &&
    thread.channelInstanceId &&
    thread.channelInstanceId !== input.channelInstanceId
  ) {
    throw new Error(tr("当前回复实例不属于此对话", "remote reply instance does not own this thread"));
  }
  const final = input.final !== false;
  if (final && input.origin !== "cli") {
    const cliReplyState = activeCliReplyStates.get(thread.id);
    if (cliReplyState) cliReplyState.explicitFinalText = input.text;
  }
  const message = insertRemoteMessage({
    threadId: thread.id,
    direction: "outbound",
    source: thread.source,
    sourceBotId: thread.sourceBotId,
    text: input.text,
    status: "delivered",
  });
  const updatedThread = updateRemoteThread(thread.id, {
    status: final ? "done" : "running",
    channelInstanceId: input.channelInstanceId ?? thread.channelInstanceId,
  });
  emitRemoteEvent("message", message);
  if (updatedThread) emitRemoteEvent("thread", updatedThread);

  await emitOutboundToSource(updatedThread ?? thread, message, final ? "final" : "partial");
  if (final && input.channelInstanceId) {
    dispatchQueuedMessagesForInstanceId(input.channelInstanceId);
  }
  return message;
};

export const recordRemoteChannelDelivery = (input: {
  messageId: string;
  status: "delivered" | "failed";
  error?: string | null;
  instanceId?: string | null;
}): RemoteMessage | null => {
  const existing = getRemoteMessage(input.messageId);
  if (!existing) return null;
  if (input.instanceId) {
    const thread = getRemoteThread(existing.threadId);
    if (
      thread?.channelInstanceId &&
      thread.channelInstanceId !== input.instanceId
    ) {
      throw new Error(tr("当前投递实例不属于此消息", "delivery instance does not own this message"));
    }
  }
  const message = updateRemoteMessageStatus(
    input.messageId,
    input.status,
    input.error,
  );
  if (!message) return null;
  emitRemoteEvent("message", message);
  if (input.status === "failed") {
    const updatedThread = updateRemoteThread(message.threadId, {
      status: "failed",
    });
    if (updatedThread) emitRemoteEvent("thread", updatedThread);
  }
  return message;
};

export const receivePermissionRequest = (input: {
  channelInstanceId: string;
  requestId: string;
  toolName: string;
  description?: string | null;
  inputPreview?: string | null;
  remoteThreadId?: string | null;
}): void => {
  if (input.remoteThreadId) {
    const thread = getRemoteThread(input.remoteThreadId);
    if (!thread) throw new Error(tr(`找不到远程对话：${input.remoteThreadId}`, `remote thread not found: ${input.remoteThreadId}`));
    if (
      thread.channelInstanceId &&
      thread.channelInstanceId !== input.channelInstanceId
    ) {
      throw new Error(tr("当前审批请求实例不属于此对话", "permission request instance does not own this thread"));
    }
  }
  const permission = createRemotePermission({
    threadId: input.remoteThreadId ?? null,
    channelInstanceId: input.channelInstanceId,
    requestId: input.requestId,
    toolName: input.toolName,
    description: input.description,
    inputPreview: input.inputPreview,
  });
  emitRemoteEvent("permission", permission);
  if (permission.threadId) {
    const updatedThread = updateRemoteThread(permission.threadId, {
      status: "waiting_permission",
      channelInstanceId: input.channelInstanceId,
    });
    if (updatedThread) emitRemoteEvent("thread", updatedThread);
    const message = insertRemoteMessage({
      threadId: permission.threadId,
      direction: "permission",
      source: updatedThread?.source ?? "web",
      text:
        tr(`Claude 请求执行 ${input.toolName}: ${input.description ?? ""}\n`, `Claude requests permission to run ${input.toolName}: ${input.description ?? ""}\n`) +
        tr(`回复 同意 ${input.requestId} 或 拒绝 ${input.requestId}`, `Reply yes ${input.requestId} or no ${input.requestId}`),
      status: "sent",
    });
    emitRemoteEvent("message", message);
  }
};

export const submitPermissionVerdict = (input: {
  requestId: string;
  behavior: RemotePermissionBehavior;
  source?: {
    source: RemoteSource;
    sourceBotId?: string | null;
    sourceUserId?: string | null;
    sourceChatId?: string | null;
  };
}): void => {
  const pending = queryRemotePermissions({
    requestId: input.requestId,
    status: "pending",
    limit: 20,
  });
  const candidate = pending.find((permission) => {
    if (!input.source) return true;
    if (!permission.threadId) return false;
    const thread = getRemoteThread(permission.threadId);
    return !!thread && isThreadVisibleToInput(thread, input.source);
  });
  if (!candidate) throw new Error(tr(`找不到审批请求：${input.requestId}`, `permission request not found: ${input.requestId}`));
  if (candidate.channelInstanceId) {
    const delivered = pushRemoteChannelEvent(candidate.channelInstanceId, {
      type: "permission_verdict",
      requestId: input.requestId,
      behavior: input.behavior,
    });
    if (!delivered) {
      throw new Error(tr("审批目标通道已离线", "permission target channel is offline"));
    }
  }
  const permission = resolveRemotePermissionById(candidate.id, input.behavior);
  if (!permission) throw new Error(tr(`找不到审批请求：${input.requestId}`, `permission request not found: ${input.requestId}`));
  emitRemoteEvent("permission", permission);
  if (permission.threadId) {
    const updatedThread = updateRemoteThread(permission.threadId, {
      status: "running",
    });
    if (updatedThread) emitRemoteEvent("thread", updatedThread);
  }
};

export const listRemoteThreads = queryRemoteThreads;
export const listRemoteMessages = queryRemoteMessages;
export const listRemoteInstances = queryRemoteChannelInstances;
export const listRemotePermissions = queryRemotePermissions;
