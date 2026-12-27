import fs from "fs";
import { acceptSuperAgentMessage, bindSuperAgentClients } from "./superagent";
import { getDb } from "../storage/db";
import { botForCwd, localStop, retryNotices, runningNotice, matchesRecipient, bindPrivateChat, authorizedNotice, boundChat, lookupNotice, claimNotice, finalNotice, type Notice } from "./feishu/local-resume";
import path from "path";
import * as lark from "@larksuiteoapi/node-sdk";
import { readConfig, writeConfig } from "../config/store";
import { randomBytes } from "node:crypto";
import type {
  RemoteBridgeFeishuBotConfig,
  RemoteBridgeFeishuProgressCardConfig,
} from "../interfaces";
import { getKnownProjects, type KnownProject } from "../core/session";
import { recentSessions, type SessionSummary } from "../storage/hooks";
import {
  attachRemoteSession,
  assertAllowedCwd,
  getRemoteProgressSnapshot,
  onRemoteEvent,
  registerRemoteOutboundSender,
  sendRemoteMessage,
  stopRemoteThread,
  submitPermissionVerdict,
  type RemoteOutboundKind,
} from "./service";
import type { RemoteThread, RemoteMessage } from "../storage/remote";
import {
  createRemoteMessageCard,
  findLatestRemoteThreadForSource,
  getRemoteThread,
  getLatestRemoteMessageCardForThread,
  getRemoteMessageCardByInbound,
  queryRemoteChannelInstances,
  queryRemoteMessages,
  queryRemoteThreads,
  updateRemoteThread,
  updateRemoteMessageCard,
  type RemoteMessageCard,
} from "../storage/remote";
import {
  buildFeishuProgressCard,
  splitFeishuText,
} from "./feishu-card";
import { markProgressDone, markProgressFailed, type RemoteProgressSnapshot } from "./progress";
import {
  parseFeishuRemoteCommand,
  parseFeishuTextContent,
  parsePermissionReply,
  type FeishuRemoteCommand,
} from "./feishu/parser";
import { buildFeishuStatusContextLines } from "./feishu/status";
import { sourceBotId, legacyFeishuOwner, platforms, type FeishuPlatform } from "./feishu/platform";
import { tr } from "../lib/locale";

interface FeishuRuntime {
  bot: ActiveFeishuBot;
  client: lark.Client;
  wsClient: lark.WSClient;
  startFailed?: boolean;
}

type NormalizedFeishuBot = Required<Pick<RemoteBridgeFeishuBotConfig, "id" | "name">> &
  RemoteBridgeFeishuBotConfig & { configId: string; platform: FeishuPlatform };

type ActiveFeishuBot = NormalizedFeishuBot & {
  appId: string;
  appSecret: string;
};

let runtimes = new Map<string, FeishuRuntime>();
let unregisterSender: (() => void) | null = null;
let unregisterProgress: (() => void) | null = null;
const PATCH_MIN_INTERVAL_MS = 210;
const cardPatchFailureNotified = new Set<string>();
const cardPatchQueues = new Map<string, Promise<RemoteMessageCard | null>>();
const cardPatchTimers = new Map<string, ReturnType<typeof setTimeout>>();

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const normalizeBotId = (id: string | undefined, index: number): string => {
  const value = id?.trim();
  if (value && /^[a-zA-Z0-9_-]+$/.test(value)) return value;
  return index === 0 ? "default" : `bot-${index + 1}`;
};

const configuredFeishuBots = (): NormalizedFeishuBot[] => {
  const bridge = readConfig().remoteBridge;
  const feishu = bridge?.feishu;
  const bots =
    Array.isArray(feishu?.bots) && feishu.bots.length > 0
      ? feishu.bots
      : feishu?.appId || feishu?.appSecret
        ? [
            {
              id: "default",
              platform: feishu.platform,
              name: tr("默认机器人", "Default bot"),
              enabled: true,
              defaultCwd: bridge?.defaultCwd,
              appId: feishu.appId,
              appSecret: feishu.appSecret,
              encryptKey: feishu.encryptKey,
              verificationToken: feishu.verificationToken,
              allowedUserIds: feishu.allowedUserIds,
              progressCard: feishu.progressCard,
            },
          ]
        : [];
  return bots.map((bot, index) => {
    const configId = normalizeBotId(bot.id, index);
    return {
      ...bot,
      platform: bot.platform ?? "feishu",
      configId,
      id: sourceBotId({ ...bot, id: configId }),
      name: bot.name?.trim() || (index === 0 ? tr("默认机器人", "Default bot") : tr(`机器人 ${index + 1}`, `Bot ${index + 1}`)),
      enabled: bot.enabled ?? true,
    };
  });
};

const activeFeishuBots = (): ActiveFeishuBot[] =>
  configuredFeishuBots()
    .filter((bot) => platforms.includes(bot.platform) && bot.enabled && !!bot.appId && !!bot.appSecret)
    .map((bot) => ({
      ...bot,
      appId: bot.appId ?? "",
      appSecret: bot.appSecret ?? "",
    }));

const runtimeForBot = (botId?: string | null): FeishuRuntime | null => {
  if (botId) return runtimes.get(botId) ?? null;
  // Only legacy Feishu threads may have a missing sourceBotId.
  const owner = legacyFeishuOwner(readConfig().remoteBridge?.feishu?.bots);
  return owner ? runtimes.get(owner) ?? null : null;
};

// Only the dashboard and SuperAgent use public IDs. Never fall back to these
// IDs for delivery to a thread, which must retain its original app identity.
const runtimeForConfig = (id: string) =>
  [...runtimes.values()].find((runtime) => runtime.bot.configId === id);

const progressCardConfig = (
  botId?: string | null,
): Required<RemoteBridgeFeishuProgressCardConfig> => {
  const feishu = readConfig().remoteBridge?.feishu;
  const globalCfg = feishu?.progressCard;
  const botCfg = configuredFeishuBots().find((bot) => bot.id === botId)?.progressCard;
  const cfg = { ...(globalCfg ?? {}), ...(botCfg ?? {}) };
  return {
    enabled: cfg.enabled ?? true,
    showPartialAnswer: cfg.showPartialAnswer ?? true,
    showToolEvents: cfg.showToolEvents ?? true,
  };
};

const allowedUsersForBot = (botId: string): string[] => {
  const feishu = readConfig().remoteBridge?.feishu;
  const bot = configuredFeishuBots().find((item) => item.id === botId);
  return bot?.allowedUserIds ?? (bot?.platform === "lark" ? [] : feishu?.allowedUserIds) ?? [];
};

const defaultCwdForBot = (botId?: string | null): string | null => {
  const cfg = readConfig().remoteBridge;
  const bot = configuredFeishuBots().find((item) => item.id === botId);
  return bot?.defaultCwd?.trim() || cfg?.defaultCwd || null;
};

const textWithoutBotMention = (text: string, mentions: {key?:string}[] = []): string => {
  for (const mention of mentions) if (mention.key) text = text.split(mention.key).join("");
  return text.trim();
};

const pickSenderId = (event: Record<string, any>): string | null => {
  const senderId = event.sender?.sender_id ?? {};
  return (
    senderId.open_id ??
    senderId.user_id ??
    senderId.union_id ??
    event.sender?.sender_type ??
    null
  );
};

const shouldHandleGroupMessage = (message: Record<string, any>): boolean => {
  const chatType = message.chat_type ?? message.chatType;
  if (chatType === "p2p") return true;
  if (Array.isArray(message.mentions) && message.mentions.length > 0) {
    return true;
  }
  return !!message.parent_id || !!message.root_id;
};

const resolveCwdFromAlias = (
  raw: string | undefined,
  botId?: string | null,
): string | null => {
  const cfg = readConfig().remoteBridge;
  if (!raw) return defaultCwdForBot(botId) ?? process.cwd();
  if (path.isAbsolute(raw)) return raw;
  const allowed = cfg?.allowedCwds ?? [];
  const found = allowed.find((cwd) => path.basename(cwd) === raw || cwd === raw);
  return found ?? defaultCwdForBot(botId);
};

const matchesProjectAlias = (project: KnownProject, value: string): boolean =>
  project.cwd === value ||
  path.basename(project.cwd) === value ||
  project.remark === value;

const resolveCwdFromAliasStrict = (
  raw: string | undefined,
  botId?: string | null,
): string | null => {
  const value = raw?.trim();
  if (!value) return null;
  if (path.isAbsolute(value)) return value;
  const cfg = readConfig().remoteBridge;
  const botDefaultCwd = defaultCwdForBot(botId);
  const candidates = [
    ...(cfg?.allowedCwds ?? []),
    ...(botDefaultCwd ? [botDefaultCwd] : []),
  ];
  const configured = candidates.find((cwd) => path.basename(cwd) === value || cwd === value);
  if (configured) return configured;
  const known = getKnownProjects().find((project) =>
    matchesProjectAlias(project, value),
  );
  return known?.cwd ?? null;
};

const splitFirstToken = (
  input: string,
): { first: string; rest: string } | null => {
  const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(input.trim());
  if (!match) return null;
  return { first: match[1], rest: (match[2] ?? "").trim() };
};

const resolveNewCommandInput = (
  input: string,
  botId?: string | null,
): { cwd: string | null | undefined; text: string } => {
  const parts = splitFirstToken(input);
  if (parts?.rest) {
    const cwd = resolveCwdFromAliasStrict(parts.first, botId);
    if (cwd) return { cwd, text: parts.rest };
  }
  return { cwd: resolveCwdFromAlias(undefined, botId), text: input.trim() };
};

const formatThreadLine = (thread: RemoteThread): string => {
  const project = thread.cwd ? path.basename(thread.cwd) : "unknown";
  const title = thread.title?.trim();
  return title
    ? `#${thread.shortId} · ${thread.status} · ${project} · ${truncateText(title, 30)}`
    : `#${thread.shortId} · ${thread.status} · ${project}`;
};

const normalizeThreadTarget = (target: string): string =>
  target.trim().replace(/^#/, "");

const truncateText = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;

const relativeTime = (iso: string | null): string => {
  if (!iso) return tr("未知时间", "Unknown time");
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diff = Math.max(0, Date.now() - ts);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return tr(`${seconds}s前`, `${seconds}s ago`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return tr(`${minutes}m前`, `${minutes}m ago`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tr(`${hours}h前`, `${hours}h ago`);
  const days = Math.floor(hours / 24);
  return tr(`${days}d前`, `${days}d ago`);
};

const TABLE_VISIBLE_COUNT = 10;

const threadStatusLabel = (status: RemoteThread["status"]): string => {
  switch (status) {
    case "pending":
      return tr("待处理", "Pending");
    case "queued":
      return tr("排队", "Queued");
    case "running":
      return tr("运行中", "Running");
    case "waiting_permission":
      return tr("待审批", "Awaiting approval");
    case "done":
      return tr("完成", "Done");
    case "failed":
      return tr("失败", "Failed");
    default:
      return status;
  }
};

const buildHelpText = (): string =>
  [
    tr("Claude Code 远程助手", "Claude Code Remote Bridge"),
    "",
    tr("常用：", "Common commands"),
    tr("/new <项目> <任务> 新建远程任务", "/new <project> <task> Start a task"),
    tr("/use <threadId> 切换当前聊天默认对话", "/use <threadId> Set this chat’s default thread"),
    tr("/status [threadId] 查看当前或指定对话状态", "/status [threadId] Check a thread"),
    tr("/projects 查看可用项目", "/projects List projects"),
    tr("/threads 查看最近对话", "/threads List recent threads"),
    tr("/sessions [项目] 查看最近本地 Claude 会话", "/sessions [project] List recent local Claude sessions"),
    "",
    tr("继续：", "Continue a task"),
    tr("普通消息 继续当前默认对话", "Send a message to continue the default thread."),
    tr("/continue <threadId> <任务> 继续指定对话", "/continue <threadId> <task> Continue a thread"),
    tr("/use-session <sessionId> 绑定本地 Claude 会话", "/use-session <sessionId> Link a local Claude session"),
    tr("/continue-session <sessionId> <任务> 继续本地 Claude 会话", "/continue-session <sessionId> <task> Resume a local Claude session"),
    "",
    tr("管理：", "Manage threads"),
    tr("/show <threadId> 查看对话详情", "/show <threadId> Show details"),
    tr("/stop [threadId] 停止当前或指定任务", "/stop [threadId] Stop a task"),
    "",
    tr("审批：", "Permissions"),
    tr("同意 <id>", "yes <id>"),
    tr("拒绝 <id>", "no <id>"),
    "",
    tr("兼容：以上命令也可以写成 /cc ...", "You can also prefix commands with /cc."),
  ].join("\n");

interface ProjectListResult {
  projects: KnownProject[];
  defaultCwd: string;
  allowedCwds: string[];
}

const listRemoteProjects = (botId?: string): ProjectListResult => {
  const cfg = readConfig().remoteBridge;
  const allowed = cfg?.allowedCwds ?? [];
  const defaultCwd = defaultCwdForBot(botId) ?? process.cwd();
  const knownProjects = getKnownProjects();
  const projectMap = new Map<string, KnownProject>();
  for (const project of knownProjects) projectMap.set(project.cwd, project);
  if (defaultCwd && !projectMap.has(defaultCwd)) {
    projectMap.set(defaultCwd, {
      cwd: defaultCwd,
      remark: null,
      lastSeen: new Date().toISOString(),
    });
  }
  for (const cwd of allowed) {
    if (!projectMap.has(cwd)) {
      projectMap.set(cwd, {
        cwd,
        remark: null,
        lastSeen: new Date().toISOString(),
      });
    }
  }

  const projects = [...projectMap.values()].sort((a, b) => {
    const aDefault = a.cwd === defaultCwd ? 1 : 0;
    const bDefault = b.cwd === defaultCwd ? 1 : 0;
    if (aDefault !== bDefault) return bDefault - aDefault;
    return Date.parse(b.lastSeen) - Date.parse(a.lastSeen);
  });
  return { projects, defaultCwd, allowedCwds: allowed };
};

const projectSourceLabel = (
  project: KnownProject,
  defaultCwd: string,
  allowedCwds: string[],
): string => {
  if (project.cwd === defaultCwd) return tr("默认", "Default");
  if (allowedCwds.includes(project.cwd)) return tr("固定", "Pinned");
  return tr("最近", "Recent");
};

const buildProjectsText = (botId?: string): string => {
  const { projects, defaultCwd, allowedCwds } = listRemoteProjects(botId);
  const lines = [tr("项目列表", "Projects")];
  lines.push(tr(`默认：${path.basename(defaultCwd)} — ${defaultCwd}`, `Default: ${path.basename(defaultCwd)} — ${defaultCwd}`));
  if (projects.length === 0) {
    lines.push(tr("暂无项目记录。先在 Dashboard 或 Claude Code 中运行一次项目。", "No projects yet. Run a project in the dashboard or Claude Code first."));
  } else {
    for (const project of projects.slice(0, 30)) {
      const alias = project.remark?.trim() || path.basename(project.cwd);
      const marker = projectSourceLabel(project, defaultCwd, allowedCwds);
      const remark = project.remark?.trim() ? tr(`（备注：${project.remark.trim()}）`, ` (Note: ${project.remark.trim()})`) : "";
      lines.push(`${marker} · ${alias} — ${project.cwd}${remark}`);
    }
    if (projects.length > 30) {
      lines.push(tr(`还有 ${projects.length - 30} 个项目未显示，请到 Dashboard 项目页查看。`, `View ${projects.length - 30} more projects in the dashboard.`));
    }
  }
  lines.push("");
  lines.push(tr("用法：/new <项目别名或备注> <prompt> 或 /new <prompt>", "Use /new <project alias or note> <prompt> or /new <prompt>."));
  if (allowedCwds.length > 0) {
    lines.push(tr("补充 allowedCwds 仍可用于启动未出现在项目列表里的固定目录。", "Use allowedCwds to add directories missing from the project list."));
  }
  return lines.join("\n");
};

const buildProjectsCard = (botId?: string): Record<string, unknown> => {
  const { projects, defaultCwd, allowedCwds } = listRemoteProjects(botId);
  const visibleProjects = projects.slice(0, TABLE_VISIBLE_COUNT);
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "div",
      text: plainText(tr(`默认：${path.basename(defaultCwd)} · ${defaultCwd}`, `Default: ${path.basename(defaultCwd)} · ${defaultCwd}`)),
    },
  ];

  if (projects.length === 0) {
    elements.push({
      tag: "div",
      text: plainText(tr("暂无项目记录。先在 Dashboard 或 Claude Code 中运行一次项目。", "No projects yet. Run a project in the dashboard or Claude Code first.")),
    });
  } else {
    elements.push({
      tag: "table",
      page_size: TABLE_VISIBLE_COUNT,
      row_height: "low",
      freeze_first_column: true,
      header_style: {
        text_align: "left",
        text_size: "normal",
        background_style: "none",
        text_color: "grey",
        bold: true,
        lines: 1,
      },
      columns: [
        {
          name: "alias",
          display_name: tr("项目", "Project"),
          data_type: "text",
          width: "150px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "source",
          display_name: tr("来源", "Source"),
          data_type: "text",
          width: "70px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "cwd",
          display_name: tr("路径", "Path"),
          data_type: "text",
          width: "260px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "seen",
          display_name: tr("最近", "Recent"),
          data_type: "text",
          width: "80px",
          vertical_align: "top",
          horizontal_align: "left",
        },
      ],
      rows: visibleProjects.map((project) => ({
        alias: compactText(project.remark?.trim() || path.basename(project.cwd), 18),
        source: projectSourceLabel(project, defaultCwd, allowedCwds),
        cwd: compactText(project.cwd, 38),
        seen: relativeTime(project.lastSeen),
      })),
    });
  }

  if (projects.length > TABLE_VISIBLE_COUNT) {
    elements.push({
      tag: "div",
      text: plainText(tr(`还有 ${projects.length - TABLE_VISIBLE_COUNT} 个项目未显示，请到 Dashboard 项目页查看。`, `View ${projects.length - TABLE_VISIBLE_COUNT} more projects in the dashboard.`)),
    });
  }
  elements.push({
    tag: "div",
    text: plainText(tr("用法：/new <项目别名或备注> <prompt> · /new <prompt>", "/new <project alias or note> <prompt> · /new <prompt>")),
  });

  return {
    config: {
      wide_screen_mode: true,
    },
    header: {
      template: "grey",
      title: {
        tag: "plain_text",
        content: tr("项目列表", "Projects"),
      },
    },
    elements,
  };
};

const shortSessionId = (sessionId: string): string => sessionId.slice(0, 8);

const sessionProjectName = (session: SessionSummary): string =>
  session.remark?.trim() ||
  (session.cwd ? path.basename(session.cwd) : "unknown");

const sessionTitle = (session: SessionSummary): string =>
  session.title?.trim() || session.lastEventName || tr("无标题", "Untitled");

const sessionItemTitleText = (session: SessionSummary): string =>
  session.title?.trim() || shortSessionId(session.sessionId);

const sessionLastEventText = (session: SessionSummary): string =>
  session.lastEventName?.trim() || "—";

const sessionLastReplyText = (session: SessionSummary): string | null => {
  const value = session.lastAssistantMessage?.trim();
  return value ? value : null;
};

const compactText = (value: string, max: number): string =>
  truncateText(value.replace(/\s+/g, " ").trim(), max);

const SESSION_LIST_VISIBLE_COUNT = 10;

const plainText = (content: string): Record<string, string> => ({
  tag: "plain_text",
  content,
});

const sessionSummaryText = (session: SessionSummary): string => {
  const lastReply = sessionLastReplyText(session);
  return lastReply
    ? compactText(lastReply, 10)
    : compactText(sessionLastEventText(session), 16);
};

const normalizeSessionTarget = (target: string): string =>
  target.trim().replace(/^#/, "").replace(/^session[:：]?/i, "");

const listLocalSessions = (filter?: string): SessionSummary[] => {
  const needle = filter?.trim().toLowerCase();
  return recentSessions(undefined, 200)
    .filter((session) => {
      if (!needle) return true;
      return [
        session.sessionId,
        shortSessionId(session.sessionId),
        session.cwd ?? "",
        session.remark ?? "",
        path.basename(session.cwd ?? ""),
        session.title ?? "",
      ].some((item) => item.toLowerCase().includes(needle));
    })
    .slice(0, 30);
};

const resolveLocalSession = (
  target: string,
): { session: SessionSummary | null; error: string | null } => {
  const value = normalizeSessionTarget(target);
  if (!value) return { session: null, error: tr("sessionId 不能为空", "Enter a session ID.") };
  const sessions = recentSessions(undefined, 200);
  const exact = sessions.find((session) => session.sessionId === value);
  if (exact) return { session: exact, error: null };
  const prefixMatches = sessions.filter(
    (session) =>
      session.sessionId.startsWith(value) ||
      shortSessionId(session.sessionId) === value,
  );
  if (prefixMatches.length === 1) {
    return { session: prefixMatches[0], error: null };
  }
  if (prefixMatches.length > 1) {
    return {
      session: null,
      error: `${tr("session 前缀不唯一：", "Ambiguous session prefix: ")}${value}\n${prefixMatches
        .slice(0, 5)
        .map((session) => `- ${shortSessionId(session.sessionId)} · ${sessionProjectName(session)} · ${sessionTitle(session)}`)
        .join("\n")}`,
    };
  }
  return { session: null, error: tr(`找不到本地 Claude session：${target}`, `Local Claude session not found: ${target}`) };
};

interface FeishuContext {
  botId: string;
  chatId: string;
  senderId: string | null;
  sourceThreadId: string;
}

const attachLocalSessionToFeishu = (
  target: string,
  context: FeishuContext,
): { thread: RemoteThread | null; session: SessionSummary | null; error: string | null } => {
  const resolved = resolveLocalSession(target);
  if (!resolved.session) {
    return { thread: null, session: null, error: resolved.error };
  }
  const session = resolved.session;
  const cwd = session.cwd ?? defaultCwdForBot(context.botId);
  if (!cwd) {
    return {
      thread: null,
      session,
      error: tr(`本地 session ${shortSessionId(session.sessionId)} 缺少 cwd，无法在 CLI 模式续上。`, `Local session ${shortSessionId(session.sessionId)} has no working directory. CLI resume is unavailable.`),
    };
  }
  const thread = attachRemoteSession({
    source: "feishu",
    cwd,
    claudeSessionId: session.sessionId,
    title: session.title ?? tr(`本地会话 ${shortSessionId(session.sessionId)}`, `Local session ${shortSessionId(session.sessionId)}`),
    sourceThreadId: context.sourceThreadId,
    sourceChatId: context.chatId,
    sourceUserId: context.senderId,
    sourceBotId: context.botId,
  });
  return { thread, session, error: null };
};

const buildSessionsText = (filter?: string): string => {
  const sessions = listLocalSessions(filter);
  const lines = [
    filter?.trim()
      ? tr(`最近本地 Claude 会话 · ${filter.trim()}`, `Recent local Claude sessions · ${filter.trim()}`)
      : tr("最近本地 Claude 会话", "Recent local Claude sessions"),
  ];
  if (sessions.length === 0) {
    lines.push(tr("暂无可用本地会话。先在本机 Claude Code 里产生 hook 记录。", "No local sessions yet. Run Claude Code with hooks enabled on this computer."));
    return lines.join("\n");
  }
  for (const session of sessions.slice(0, SESSION_LIST_VISIBLE_COUNT)) {
    lines.push([
      `${shortSessionId(session.sessionId)} · ${sessionProjectName(session)} · ${relativeTime(session.lastEventAt)}`,
      compactText(sessionItemTitleText(session), 22),
      sessionSummaryText(session),
    ].join(" · "));
  }
  if (sessions.length > SESSION_LIST_VISIBLE_COUNT) {
    lines.push(tr(`还有 ${sessions.length - SESSION_LIST_VISIBLE_COUNT} 个会话未显示，可用 /sessions <项目> 过滤。`, `${sessions.length - SESSION_LIST_VISIBLE_COUNT} more sessions. Filter with /sessions <project>.`));
  }
  lines.push("");
  lines.push(tr("用法：/use-session <session前缀> 绑定后，普通消息会继续这个本地会话。", "Use /use-session <session prefix> to continue a local session with ordinary messages."));
  lines.push(tr("也可以：/continue-session <session前缀> <任务>", "Or use /continue-session <session prefix> <task>."));
  return lines.join("\n");
};

const buildSessionsCard = (filter?: string): Record<string, unknown> => {
  const sessions = listLocalSessions(filter);
  const title = filter?.trim()
    ? tr(`最近本地 Claude 会话 · ${filter.trim()}`, `Recent local Claude sessions · ${filter.trim()}`)
    : tr("最近本地 Claude 会话", "Recent local Claude sessions");
  const visibleSessions = sessions.slice(0, SESSION_LIST_VISIBLE_COUNT);
  const elements: Array<Record<string, unknown>> = [];

  if (sessions.length === 0) {
    elements.push({
      tag: "div",
      text: plainText(tr("暂无可用本地会话。先在本机 Claude Code 里产生 hook 记录。", "No local sessions yet. Run Claude Code with hooks enabled on this computer.")),
    });
  } else {
    elements.push({
      tag: "table",
      page_size: SESSION_LIST_VISIBLE_COUNT,
      row_height: "low",
      freeze_first_column: true,
      header_style: {
        text_align: "left",
        text_size: "normal",
        background_style: "none",
        text_color: "grey",
        bold: true,
        lines: 1,
      },
      columns: [
        {
          name: "sid",
          display_name: tr("会话", "Session"),
          data_type: "text",
          width: "90px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "project",
          display_name: tr("项目", "Project"),
          data_type: "text",
          width: "110px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "time",
          display_name: tr("时间", "Time"),
          data_type: "text",
          width: "80px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "title",
          display_name: tr("标题", "Title"),
          data_type: "text",
          width: "180px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "summary",
          display_name: tr("最后回复", "Last reply"),
          data_type: "text",
          width: "150px",
          vertical_align: "top",
          horizontal_align: "left",
        },
      ],
      rows: visibleSessions.map((session) => ({
        sid: shortSessionId(session.sessionId),
        project: sessionProjectName(session),
        time: relativeTime(session.lastEventAt),
        title: compactText(sessionItemTitleText(session), 22),
        summary: sessionSummaryText(session),
      })),
    });
  }

  if (sessions.length > SESSION_LIST_VISIBLE_COUNT) {
    elements.push({
      tag: "div",
      text: plainText(
        tr(`还有 ${sessions.length - SESSION_LIST_VISIBLE_COUNT} 个会话未显示，可用 /sessions <项目> 过滤。`, `${sessions.length - SESSION_LIST_VISIBLE_COUNT} more sessions. Filter with /sessions <project>.`),
      ),
    });
  }
  elements.push({
    tag: "div",
    text: plainText(tr("用法：/use-session <session前缀> · /continue-session <session前缀> <任务>", "/use-session <session prefix> · /continue-session <session prefix> <task>")),
  });

  return {
    config: {
      wide_screen_mode: true,
    },
    header: {
      template: "grey",
      title: {
        tag: "plain_text",
        content: title,
      },
    },
    elements,
  };
};

const buildUseSessionText = (
  target: string,
  context: FeishuContext,
): string => {
  const result = attachLocalSessionToFeishu(target, context);
  if (!result.thread || !result.session) {
    return result.error ?? tr(`无法绑定本地 session：${target}`, `Cannot link local session: ${target}`);
  }
  return [
    tr(`已绑定本地 Claude 会话：${shortSessionId(result.session.sessionId)}`, `Linked local Claude session: ${shortSessionId(result.session.sessionId)}`),
    tr(`当前远程对话：#${result.thread.shortId}`, `Current thread: #${result.thread.shortId}`),
    tr(`项目：${sessionProjectName(result.session)}`, `Project: ${sessionProjectName(result.session)}`),
    tr("后续普通消息会继续这个本地会话。", "Send a message to continue this local session."),
  ].join("\n");
};

const isThreadVisibleToSource = (
  thread: RemoteThread,
  context: Pick<FeishuContext, "botId" | "chatId" | "senderId">,
): boolean => {
  if (thread.source !== "feishu") return false;
  const owner = thread.sourceBotId ?? legacyFeishuOwner(readConfig().remoteBridge?.feishu?.bots);
  if (!owner || owner !== context.botId) return false;
  if (thread.sourceChatId && thread.sourceChatId !== context.chatId) return false;
  if (thread.sourceUserId && thread.sourceUserId !== context.senderId) return false;
  return true;
};

const findActiveThreadForSource = (context: FeishuContext): RemoteThread | null => {
  const exact = findLatestRemoteThreadForSource({
    source: "feishu",
    sourceBotId: context.botId,
    sourceThreadId: context.sourceThreadId,
    sourceChatId: context.chatId,
    sourceUserId: context.senderId,
  });
  if (exact) return exact;
  return findLatestRemoteThreadForSource({
    source: "feishu",
    sourceBotId: context.botId,
    sourceChatId: context.chatId,
    sourceUserId: context.senderId,
  });
};

const findVisibleThreadByTarget = (
  target: string,
  context: Pick<FeishuContext, "botId" | "chatId" | "senderId">,
): RemoteThread | null => {
  const thread = getRemoteThread(normalizeThreadTarget(target));
  if (!thread || !isThreadVisibleToSource(thread, context)) return null;
  return thread;
};

const listVisibleThreads = (
  context: Pick<FeishuContext, "botId" | "chatId" | "senderId">,
  limit = 10,
): RemoteThread[] =>
  queryRemoteThreads({ source: "feishu", limit: 80 }).threads
    .filter((thread) => isThreadVisibleToSource(thread, context))
    .slice(0, limit);

const buildThreadDetailText = (thread: RemoteThread): string => {
  const messages = queryRemoteMessages({ threadId: thread.id, limit: 80 }).messages;
  const recent = messages.slice(-5);
  const lines = [
    tr(`远程对话 #${thread.shortId}`, `Remote thread #${thread.shortId}`),
    tr(`状态：${thread.status}`, `Status: ${thread.status}`),
    tr(`项目：${thread.cwd ? path.basename(thread.cwd) : "unknown"}`, `Project: ${thread.cwd ? path.basename(thread.cwd) : "unknown"}`),
    tr(`路径：${thread.cwd ?? "unknown"}`, `Path: ${thread.cwd ?? "unknown"}`),
    tr(`Session：${thread.claudeSessionId ?? "暂无"}`, `Session: ${thread.claudeSessionId ?? "none"}`),
    tr(`最近更新：${relativeTime(thread.updatedAt)}`, `Updated: ${relativeTime(thread.updatedAt)}`),
  ];
  if (thread.title) lines.push(tr(`标题：${thread.title}`, `Title: ${thread.title}`));
  if (recent.length > 0) {
    lines.push("", tr("最近消息：", "Recent messages"));
    for (const message of recent) {
      const direction =
        message.direction === "inbound"
          ? tr("用户", "User")
          : message.direction === "outbound"
            ? "Claude"
            : message.direction;
      lines.push(
        `${direction}：${truncateText(message.text.replace(/\s+/g, " "), 80)}`,
      );
    }
  }
  return lines.join("\n");
};

const buildStatusText = (context: FeishuContext & { target?: string }): string => {
  if (context.target) {
    const thread = findVisibleThreadByTarget(context.target, context);
    return thread
      ? [
          buildThreadDetailText(thread),
          "",
          ...buildFeishuStatusContextLines({
            platform: runtimes.get(context.botId)?.bot.platform,
            senderId: context.senderId,
            chatId: context.chatId,
            sourceThreadId: context.sourceThreadId,
            remoteThreadId: thread.id,
            remoteThreadShortId: thread.shortId,
          }),
        ].join("\n")
      : tr(`找不到远程对话：${context.target}`, `Thread not found: ${context.target}`);
  }
  const cfg = readConfig().remoteBridge;
  const active = findActiveThreadForSource(context);
  const instances = queryRemoteChannelInstances({ limit: 5 });
  const recent = listVisibleThreads(context, 5);
  const lines = [
    tr("远程状态", "Remote Bridge status"),
    tr(`Bridge：${cfg?.enabled ? "已启用" : "未启用"} · ${cfg?.deliveryMode ?? "cli"}`, `Bridge: ${cfg?.enabled ? "enabled" : "disabled"} · ${cfg?.deliveryMode ?? "cli"}`),
    tr(`在线 channel：${instances.length}`, `Connected channels: ${instances.length}`),
    active ? tr(`当前默认：${formatThreadLine(active)}`, `Default thread: ${formatThreadLine(active)}`) : tr("当前默认：暂无", "Default thread: none"),
  ];
  lines.push(
    "",
    ...buildFeishuStatusContextLines({
      platform: runtimes.get(context.botId)?.bot.platform,
      senderId: context.senderId,
      chatId: context.chatId,
      sourceThreadId: context.sourceThreadId,
      remoteThreadId: active?.id,
      remoteThreadShortId: active?.shortId,
    }),
  );
  if (recent.length > 0) {
    lines.push("");
    lines.push(tr("最近对话：", "Recent threads"));
    for (const thread of recent) lines.push(formatThreadLine(thread));
  }
  return lines.join("\n");
};

const parseThreadStatusFilter = (filter: string | undefined): RemoteThread["status"] | null => {
  const normalized = filter?.trim().toLowerCase();
  const validStatuses = new Set<RemoteThread["status"]>([
    "pending",
    "queued",
    "running",
    "waiting_permission",
    "done",
    "failed",
  ]);
  return normalized && validStatuses.has(normalized as RemoteThread["status"])
    ? (normalized as RemoteThread["status"])
    : null;
};

const listThreadsForDisplay = (
  filter: string | undefined,
  context: Pick<FeishuContext, "botId" | "chatId" | "senderId">,
  limit = 30,
): { statusFilter: RemoteThread["status"] | null; threads: RemoteThread[] } => {
  const statusFilter = parseThreadStatusFilter(filter);
  const threads = listVisibleThreads(context, limit).filter((thread) =>
    statusFilter ? thread.status === statusFilter : true,
  );
  return { statusFilter, threads };
};

const buildThreadsText = (
  filter: string | undefined,
  context: Pick<FeishuContext, "botId" | "chatId" | "senderId">,
): string => {
  const { statusFilter, threads } = listThreadsForDisplay(filter, context, 30);
  const lines = [
    statusFilter ? tr(`最近远程对话 · ${threadStatusLabel(statusFilter)}`, `Recent remote threads · ${threadStatusLabel(statusFilter)}`) : tr("最近远程对话", "Recent remote threads"),
  ];
  if (threads.length === 0) {
    lines.push(tr("暂无可见远程对话。用 /new <项目> <任务> 新建一个。", "No threads yet. Use /new <project> <task> to start one."));
    return lines.join("\n");
  }
  for (const thread of threads.slice(0, TABLE_VISIBLE_COUNT)) {
    lines.push(`${formatThreadLine(thread)} · ${relativeTime(thread.updatedAt)}`);
  }
  if (threads.length > TABLE_VISIBLE_COUNT) {
    lines.push(tr(`还有 ${threads.length - TABLE_VISIBLE_COUNT} 个对话未显示，可用 /threads <状态> 过滤。`, `${threads.length - TABLE_VISIBLE_COUNT} more threads. Filter with /threads <status>.`));
  }
  lines.push("", tr("用法：/use <threadId> 切换默认对话，/show <threadId> 查看详情。", "Use /use <threadId> to set the default thread or /show <threadId> for details."));
  return lines.join("\n");
};

const buildThreadsCard = (
  filter: string | undefined,
  context: Pick<FeishuContext, "botId" | "chatId" | "senderId">,
): Record<string, unknown> => {
  const { statusFilter, threads } = listThreadsForDisplay(filter, context, 30);
  const visibleThreads = threads.slice(0, TABLE_VISIBLE_COUNT);
  const elements: Array<Record<string, unknown>> = [];

  if (threads.length === 0) {
    elements.push({
      tag: "div",
      text: plainText(tr("暂无可见远程对话。用 /new <项目> <任务> 新建一个。", "No threads yet. Use /new <project> <task> to start one.")),
    });
  } else {
    elements.push({
      tag: "table",
      page_size: TABLE_VISIBLE_COUNT,
      row_height: "low",
      freeze_first_column: true,
      header_style: {
        text_align: "left",
        text_size: "normal",
        background_style: "none",
        text_color: "grey",
        bold: true,
        lines: 1,
      },
      columns: [
        {
          name: "thread",
          display_name: tr("对话", "Thread"),
          data_type: "text",
          width: "90px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "status",
          display_name: tr("状态", "Status"),
          data_type: "text",
          width: "80px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "project",
          display_name: tr("项目", "Project"),
          data_type: "text",
          width: "120px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "updated",
          display_name: tr("更新", "Updated"),
          data_type: "text",
          width: "80px",
          vertical_align: "top",
          horizontal_align: "left",
        },
        {
          name: "title",
          display_name: tr("标题", "Title"),
          data_type: "text",
          width: "220px",
          vertical_align: "top",
          horizontal_align: "left",
        },
      ],
      rows: visibleThreads.map((thread) => ({
        thread: `#${thread.shortId}`,
        status: threadStatusLabel(thread.status),
        project: thread.cwd ? compactText(path.basename(thread.cwd), 16) : "unknown",
        updated: relativeTime(thread.updatedAt),
        title: compactText(
          thread.title?.trim() || thread.cwd || thread.id,
          28,
        ),
      })),
    });
  }

  if (threads.length > TABLE_VISIBLE_COUNT) {
    elements.push({
      tag: "div",
      text: plainText(tr(`还有 ${threads.length - TABLE_VISIBLE_COUNT} 个对话未显示，可用 /threads <状态> 过滤。`, `${threads.length - TABLE_VISIBLE_COUNT} more threads. Filter with /threads <status>.`)),
    });
  }
  elements.push({
    tag: "div",
    text: plainText(tr("用法：/use <threadId> 切换默认对话 · /show <threadId> 查看详情", "/use <threadId> Set the default thread · /show <threadId> Show details")),
  });

  return {
    config: {
      wide_screen_mode: true,
    },
    header: {
      template: "grey",
      title: {
        tag: "plain_text",
        content: statusFilter
          ? tr(`最近远程对话 · ${threadStatusLabel(statusFilter)}`, `Recent remote threads · ${threadStatusLabel(statusFilter)}`)
          : tr("最近远程对话", "Recent remote threads"),
      },
    },
    elements,
  };
};

const buildUseThreadText = (
  target: string,
  context: FeishuContext,
): string => {
  const thread = findVisibleThreadByTarget(target, context);
  if (!thread) {
    return tr(`找不到可切换的远程对话：${target}`, `Cannot switch to thread: ${target}`);
  }
  const updated = updateRemoteThread(thread.id, {
    sourceThreadId: context.sourceThreadId,
    sourceChatId: context.chatId,
    sourceUserId: context.senderId,
    sourceBotId: context.botId,
  });
  return tr(`已切换当前聊天默认对话：${formatThreadLine(updated ?? thread)}`, `Default thread for this chat: ${formatThreadLine(updated ?? thread)}`);
};

const buildShowThreadText = (
  target: string,
  context: Pick<FeishuContext, "botId" | "chatId" | "senderId">,
): string => {
  const thread = findVisibleThreadByTarget(target, context);
  return thread ? buildThreadDetailText(thread) : tr(`找不到远程对话：${target}`, `Thread not found: ${target}`);
};

const buildStopThreadText = (
  target: string | undefined,
  context: FeishuContext,
): string => {
  const thread = target
    ? findVisibleThreadByTarget(target, context)
    : findActiveThreadForSource(context);
  if (!thread) {
    return target
      ? tr(`找不到可停止的远程对话：${target}`, `Cannot stop thread: ${target}`)
      : tr("当前聊天没有默认远程对话。先用 /threads 查看，或用 /use <threadId> 切换。", "No default thread in this chat. List threads with /threads or select one with /use <threadId>.");
  }
  const result = stopRemoteThread(thread.id);
  return result.message;
};

const buildUnknownCommandText = (name: string): string =>
  [
    tr(`未知远程命令：/${name}`, `Unknown command: /${name}`),
    tr("可用命令：/help、/new、/continue、/use、/status、/projects、/threads、/sessions、/use-session、/continue-session、/show、/stop", "Commands: /help, /new, /continue, /use, /status, /projects, /threads, /sessions, /use-session, /continue-session, /show, /stop"),
    tr("如果想把斜杠内容原样发给 Claude，可以先用普通文字说明，例如：请处理这个命令文本：/xxx", "To pass a slash command to Claude as text, add a prompt first, such as “Explain /xxx”."),
  ].join("\n");

const commandToDirectReply = (
  command: FeishuRemoteCommand,
  context: FeishuContext,
): string | null => {
  switch (command.kind) {
    case "help":
      return buildHelpText();
    case "projects":
      return buildProjectsText(context.botId);
    case "sessions":
      return buildSessionsText(command.filter);
    case "useSession":
      return buildUseSessionText(command.target, context);
    case "status":
      return buildStatusText({ ...context, target: command.target });
    case "threads":
      return buildThreadsText(command.filter, context);
    case "show":
      return buildShowThreadText(command.target, context);
    case "stop":
      return buildStopThreadText(command.target, context);
    case "use":
      return buildUseThreadText(command.target, context);
    case "unknown":
      return buildUnknownCommandText(command.name);
    case "new":
    case "continue":
    case "continueSession":
      return null;
  }
};

const sendFeishuText = async (
  botId: string | null | undefined,
  chatId: string,
  text: string,
  uuid?: string,
): Promise<string | null> => {
  const runtime = runtimeForBot(botId);
  if (!runtime) return null;
  const content = JSON.stringify({ text });
  const result = await runtime.client.im.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: chatId,
      msg_type: "text",
      uuid,
      content,
    },
  });
  assertFeishuOk(result,tr("发送文本", "Send text"));
  return result.data?.message_id ?? null;
};

export const sendFeishuFileToThread = async (input: {
  thread: RemoteThread;
  filePath: string;
  fileName?: string | null;
  text?: string | null;
}): Promise<{ fileKey: string; messageId: string | null }> => {
  if (runtimes.size === 0) startFeishuRemoteBridge();
  const runtime = runtimeForBot(input.thread.sourceBotId);
  if (!runtime) throw new Error(tr("飞书或 Lark 自建应用未启用或缺少 App ID / App Secret", "Enable the app and configure its App ID and App Secret."));
  if (input.thread.source !== "feishu" || !input.thread.sourceChatId) {
    throw new Error(tr("此对话不属于飞书或 Lark", "This thread is not a Feishu or Lark conversation."));
  }

  const note = input.text?.trim();
  if (note) {
    await sendFeishuText(
      runtime.bot.id,
      input.thread.sourceChatId,
      note,
    );
  }

  const uploadResult = await runtime.client.im.v1.file.create({
    data: {
      file_type: "stream",
      file_name: input.fileName?.trim() || path.basename(input.filePath),
      file: fs.createReadStream(input.filePath),
    },
  });
  const uploaded = uploadResult as
    | { file_key?: string; data?: { file_key?: string } }
    | null;
  const fileKey = uploaded?.file_key ?? uploaded?.data?.file_key;
  if (!fileKey) throw new Error(tr("文件上传后未返回 file_key", "Upload completed without a file_key."));

  const result = await runtime.client.im.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: input.thread.sourceChatId,
      msg_type: "file",
      content: JSON.stringify({ file_key: fileKey }),
    },
  });
  assertFeishuOk(result, "send file message");
  return {
    fileKey,
    messageId: result.data?.message_id ?? null,
  };
};

const assertFeishuOk = (
  result: { code?: number; msg?: string },
  action: string,
): void => {
  if (typeof result.code === "number" && result.code !== 0) {
    throw new Error(`${action} failed: ${result.msg ?? result.code}`);
  }
};

const describeFeishuError = (err: unknown): string => {
  if (!err || typeof err !== "object") {
    return err instanceof Error ? err.message : String(err);
  }
  const record = err as {
    message?: unknown;
    response?: { status?: unknown; data?: unknown };
    code?: unknown;
  };
  const status =
    typeof record.response?.status === "number"
      ? `status ${record.response.status}`
      : null;
  const data = record.response?.data;
  const detail =
    typeof data === "string"
      ? data
      : data
        ? JSON.stringify(data)
        : typeof record.message === "string"
          ? record.message
          : String(err);
  return [status, detail].filter(Boolean).join(": ");
};

const sendFeishuCard = async (input: {
  botId?: string | null;
  chatId: string;
  card: Record<string, unknown>;
  action?: string;
}): Promise<string | null> => {
  const runtime = runtimeForBot(input.botId);
  if (!runtime) return null;
  const content = JSON.stringify(input.card);
  const result = await runtime.client.im.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: input.chatId,
      msg_type: "interactive",
      content,
    },
  });
  assertFeishuOk(result, input.action ?? "send card");
  return result.data?.message_id ?? null;
};

const sendCommandCard = async (input: {
  botId: string | null | undefined;
  chatId: string;
  card: Record<string, unknown>;
  fallbackText: string;
  action: string;
}): Promise<void> => {
  try {
    await sendFeishuCard({
      botId: input.botId,
      chatId: input.chatId,
      card: input.card,
      action: input.action,
    });
  } catch (err) {
    console.warn(`[feishu] ${input.action} failed: ${describeFeishuError(err)}`);
    await sendFeishuText(input.botId, input.chatId, input.fallbackText);
  }
};

const sendProjectsCard = async (
  botId: string | null | undefined,
  chatId: string,
): Promise<void> =>
  sendCommandCard({
    botId,
    chatId,
    card: buildProjectsCard(botId ?? undefined),
    fallbackText: buildProjectsText(botId ?? undefined),
    action: "send projects card",
  });

const sendSessionsCard = async (
  botId: string | null | undefined,
  chatId: string,
  filter?: string,
): Promise<void> =>
  sendCommandCard({
    botId,
    chatId,
    card: buildSessionsCard(filter),
    fallbackText: buildSessionsText(filter),
    action: "send sessions card",
  });

const sendThreadsCard = async (
  botId: string | null | undefined,
  chatId: string,
  context: Pick<FeishuContext, "botId" | "chatId" | "senderId">,
  filter?: string,
): Promise<void> =>
  sendCommandCard({
    botId,
    chatId,
    card: buildThreadsCard(filter, context),
    fallbackText: buildThreadsText(filter, context),
    action: "send threads card",
  });

const patchFeishuCard = async (
  botId: string | null | undefined,
  providerMessageId: string,
  card: Record<string, unknown>,
): Promise<void> => {
  const runtime = runtimeForBot(botId);
  if (!runtime) return;
  const result = await runtime.client.im.v1.message.patch({
    path: { message_id: providerMessageId },
    data: { content: JSON.stringify(card) },
  });
  assertFeishuOk(result, "patch progress card");
};

const msUntilNextPatch = (
  card: RemoteMessageCard,
): number => {
  if (!card.lastPatchedAt) return 0;
  return Math.max(0, PATCH_MIN_INTERVAL_MS - (Date.now() - Date.parse(card.lastPatchedAt)));
};

const clearScheduledCardPatch = (cardId: string): void => {
  const timer = cardPatchTimers.get(cardId);
  if (!timer) return;
  clearTimeout(timer);
  cardPatchTimers.delete(cardId);
};

const scheduleTrailingCardPatch = (cardId: string, delayMs: number): void => {
  if (cardPatchTimers.has(cardId)) return;
  const timer = setTimeout(() => {
    cardPatchTimers.delete(cardId);
    const latest = updateRemoteMessageCard(cardId, {});
    const snapshot = latest?.lastSnapshot as RemoteProgressSnapshot | null | undefined;
    if (!latest || !snapshot) return;
    void patchStoredProgressCard(latest, snapshot, true);
  }, Math.max(0, delayMs));
  cardPatchTimers.set(cardId, timer);
};

const enqueueCardPatch = (
  cardId: string,
  task: () => Promise<RemoteMessageCard | null>,
): Promise<RemoteMessageCard | null> => {
  const previous = cardPatchQueues.get(cardId) ?? Promise.resolve(null);
  const next = previous
    .catch(() => null)
    .then(task)
    .finally(() => {
      if (cardPatchQueues.get(cardId) === next) {
        cardPatchQueues.delete(cardId);
      }
    });
  cardPatchQueues.set(cardId, next);
  return next;
};

const patchStoredProgressCard = async (
  card: RemoteMessageCard,
  snapshot: RemoteProgressSnapshot,
  force = false,
): Promise<RemoteMessageCard | null> => {
  const stored = updateRemoteMessageCard(card.id, {
    status: snapshot.status,
    lastSnapshot: snapshot,
  });
  const current = stored ?? card;
  if (current.error && !force) {
    return current;
  }
  if (!current.providerMessageId) {
    return current;
  }
  if (force) {
    clearScheduledCardPatch(current.id);
  }
  if (cardPatchQueues.has(current.id) && !force) {
    scheduleTrailingCardPatch(current.id, PATCH_MIN_INTERVAL_MS);
    return current;
  }
  const waitBeforePatch = msUntilNextPatch(current);
  if (!force && waitBeforePatch > 0) {
    scheduleTrailingCardPatch(current.id, waitBeforePatch);
    return current;
  }

  return enqueueCardPatch(current.id, async () => {
    let latest = updateRemoteMessageCard(current.id, {}) ?? current;
    if (latest.error && !force) {
      return latest;
    }
    if (!latest.providerMessageId) {
      return latest;
    }
    const waitMs = msUntilNextPatch(latest);
    if (waitMs > 0) {
      if (!force) {
        scheduleTrailingCardPatch(latest.id, waitMs);
        return latest;
      }
      await sleep(waitMs);
      latest = updateRemoteMessageCard(current.id, {}) ?? latest;
      if (!latest.providerMessageId) return latest;
    }

    try {
      await patchFeishuCard(
        latest.sourceBotId,
        latest.providerMessageId,
        buildFeishuProgressCard(snapshot, progressCardConfig(latest.sourceBotId)),
      );
      const updated = updateRemoteMessageCard(latest.id, {
        status: snapshot.status,
        lastSnapshot: snapshot,
        lastPatchedAt: new Date().toISOString(),
        error: null,
      });
      cardPatchFailureNotified.delete(latest.id);
      return updated;
    } catch (err) {
      const error = describeFeishuError(err);
      const failed = updateRemoteMessageCard(latest.id, { error });
      if (!cardPatchFailureNotified.has(latest.id) && !latest.error && latest.chatId) {
        cardPatchFailureNotified.add(latest.id);
        await sendFeishuText(
          latest.sourceBotId,
          latest.chatId,
          tr(`进度卡片更新失败，后续将降级为文本：${error}`, `Progress card update failed. Switching to text: ${error}`),
        );
      }
      return failed;
    }
  });
};

const sendFinalReplyText = async (
  botId: string | null | undefined,
  chatId: string,
  thread: RemoteThread,
  text: string,
): Promise<string[]> => {
  const refs: string[] = [];
  const chunks = splitFeishuText(text);
  for (let i = 0; i < chunks.length; i += 1) {
    const body =
      chunks.length > 1
        ? tr(`#${thread.shortId} 回复 ${i + 1}/${chunks.length}\n${chunks[i]}`, `#${thread.shortId} Reply ${i + 1}/${chunks.length}\n${chunks[i]}`)
        : chunks[i];
    const ref = await sendFeishuText(botId, chatId, body);
    if (ref) refs.push(ref);
  }
  return refs;
};

const createProgressCardForInbound = async (input: {
  thread: RemoteThread;
  message: RemoteMessage;
  botId: string | null;
  chatId: string;
}): Promise<void> => {
  if (!progressCardConfig(input.botId).enabled) return;
  if (getRemoteMessageCardByInbound(input.message.id)) return;
  const ts = new Date().toISOString();
  const snapshot =
    getRemoteProgressSnapshot(input.message.id) ??
    ({
      threadId: input.thread.id,
      shortId: input.thread.shortId,
      inboundMessageId: input.message.id,
      source: input.thread.source,
      cwd: input.thread.cwd,
      project: input.thread.cwd ? path.basename(input.thread.cwd) : "unknown",
      prompt: input.message.text,
      status: "queued",
      phase: tr("已接收，等待执行", "Waiting to start"),
      events: [tr("已接收远程消息", "Remote message received")],
      tools: [],
      answerPreview: "",
      finalText: "",
      error: null,
      startedAt: ts,
      updatedAt: ts,
      elapsedMs: 0,
    } satisfies RemoteProgressSnapshot);

  let card = createRemoteMessageCard({
    threadId: input.thread.id,
    inboundMessageId: input.message.id,
    provider: "feishu",
    sourceBotId: input.botId,
    chatId: input.chatId,
    status: snapshot.status,
    lastSnapshot: snapshot,
  });

  try {
    const providerMessageId = await sendFeishuCard({
      botId: input.botId,
      chatId: input.chatId,
      card: buildFeishuProgressCard(snapshot, progressCardConfig(input.botId)),
    });
    card =
      updateRemoteMessageCard(card.id, {
        providerMessageId,
        status: snapshot.status,
        lastSnapshot: snapshot,
        lastPatchedAt: new Date().toISOString(),
        error: null,
      }) ?? card;
    const latest = getRemoteProgressSnapshot(input.message.id);
    if (latest) await patchStoredProgressCard(card, latest);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    updateRemoteMessageCard(card.id, { error, status: "failed" });
    await sendFeishuText(
      input.botId,
      input.chatId,
      tr(`已开始执行，但进度卡片发送失败 · #${input.thread.shortId}\n${error}`, `Task started but the progress card failed · #${input.thread.shortId}\n${error}`),
    );
  }
};

const handleRemoteProgress = async (
  snapshot: RemoteProgressSnapshot,
): Promise<void> => {
  if (snapshot.source !== "feishu") return;
  const card = getRemoteMessageCardByInbound(snapshot.inboundMessageId);
  if (!card) return;
  if (!progressCardConfig(card.sourceBotId).enabled) return;
  const origin = getDb()
    .prepare(
      `SELECT n.* FROM feishu_resume_notices n JOIN remote_messages m
    ON m.sourceBotId=n.bot AND m.sourceMessageId=n.inboundId WHERE m.id=? LIMIT 1`,
    )
    .get(snapshot.inboundMessageId) as Notice | undefined;
  if (origin) {
    const bot = runtimes.get(origin.bot)?.bot;
    if (!bot || !appNotificationsOn(bot) || !authorizedNotice(origin, bot, origin.sender, origin.chat))
      return;
  }
  await patchStoredProgressCard(card, snapshot);
};

let resumeTimer: NodeJS.Timeout | undefined;
const appNotificationsOn = (bot: ActiveFeishuBot) => {
  const config = readConfig().notifications?.[bot.platform];
  return config?.enabled && config.delivery === "app";
};
const resumeBots = (platform?: FeishuPlatform) =>
  Array.from(runtimes.values(), (r) => r.bot).filter(
    (b) => (!platform || platform === b.platform) && b.handler !== "superagent" &&
      b.localResume?.enabled && appNotificationsOn(b),
  );
const deliverLocalNotice = (notice: Notice, text: string) =>
  sendFeishuText(notice.bot, notice.chat, text, notice.id);
export async function handleLocalClaudeStop(payload: Record<string, any>) {
  const settings = readConfig().notifications;
  await Promise.all(platforms.map(async (platform) => {
    if (settings?.[platform]?.events?.stop)
      await localStop(resumeBots(platform), payload, deliverLocalNotice);
  }));
}
export async function sendAppHookNotice(
  cwd: string | undefined | null,
  text: string,
  platform: FeishuPlatform = "feishu",
) {
  if (!cwd) return;
  const directory = fs.realpathSync(cwd);
  assertAllowedCwd(directory);
  const bot = botForCwd(resumeBots(platform), directory);
  if (!bot || !matchesRecipient(bot, bot.localResume!.recipientOpenId)) return;
  const chat = boundChat(bot);
  if (chat) await sendFeishuText(bot.id, chat, text);
}
export async function testResumeBinding(id: string) {
  const bot = runtimeForConfig(id)?.bot;
  const chat = bot && boundChat(bot);
  if (
    !bot ||
    !chat ||
    !matchesRecipient(bot, bot.localResume?.recipientOpenId ?? "")
  )
    throw new Error(tr("请先绑定机器人私聊", "Pair a private chat first."));
  await sendFeishuText(bot.id, chat, tr(
    "通知测试成功。收到任务完成通知后，在那条消息上点「回复」即可继续原会话。",
    "Notifications are working. Reply to a completion notice to continue its session.",
  ));
}
interface Pairing {
  botId: string;
  appId: string;
  command: string;
  expiresAt: number;
}
const pairings = new Map<FeishuPlatform, Pairing>();
export function cancelNotificationPairing(platform: FeishuPlatform = "feishu") {
  pairings.delete(platform);
  closeUnusedConnections();
}
function pendingPair(platform: FeishuPlatform) {
  const request = pairings.get(platform);
  if (request && Date.now() >= request.expiresAt) pairings.delete(platform);
  return pairings.get(platform);
}

function needsConnection(bot: ActiveFeishuBot) {
  const bridge = readConfig().remoteBridge;
  if (bridge?.enabled && bridge.feishu?.enabled && !bot.notificationOnly) return true;
  if (bot.handler === "superagent") return false;
  const pending = pendingPair(bot.platform);
  return (appNotificationsOn(bot) && bot.localResume?.enabled) ||
    (pending?.botId === bot.configId && pending.appId === bot.appId);
}

function closeUnusedConnections() {
  for (const { bot, wsClient } of runtimes.values()) {
    if (needsConnection(bot)) continue;
    runtimes.delete(bot.id);
    wsClient.close();
  }
}

function connectionState(bot: NormalizedFeishuBot) {
  if (!bot.enabled) return "disabled";
  if (!bot.appId || !bot.appSecret) return "unconfigured";
  const runtime = runtimes.get(bot.id);
  if (!runtime || runtime.bot.appId !== bot.appId) return "disabled";
  const state = runtime.wsClient.getConnectionStatus?.().state;
  // The SDK stays idle if start() rejects a malformed App ID before discovery.
  if (runtime.startFailed || state === "failed" || state === "idle") return "error";
  if (state === "connected") return "ready";
  return state === "reconnecting" ? "reconnecting" : "connecting";
}
export function notificationBotsStatus(platform: FeishuPlatform = "feishu") {
  const configured = configuredFeishuBots().filter((bot) => bot.platform === platform);
  const status = (bot: NormalizedFeishuBot) => ({
    id: bot.configId, name: bot.name, platform, state: connectionState(bot),
  });
  const bots = activeFeishuBots()
    .filter((bot) => bot.platform === platform && bot.handler !== "superagent")
    .map((bot) => ({
      ...status(bot),
      notificationOnly: !!bot.notificationOnly,
      bound: !!bot.localResume?.enabled && !!boundChat(bot),
      selected: !!bot.localResume?.enabled,
    }));
  return {
    connections: configured.map(status),
    bots,
    pairingBot: pendingPair(platform)?.botId,
    delivery: readConfig().notifications?.[platform]?.delivery ?? "webhook",
  };
}
export function beginNotificationPairing(input: {
  platform?: FeishuPlatform;
  botId?: string;
  appId?: string;
  appSecret?: string;
  reuseBinding?: boolean;
}) {
  const platform = input.platform ?? "feishu";
  if (!platforms.includes(platform)) throw new Error(tr("无效的平台", "Unknown platform."));
  let bot = activeFeishuBots().find(
    (b) => b.platform === platform && b.configId === input.botId && b.handler !== "superagent",
  );
  if (!input.botId || input.appId) {
    if (input.botId && !bot?.notificationOnly)
      throw new Error(tr("请在远程对话配置中修改该机器人的应用凭据", "Edit the app credentials in Remote Bridge settings."));
    const appId = input.appId?.trim(),
      appSecret = input.appSecret?.trim();
    if (!appId || !/^cli_[A-Za-z0-9]+$/.test(appId) || !appSecret)
      throw new Error(tr("请填写应用的 App ID 和 App Secret", "Enter the App ID and App Secret."));
    if (
      configuredFeishuBots().some(
        (b) => b.platform === platform && b.appId === appId && b.configId !== input.botId,
      )
    )
      throw new Error(tr("该应用已配置，请选用已有机器人；若已停用，请先启用它", "This app is already configured. Enable and select the existing bot."));
    const cfg = readConfig();
    const feishu = cfg.remoteBridge!.feishu!;
    const id = bot?.configId ?? "notify-" + randomBytes(6).toString("hex");
    if (bot) {
      if (bot.localResume?.enabled)
        throw new Error(tr("已绑定的机器人无法在绑定过程中更换凭据", "Cannot replace credentials while a bot is paired."));
      const existing = feishu.bots!.find((item) => item.id === id)!;
      existing.appId = appId;
      existing.appSecret = appSecret;
      delete existing.localResume;
      runtimes.get(bot.id)?.wsClient?.close();
      runtimes.delete(bot.id);
    } else {
      feishu.bots = [
        ...(feishu.bots ?? []),
        {
          id,
          platform,
          name: platform === "lark" ? tr("Lark 通知机器人", "Lark notifications") : tr("飞书通知机器人", "Feishu notifications"),
          appId,
          appSecret,
          enabled: true,
          notificationOnly: true,
        },
      ];
    }
    writeConfig(cfg);
    bot = activeFeishuBots().find((b) => b.platform === platform && b.configId === id);
  }
  if (!bot) throw new Error(tr("请选择已启用的应用机器人", "Select an enabled app bot."));
  if (input.reuseBinding && input.botId && bot.localResume?.enabled) {
    const chat = boundChat(bot),
      sender = bot.localResume.recipientOpenId;
    if (
      !chat ||
      !matchesRecipient(bot, sender) ||
      !activateNotificationRecipient(bot, sender, chat)
    )
      throw new Error(tr("私聊绑定已变更", "The paired private chat has changed."));
    startFeishuRemoteBridge();
    return { botId: bot.configId };
  }
  const command = "/bind " + randomBytes(12).toString("hex");
  const pairing = {
    botId: bot.configId,
    appId: bot.appId,
    command,
    expiresAt: Date.now() + 600000,
  };
  pairings.set(platform, pairing);
  startFeishuRemoteBridge();
  return { ...pairing };
}
function confirmNotificationPairing(
  bot: ActiveFeishuBot,
  sender: string,
  chat: string,
  text: string,
) {
  const request = pendingPair(bot.platform);
  if (
    !request ||
    request.command !== text ||
    request.botId !== bot.configId ||
    request.appId !== bot.appId ||
    !/^ou_[\w-]+$/.test(sender)
  )
    return false;
  return activateNotificationRecipient(bot, sender, chat);
}
function activateNotificationRecipient(
  bot: ActiveFeishuBot,
  sender: string,
  chat: string,
) {
  const cfg = readConfig();
  const bots = cfg.remoteBridge?.feishu?.bots ?? [];
  const selected = bots.find(
    (b) =>
      b.id === bot.configId &&
      (b.platform ?? "feishu") === bot.platform &&
      b.appId === bot.appId &&
      b.enabled !== false &&
      b.handler !== "superagent",
  );
  if (
    !selected ||
    (selected.allowedUserIds?.length &&
      !selected.allowedUserIds.includes(sender))
  )
    return false;
  const localResume = {
    enabled: true,
    recipientOpenId: sender,
    defaultBot: true,
  };
  bindPrivateChat({ ...bot, localResume }, sender, chat);
  for (const item of bots) {
    if (item === selected) item.localResume = localResume;
    else if (item.localResume && (item.platform ?? "feishu") === bot.platform)
      item.localResume = { ...item.localResume, enabled: false };
  }
  const prev = cfg.notifications?.[bot.platform];
  cfg.notifications = {
    ...cfg.notifications,
    [bot.platform]: {
      ...prev,
      delivery: "app",
      enabled: true,
      events: { stop: true, ...prev?.events },
    },
  };
  writeConfig(cfg);
  for (const runtime of runtimes.values())
    runtime.bot.localResume = bots.find(
      (b) => sourceBotId(b) === runtime.bot.id && b.appId === runtime.bot.appId,
    )?.localResume;
  cancelNotificationPairing(bot.platform);
  return true;
}

async function dispatchResume(n: Notice) {
  const runtime = runtimes.get(n.bot);
  const db = getDb();
  if (
    !runtime || !appNotificationsOn(runtime.bot) ||
    !authorizedNotice(n, runtime.bot, n.sender, n.chat) ||
    !n.prompt ||
    !n.inboundId
  ) {
    db.prepare(
      "UPDATE feishu_resume_notices SET status='interrupted',prompt=NULL WHERE id=? AND status='queued'",
    ).run(n.id);
    return;
  }
  const claimed = db
    .prepare(
      "UPDATE feishu_resume_notices SET status='running',ownerPid=? WHERE id=? AND status='queued'",
    )
    .run(process.pid, n.id);
  if (!claimed.changes) return;
  try {
    const source = {
      source: "feishu" as const,
      sourceBotId: n.bot,
      sourceChatId: n.chat,
      sourceUserId: n.sender,
      sourceThreadId: n.chat,
    };
    const thread = attachRemoteSession({
      ...source,
      claudeSessionId: n.session,
      cwd: n.cwd,
    });
    db.prepare("UPDATE feishu_resume_notices SET threadId=? WHERE id=?").run(
      thread.id,
      n.id,
    );
    const result = sendRemoteMessage({
      ...source,
      mode: "continue",
      threadId: thread.id,
      claudeSessionId: n.session,
      cwd: n.cwd,
      text: n.prompt,
      sourceMessageId: n.inboundId,
    });
    if (progressCardConfig(n.bot).enabled)
      await createProgressCardForInbound({
        thread: result.thread,
        message: result.message,
        botId: n.bot,
        chatId: n.chat,
      });
    else await sendFeishuText(n.bot, n.chat, tr("已收到，正在续接原会话", "Resuming the original session."));
  } catch {
    // A transport error after dispatch must not release a still-running session.
    if (
      !getDb()
        .prepare(
          "SELECT 1 FROM remote_messages WHERE sourceBotId=? AND sourceMessageId=? AND direction='inbound'",
        )
        .get(n.bot, n.inboundId)
    )
      db.prepare(
        "UPDATE feishu_resume_notices SET status='interrupted',prompt=NULL WHERE id=?",
      ).run(n.id);
    await sendFeishuText(
      n.bot,
      n.chat,
      tr("续接状态异常，请在 Dashboard 核对会话。", "Could not confirm the session state. Check the dashboard."),
    );
  }
}
function recoverResume() {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT * FROM feishu_resume_notices WHERE status IN ('running','queued')",
    )
    .all() as (Notice & { ownerPid: number })[];
  for (const n of rows) {
    if (n.status === "queued") {
      void dispatchResume(n).catch(() => console.warn(tr("续接恢复失败", "Failed to recover session")));
      continue;
    }
    if (
      n.threadId &&
      db
        .prepare(
          "SELECT 1 FROM remote_threads WHERE id=? AND status IN ('done','failed','completed')",
        )
        .get(n.threadId)
    ) {
      db.prepare(
        "UPDATE feishu_resume_notices SET status='interrupted',prompt=NULL WHERE id=? AND status='running'",
      ).run(n.id);
      continue;
    }
    try {
      process.kill(n.ownerPid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH")
        db.prepare(
          "UPDATE feishu_resume_notices SET status='interrupted',prompt=NULL WHERE id=?",
        ).run(n.id);
    }
  }
}

const handleFeishuText = async (
  event: Record<string, any>,
  botId: string,
): Promise<void> => {
  const message = event.message ?? {};
  if (!shouldHandleGroupMessage(message)) return;

  const senderId = pickSenderId(event);
  const allowed = allowedUsersForBot(botId);
  if (allowed.length > 0 && (!senderId || !allowed.includes(senderId))) {
    return;
  }

  const chatId = message.chat_id as string | undefined;
  if (!chatId) return;

  const runtime = runtimes.get(botId);
  const openId = event.sender?.sender_id?.open_id;
  const privateSender = message.chat_type === "p2p" &&
    event.sender?.sender_type === "user" && typeof openId === "string";
  let text = textWithoutBotMention(parseFeishuTextContent(message.content), message.mentions);
  if (!text) return;
  if (/^\/bind(?:\s|$)/i.test(text)) {
    if (privateSender && runtime && message.message_type === "text" &&
        confirmNotificationPairing(runtime.bot, openId, chatId, text)) {
      await sendFeishuText(botId, chatId, tr(
        "通知已绑定。任务完成后，引用通知即可继续。",
        "Paired. Reply to a completion notice to continue the session.",
      ));
    }
    return;
  }
  const bridgeConfig = readConfig().remoteBridge;
  const generalBridge = bridgeConfig?.enabled && bridgeConfig.feishu?.enabled && !runtime?.bot.notificationOnly;
  if (runtime && privateSender && appNotificationsOn(runtime.bot) && matchesRecipient(runtime.bot, openId) && !boundChat(runtime.bot)) {
    bindPrivateChat(runtime.bot, openId, chatId);
  }

  const permission = parsePermissionReply(text);
  if (permission && generalBridge) {
    try {
      submitPermissionVerdict({
        requestId: permission.requestId,
        behavior: permission.behavior,
        source: {
          source: "feishu",
          sourceBotId: botId,
          sourceChatId: chatId,
          sourceUserId: senderId,
        },
      });
      await sendFeishuText(
        botId,
        chatId,
        tr(`已记录审批：${permission.behavior} ${permission.requestId}`, `Permission recorded: ${permission.behavior} ${permission.requestId}`),
      );
    } catch (err) {
      await sendFeishuText(
        botId,
        chatId,
        tr(`审批处理失败：${err instanceof Error ? err.message : String(err)}`, `Permission update failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    return;
  }

  let mode: "new" | "continue" = "continue";
  let threadId: string | undefined;
  let cwd: string | null | undefined = defaultCwdForBot(botId);
  let claudeSessionId: string | null | undefined;

  const sourceThreadId =
    (message.root_id as string | undefined) ??
    (message.parent_id as string | undefined) ??
    chatId;
  const context: FeishuContext = {
    botId,
    chatId,
    senderId,
    sourceThreadId,
  };

  const command = parseFeishuRemoteCommand(text);
  if (!command) {
    const reply = lookupNotice(botId, message.parent_id, text);
    if (reply.recognized) {
      const n = reply.notice;
      if (!runtime || !appNotificationsOn(runtime.bot) || !privateSender || !n ||
          !authorizedNotice(n, runtime.bot, openId, chatId)) return;
      if (!reply.prompt || message.message_type !== "text") {
        await sendFeishuText(botId, chatId, tr(
          "请引用通知并输入文字指令",
          "Reply to the notification with a text instruction.",
        ));
        return;
      }
      if (typeof message.message_id !== "string") return;
      const state = claimNotice(n, message.message_id, reply.prompt);
      if (state === "queued") {
        await dispatchResume({ ...n, inboundId: message.message_id, prompt: reply.prompt });
      } else if (state !== "duplicate") {
        await sendFeishuText(botId, chatId, state === "busy"
          ? tr("该会话正在执行", "This session is already running.")
          : tr("此通知已失效，请引用最新回复", "This notice has expired. Reply to the latest message."));
      }
      return;
    }
  }
  if (!generalBridge) return;
  if (command) {
    if (command.kind === "projects") {
      await sendProjectsCard(botId, chatId);
      return;
    }
    if (command.kind === "sessions") {
      await sendSessionsCard(botId, chatId, command.filter);
      return;
    }
    if (command.kind === "threads") {
      await sendThreadsCard(botId, chatId, context, command.filter);
      return;
    }
    const reply = commandToDirectReply(command, context);
    if (reply) {
      await sendFeishuText(botId, chatId, reply);
      return;
    }
    if (command.kind === "new") {
      const resolved = resolveNewCommandInput(command.input, botId);
      mode = "new";
      cwd = resolved.cwd;
      text = resolved.text;
    } else if (command.kind === "continue") {
      mode = "continue";
      threadId = command.threadId;
      text = command.prompt;
    } else if (command.kind === "continueSession") {
      const attached = attachLocalSessionToFeishu(command.target, context);
      if (!attached.thread || !attached.session) {
        await sendFeishuText(
          botId,
          chatId,
          attached.error ?? tr(`无法继续本地 session：${command.target}`, `Cannot resume local session: ${command.target}`),
        );
        return;
      }
      mode = "continue";
      threadId = attached.thread.id;
      cwd = attached.thread.cwd;
      claudeSessionId = attached.session.sessionId;
      text = command.prompt;
    }
  }

  let result: ReturnType<typeof sendRemoteMessage>;
  try {
    result = sendRemoteMessage({
      source: "feishu",
      sourceBotId: botId,
      mode,
      threadId,
      cwd,
      claudeSessionId,
      text,
      sourceThreadId,
      sourceChatId: chatId,
      sourceUserId: senderId,
      sourceMessageId: message.message_id,
      raw: event,
    });
  } catch (err) {
    await sendFeishuText(
      botId,
      chatId,
      tr(`远程消息发送失败：${err instanceof Error ? err.message : String(err)}`, `Could not send the message: ${err instanceof Error ? err.message : String(err)}`),
    );
    return;
  }

  if (progressCardConfig(botId).enabled) {
    await createProgressCardForInbound({
      thread: result.thread,
      message: result.message,
      botId,
      chatId,
    });
    return;
  }

  await sendFeishuText(
    botId,
    chatId,
    result.dispatched
      ? tr(`已开始执行，等待 Claude 回复 · #${result.thread.shortId}`, `Waiting for Claude’s reply · #${result.thread.shortId}`)
      : tr(`已排队，等待 Claude Code 可用 · #${result.thread.shortId}`, `Queued until Claude Code is available · #${result.thread.shortId}`),
  );
};

const sendOutboundToFeishu = async (
  thread: RemoteThread,
  message: RemoteMessage,
  kind: RemoteOutboundKind,
  sourceMessageId?: string | null,
): Promise<void> => {
  if (thread.source !== "feishu" || !thread.sourceChatId) return;
  if (kind === "partial") return;
  const origin = runningNotice(thread.id, sourceMessageId);
  const bot = thread.sourceBotId && runtimes.get(thread.sourceBotId)?.bot;
  if (
    origin &&
    (!bot || !appNotificationsOn(bot) || !authorizedNotice(origin, bot, origin.sender, origin.chat))
  ) {
    getDb()
      .prepare(
        "UPDATE feishu_resume_notices SET status='interrupted',prompt=NULL WHERE id=?",
      )
      .run(origin.id);
    return;
  }
  let finalTextSent = false;
  const sendFinalTextOnce = async (): Promise<void> => {
    if (finalTextSent) return;
    finalTextSent = true;
    try {
      const refs = await sendFinalReplyText(
        thread.sourceBotId,
        thread.sourceChatId ?? "",
        thread,
        message.text,
      );
      if (bot && origin) finalNotice(origin, message.id, refs, bot);
    } catch (error) {
      if (origin)
        getDb()
          .prepare(
            "UPDATE feishu_resume_notices SET status='interrupted',prompt=NULL WHERE id=? AND status='running'",
          )
          .run(origin.id);
      throw error;
    }
  };

  if (progressCardConfig(thread.sourceBotId).enabled) {
    const card = getLatestRemoteMessageCardForThread(thread.id);
    if (card?.providerMessageId) {
      const baseSnapshot =
        (card.lastSnapshot as RemoteProgressSnapshot | null) ??
        getRemoteProgressSnapshot(card.inboundMessageId);
      if (baseSnapshot) {
        if (kind === "error") {
          await sendFinalTextOnce();
          await patchStoredProgressCard(
            card,
            markProgressFailed(baseSnapshot, message.text),
            true,
          );
          return;
        }
        await sendFinalTextOnce();
        await patchStoredProgressCard(
          card,
          markProgressDone(baseSnapshot, message.text),
          true,
        );
        return;
      }
    }
  }
  await sendFinalTextOnce();
};

export const startFeishuRemoteBridge = (): void => {
  closeUnusedConnections();
  const bots = activeFeishuBots().filter((bot) => !runtimes.has(bot.id) && needsConnection(bot));
  if (bots.length === 0) return;

  for (const bot of bots) {
    const connection = {
      appId: bot.appId,
      appSecret: bot.appSecret,
      domain: bot.platform === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.warn,
    };
    // SDK defaults share an app-ID keyed token cache across both domains.
    const cache = new lark.DefaultCache();
    const client = new lark.Client({
      ...connection,
      appType: lark.AppType.SelfBuild,
      cache,
    });

    const eventDispatcher = new lark.EventDispatcher({
      cache,
      encryptKey: bot.encryptKey,
      verificationToken: bot.verificationToken,
      loggerLevel: lark.LoggerLevel.warn,
    }).register({
      "im.message.receive_v1": async (data: Record<string, any>) => {
        if (runtimes.get(bot.id)?.client !== client) return;
        const appId = data.app_id ?? data.header?.app_id;
        if (appId && appId !== bot.appId) return;
        if (bot.handler === "superagent") {
          await acceptSuperAgentMessage({ ...bot, id: bot.configId }, client, data);
          return;
        }
        await handleFeishuText(data, bot.id);
      },
    });

    const wsClient = new lark.WSClient(connection);
    const runtime: FeishuRuntime = { bot, client, wsClient };
    runtimes.set(bot.id, runtime);
    try {
      void Promise.resolve(wsClient.start({ eventDispatcher })).catch(() => {
        runtime.startFailed = true;
      });
    } catch {
      runtime.startFailed = true;
    }
  }

  if(unregisterSender) return;
  recoverResume();
  const retry = () => {
    closeUnusedConnections();
    void retryNotices(resumeBots(), deliverLocalNotice)
      .catch(() => console.warn(tr("通知恢复失败", "Failed to recover notifications")));
  };
  retry();
  resumeTimer=setInterval(retry,60000);
  resumeTimer.unref();
  bindSuperAgentClients((id) => {
    const runtime = runtimeForConfig(id);
    return runtime && { ...runtime, bot: { ...runtime.bot, id } };
  });
  unregisterSender = registerRemoteOutboundSender(sendOutboundToFeishu);
  unregisterProgress = onRemoteEvent((kind, data) => {
    if (kind !== "progress") return;
    void handleRemoteProgress(data as RemoteProgressSnapshot);
  });
  if (process.env.CLAUDE_PROXY_VERBOSE === "1") {
    console.log(`[remote:feishu] ${bots.length} long connection(s) started`);
  }
};

export const stopFeishuRemoteBridge = (): void => {
  clearInterval(resumeTimer);
  resumeTimer=undefined;
  for (const runtime of runtimes.values()) {
    try {
      runtime.wsClient?.close();
    } catch {
      // ignore
    }
  }
  runtimes = new Map();
  unregisterSender?.();
  unregisterSender = null;
  unregisterProgress?.();
  unregisterProgress = null;
};

export const restartFeishuRemoteBridge = (): void => {
  stopFeishuRemoteBridge();
  startFeishuRemoteBridge();
};

export const testFeishuApp = async (
  botId?: string,
  chatId?: string,
): Promise<void> => {
  if (runtimes.size === 0) startFeishuRemoteBridge();
  const runtime = botId ? runtimeForConfig(botId) :
    runtimes.size === 1 ? runtimes.values().next().value : undefined;
  if (!runtime) throw new Error(tr("自建应用未启用或缺少 App ID / App Secret", "Enable the app and configure its App ID and App Secret."));
  const state = connectionState(runtime.bot);
  if (state === "error")
    throw new Error(tr("长连接失败，请检查应用凭据与平台", "Connection failed. Check the platform and app credentials."));
  if (!chatId && state !== "ready")
    throw new Error(tr("正在连接，请稍后重试", "Connecting. Try again shortly."));
  if (chatId) {
    const name = runtime.bot.platform === "lark" ? "Lark" : tr("飞书", "Feishu");
    await sendFeishuText(
      runtime.bot.id,
      chatId,
      `Claude Code · ${name} · ${tr("远程桥测试", "Remote Bridge test")}\n${new Date().toLocaleString()}`,
    );
  }
};
