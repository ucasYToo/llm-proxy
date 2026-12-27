import { Express, Request, Response } from "express";
import path from "path";
import { readConfig, writeConfig, addChannel, deleteChannel, setChannelActiveTarget, getChannels, sanitizeConfigForExport, validateConfigImport, mergeConfig } from "../config/store";
import { queryLogs, getLogDetail, clearLogs } from "../storage/logs";
import { insertHook, queryHooks, recentSessions, clearHooks, aggregateToolUsage, getSubagentRelations, getActivityStatus } from "../storage/hooks";
import {
  assertAllowedCwd,
  listRemoteInstances,
  listRemoteMessages,
  listRemotePermissions,
  listRemoteThreads,
  launchRemoteBridgeChannelForCwd,
} from "../remote/service";
import { getRemoteMessage, getRemoteThread, updateRemoteThread } from "../storage/remote";
import {
  aggregateCostBySession,
  aggregateCostByTimeRange,
  aggregateCostByTarget,
  aggregateCostByModel,
  getBudgetStatus,
  queryCostRecords,
  getTokenTimeSeries,
  clearCostRecords,
} from "../storage/cost";
import { computeHealthScore } from "../cost/health";
import { resolvePricingDetailed } from "../cost/pricing";
import { parseHookPayload } from "../interfaces";
import type { Target, LogCollection, Channel, NotificationSettings, Config, BudgetConfig } from "../interfaces";
import { getKnownProjects, updateProjectRemark } from "../core/session";
import { v4 as uuidv4 } from "uuid";
import { readClaudeSettings, changeClaudeSettings, installHooks, getManagedHookStatus, CLAUDE_SETTINGS_PATH } from "../lib/claude-settings";
import { readAiTitle } from "../lib/transcript";
import { addClient, broadcast } from "./sse";
import { notify } from "../notify/macos";
import { sendDingTalkMarkdown } from "../notify/dingtalk";
import { sendFeishuText } from "../notify/feishu";
import { quoteMarkdown } from "../notify/transcript";
import * as caffeinate from "../system/caffeinate";
import { getServerPort } from "./state";
import { localDashboard, localDashboardRead, loopback } from './local-admin';
import { preferences } from '../lib/local-settings';
import { validateRemoteBridge, validateNotifications } from "../config/store";
import { handleWechatStop } from "../remote/wechat";
import { platforms } from "../remote/feishu/platform";
import { tr } from "../lib/locale";
import { cancelNotificationPairing, sendAppHookNotice, handleLocalClaudeStop, startFeishuRemoteBridge, restartFeishuRemoteBridge, testFeishuApp } from "../remote/feishu";
import { installRemoteMcpConfig } from "../remote/mcp-config";
import {
  getFeishuRemoteSkillStatus,
  installFeishuRemoteSkill,
  uninstallFeishuRemoteSkill,
} from "../remote/feishu-skill";

/**
 * 根据 target 构建 Claude Code 直连模式的环境变量。
 * 用于"直连"操作和切换目标时的自动联动。
 */
const buildDirectEnv = (
  baseEnv: Record<string, string>,
  target: Target,
): Record<string, string> => {
  const newEnv = { ...baseEnv };

  // 1. BASE_URL: 模型提供商 URL
  newEnv.ANTHROPIC_BASE_URL = target.url;

  // 2. MODEL: 前台显示模型名（决定 Claude Code 上下文尺寸）
  if (target.anthropicModel) {
    newEnv.ANTHROPIC_MODEL = target.anthropicModel;
  } else {
    delete newEnv.ANTHROPIC_MODEL;
  }

  // 3. 认证信息：bearer → ANTHROPIC_AUTH_TOKEN（三方代理）；x-api-key → ANTHROPIC_API_KEY（Anthropic 官方）
  if (target.auth?.value) {
    const { type, headerName, value } = target.auth;
    if (type === "bearer") {
      newEnv.ANTHROPIC_AUTH_TOKEN = value;
      delete newEnv.ANTHROPIC_API_KEY;
    } else if (type === "x-api-key") {
      newEnv.ANTHROPIC_API_KEY = value;
      delete newEnv.ANTHROPIC_AUTH_TOKEN;
    } else if (type === "custom" && headerName) {
      // custom header: 写入 settings.env 的自定义 key
      newEnv[headerName] = value;
      delete newEnv.ANTHROPIC_API_KEY;
      delete newEnv.ANTHROPIC_AUTH_TOKEN;
    }
  } else {
    delete newEnv.ANTHROPIC_API_KEY;
    delete newEnv.ANTHROPIC_AUTH_TOKEN;
  }

  // 4. hasCompletedOnboarding: 方便首次使用三方模型
  newEnv.hasCompletedOnboarding = "true";

  return newEnv;
};

/**
 * 根据 target 构建代理模式的环境变量。
 * 用于"更新接入"操作和切换目标时的自动联动。
 */
const buildProxyEnv = (
  baseEnv: Record<string, string>,
  target: Target,
  channelId: string,
  port: number,
): Record<string, string> => {
  const newEnv = { ...baseEnv };

  // 1. BASE_URL: 代理地址
  const proxyPath = channelId === "default" ? "proxy" : `${channelId}/proxy`;
  newEnv.ANTHROPIC_BASE_URL = `http://localhost:${port}/${proxyPath}`;

  // 2. MODEL: 前台显示模型名
  if (target.anthropicModel) {
    newEnv.ANTHROPIC_MODEL = target.anthropicModel;
  } else {
    delete newEnv.ANTHROPIC_MODEL;
  }

  // 3. 认证信息（与直连一致）：bearer → ANTHROPIC_AUTH_TOKEN；x-api-key → ANTHROPIC_API_KEY
  if (target.auth?.value) {
    const { type, headerName, value } = target.auth;
    if (type === "bearer") {
      newEnv.ANTHROPIC_AUTH_TOKEN = value;
      delete newEnv.ANTHROPIC_API_KEY;
    } else if (type === "x-api-key") {
      newEnv.ANTHROPIC_API_KEY = value;
      delete newEnv.ANTHROPIC_AUTH_TOKEN;
    } else if (type === "custom" && headerName) {
      newEnv[headerName] = value;
      delete newEnv.ANTHROPIC_API_KEY;
      delete newEnv.ANTHROPIC_AUTH_TOKEN;
    }
  } else {
    delete newEnv.ANTHROPIC_API_KEY;
    delete newEnv.ANTHROPIC_AUTH_TOKEN;
  }

  // 4. hasCompletedOnboarding: 方便首次使用三方模型
  newEnv.hasCompletedOnboarding = "true";

  return newEnv;
};

/**
 * 自动联动：当通道的活动目标变化时，如果该通道当前已接入 Claude Code，自动更新 settings。
 */
const autoLinkIfConnected = (
  config: Config,
  channelId: string,
  targetId: string,
): void => {
  // 检查该通道是否当前已接入 Claude Code
  if (config.claudeCodeChannelId !== channelId) {
    return; // 未接入，无需联动
  }

  const target = config.targets.find((t) => t.id === targetId);
  if (!target) {
    return; // target 不存在
  }

  changeClaudeSettings(settings => { settings.env = buildProxyEnv(settings.env ?? {}, target, channelId, getServerPort()); });
};

const projectBasename = (p: string | null | undefined): string => {
  if (!p) return "";
  const trimmed = p.replace(/[/\\]+$/, "");
  return path.basename(trimmed);
};

const publicConfig = (config: Config): Config => ({
  ...config,
  remoteBridge: config.remoteBridge
    ? {
        ...config.remoteBridge,
        authToken: undefined,
        wechat: undefined,
        feishu: config.remoteBridge.feishu && {
          ...config.remoteBridge.feishu,
          bots: config.remoteBridge.feishu.bots?.filter(bot => !bot.notificationOnly),
        },
      }
    : config.remoteBridge,
});

const remoteFeishuSkillTargets = (config: Config) =>
  (config.remoteBridge?.feishu?.bots ?? []).map((bot) => ({
    botId: bot.id ?? null,
    botName: bot.name ?? null,
    cwd: bot.defaultCwd?.trim() || null,
  }));

const findRemoteFeishuSkillTarget = (
  config: Config,
  botId: string | undefined,
) => {
  const targets = remoteFeishuSkillTargets(config);
  if (!botId) {
    if (targets.length === 1) return targets[0];
    return null;
  }
  return targets.find((target) => target.botId === botId) ?? null;
};

const localChannelActions = new Set([
  "updateNotifications", "testFeishu", "testDingTalk", "testFeishuApp",
  "updateRemoteBridge", "installRemoteBridgeChannel", "launchRemoteBridgeChannel",
  "installRemoteFeishuSkill", "uninstallRemoteFeishuSkill",
]);

export const setupApiRoutes = (app: Express) => {
  // 查询配置或日志
  app.get("/api/query", (req: Request, res: Response) => {
    const type = req.query.type as string;

    if (type === "config") {
      const config = publicConfig(readConfig());
      const view = localDashboardRead(req) ? config : sanitizeConfigForExport(config);
      res.set("Cache-Control", "no-store").json({ ...view, serverPort: getServerPort() });
      return;
    }

    if (type === "logs") {
      const limit = Number(req.query.limit ?? 50);
      const offset = Number(req.query.offset ?? 0);
      const targetId = (req.query.targetId as string) ?? undefined;
      const sessionId = (req.query.sessionId as string) ?? undefined;
      const agentId = (req.query.agentId as string) || undefined;
      const summary = req.query.summary !== "false";
      const result = queryLogs({ limit, offset, targetId, sessionId, agentId, summary, source: req.query.source as string | undefined });
      res.json(result);
      return;
    }

    if (type === "log-detail") {
      const id = req.query.id as string;
      if (!id) { res.status(400).json({ error: "id is required" }); return; }
      const entry = getLogDetail(id);
      if (!entry) { res.status(404).json({ error: "Log not found" }); return; }
      res.json(entry);
      return;
    }

    if (type === "session-timeline") {
      const sessionId = (req.query.sessionId as string) ?? "";
      if (!sessionId) {
        res.status(400).json({ error: "sessionId is required" });
        return;
      }
      const limit = Number(req.query.limit ?? 200);
      const hookRes = queryHooks({ sessionId, limit });
      const logRes = queryLogs({ sessionId, limit, summary: true });
      const entries = [
        ...hookRes.entries.map((h) => ({
          kind: "hook" as const,
          at: h.createdAt,
          hook: h,
        })),
        ...logRes.entries.map((l) => ({
          kind: "log" as const,
          at: l.timestamp,
          log: l,
        })),
      ]
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
        .slice(0, limit);
      res.json({ entries });
      return;
    }

    if (type === "hooks") {
      const limit = Number(req.query.limit ?? 100);
      const offset = Number(req.query.offset ?? 0);
      const sessionId = (req.query.sessionId as string) ?? undefined;
      const eventName = (req.query.eventName as string) ?? undefined;
      const result = queryHooks({ limit, offset, sessionId, eventName });
      res.json(result);
      return;
    }

    if (type === "sessions") {
      const withinMsRaw = req.query.withinMs;
      const withinMs =
        withinMsRaw === undefined ? undefined : Number(withinMsRaw);
      const limit =
        req.query.limit === undefined ? undefined : Number(req.query.limit);
      res.json({ sessions: recentSessions(withinMs, limit) });
      return;
    }

    if (type === "activity-status") {
      res.json(getActivityStatus());
      return;
    }

    if (type === "remote-threads") {
      const limit = Number(req.query.limit ?? 100);
      const offset = Number(req.query.offset ?? 0);
      const status = (req.query.status as string) || undefined;
      const source = (req.query.source as string) || undefined;
      res.json(listRemoteThreads({ limit, offset, status, source }));
      return;
    }

    if (type === "remote-messages") {
      const limit = Number(req.query.limit ?? 100);
      const offset = Number(req.query.offset ?? 0);
      const threadId = (req.query.threadId as string) || undefined;
      const status = (req.query.status as string) || undefined;
      res.json(listRemoteMessages({ limit, offset, threadId, status }));
      return;
    }

    if (type === "remote-instances") {
      const limit = Number(req.query.limit ?? 100);
      const includeStale = req.query.includeStale === "true";
      res.json({ instances: listRemoteInstances({ limit, includeStale }) });
      return;
    }

    if (type === "remote-permissions") {
      const limit = Number(req.query.limit ?? 100);
      const threadId = (req.query.threadId as string) || undefined;
      const status = (req.query.status as string) || undefined;
      res.json({ permissions: listRemotePermissions({ limit, threadId, status }) });
      return;
    }

    if (type === "remote-feishu-skill-status") {
      const config = readConfig();
      res.json({
        statuses: remoteFeishuSkillTargets(config).map((target) =>
          getFeishuRemoteSkillStatus({
            cwd: target.cwd,
            botId: target.botId,
            botName: target.botName,
          }),
        ),
      });
      return;
    }

    if (type === "caffeinate") {
      res.json({
        supported: caffeinate.isSupported(),
        active: caffeinate.isActive(),
      });
      return;
    }

    if (type === "projects") {
      res.json({ projects: getKnownProjects() });
      return;
    }

    if (type === "cost-summary") {
      const config = readConfig();
      const budget = config.budget ?? {};
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

      const budgetStatus = getBudgetStatus(
        budget.dailyLimitUsd,
        budget.monthlyLimitUsd,
        budget.alertThresholdPct,
      );

      // Total cost (all time)
      const allRecords = queryCostRecords({ limit: 1, offset: 0 });
      const totalCost = queryCostRecords({ limit: 100000, offset: 0 }).records.reduce(
        (sum, r) => sum + r.costUsd,
        0,
      );

      // Today's cost & tokens
      const todayRecords = queryCostRecords({ since: todayStart, limit: 100000 });
      const todayCost = todayRecords.records.reduce((sum, r) => sum + r.costUsd, 0);
      const todayTokens = todayRecords.records.reduce((sum, r) => sum + r.totalTokens, 0);

      const byTarget = aggregateCostByTarget();
      const byModel = aggregateCostByModel();
      const recentTrend = aggregateCostByTimeRange({
        since: thirtyDaysAgo,
        granularity: "day",
      });

      res.json({
        budget: budgetStatus,
        totalCost,
        todayCost,
        todayTokens,
        byTarget,
        byModel,
        recentTrend,
      });
      return;
    }

    if (type === "cost-trend") {
      const since = (req.query.since as string) ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const until = (req.query.until as string) ?? undefined;
      const granularity = (req.query.granularity as string) ?? "day";
      const validGranularity = ["hour", "day", "week"].includes(granularity)
        ? (granularity as "hour" | "day" | "week")
        : "day";
      const result = aggregateCostByTimeRange({ since, until, granularity: validGranularity });
      res.json(result);
      return;
    }

    if (type === "cost-session") {
      const sessionId = (req.query.sessionId as string) ?? "";
      if (!sessionId) {
        res.status(400).json({ error: "sessionId is required" });
        return;
      }
      const summary = aggregateCostBySession(sessionId);
      const health = computeHealthScore(sessionId);
      const records = queryCostRecords({ sessionId, limit: 500 }).records;
      const tokenTimeSeries = getTokenTimeSeries(sessionId);
      res.json({ summary, health, records, tokenTimeSeries });
      return;
    }

    if (type === "session-analytics") {
      const sessionId = (req.query.sessionId as string) ?? "";
      if (!sessionId) {
        res.status(400).json({ error: "sessionId is required" });
        return;
      }
      const costSummary = aggregateCostBySession(sessionId);
      const health = computeHealthScore(sessionId);
      const toolUsage = aggregateToolUsage(sessionId);
      const tokenTimeSeries = getTokenTimeSeries(sessionId);
      const subagents = getSubagentRelations(sessionId);
      res.json({ costSummary, health, toolUsage, tokenTimeSeries, subagents });
      return;
    }

    if (type === "hook-status") {
      const managed = getManagedHookStatus(getServerPort());
      res.json({
        ...managed,
        settingsPath: CLAUDE_SETTINGS_PATH,
      });
      return;
    }

    if (type === "pricing") {
      const model = (req.query.model as string) ?? "";
      const { pricing, source, matchedKey } = resolvePricingDetailed(
        model || undefined,
      );
      res.json({ model: model || null, pricing, source, matchedKey });
      return;
    }

    res.status(400).json({ error: "type must be one of config | logs | hooks | sessions | session-timeline | activity-status | remote-threads | remote-messages | remote-instances | remote-permissions | remote-feishu-skill-status | caffeinate | projects | cost-summary | cost-trend | cost-session | session-analytics | hook-status | pricing" });
  });

  // SSE：实时事件流
  app.get("/api/events", (_req: Request, res: Response) => {
    addClient(res);
  });

  // Claude Code hook 入口
  app.post("/api/hooks/:event", (req: Request, res: Response) => {
    const event = req.params.event;
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const hookPayload = parseHookPayload(rawBody);

    const sessionId = hookPayload?.session_id ?? null;
    const toolEvents = new Set([
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PermissionDenied",
    ]);
    const toolName =
      hookPayload && toolEvents.has(hookPayload.hook_event_name)
        ? (hookPayload as { tool_name?: string }).tool_name ?? null
        : null;
    const cwd = hookPayload?.cwd ?? null;

    const entry = insertHook({
      eventName: event,
      sessionId,
      toolName,
      cwd,
      payload: rawBody,
    });

    broadcast("hook", entry);
    const hookKey = req.headers["x-claude-proxy-hook"];
    const remoteTurn = req.headers["x-claude-proxy-remote-turn"];
    const managedHook = rawBody.hook_event_name === event && loopback(req.socket.remoteAddress) &&
      typeof hookKey === "string" && hookKey.length > 0 && hookKey === preferences().hookKey;
    const managedLocalHook = managedHook && !remoteTurn;
    if (managedLocalHook && (event === "Stop" || event === "StopFailure")) {
      void handleWechatStop(rawBody).catch(() => console.warn("[wechat] Local notification failed"));
      void handleLocalClaudeStop(rawBody).catch(()=>console.warn("飞书本地会话通知发送失败"));
    }

    if (managedHook && typeof toolName === "string" && toolName.endsWith("remote_reply") &&
        typeof sessionId === "string" && /^[\w-]{1,160}$/.test(sessionId) && cwd) {
      const toolInput = (rawBody.tool_input ?? null) as Record<string, unknown> | null;
      const remoteThreadId =
        typeof toolInput?.remote_thread_id === "string"
          ? toolInput.remote_thread_id
          : typeof toolInput?.remoteThreadId === "string"
            ? toolInput.remoteThreadId
            : null;
      if (remoteThreadId && typeof cwd === "string" && path.isAbsolute(cwd)) {
        // CLI hooks carry the original inbound message ID. MCP channel hooks
        // run in a local Claude process and have a pinned instance instead.
        const thread = getRemoteThread(remoteThreadId);
        const message = typeof remoteTurn === "string" && remoteTurn ? getRemoteMessage(remoteTurn) : null;
        const belongsToTurn = remoteTurn
          ? message?.direction === "inbound" && message.threadId === thread?.id
          : !!thread?.channelInstanceId;
        if (belongsToTurn && thread && thread.id === remoteThreadId && !thread.claudeSessionId &&
            thread.cwd && path.resolve(thread.cwd) === path.resolve(cwd)) {
          updateRemoteThread(thread.id, { claudeSessionId: sessionId });
        }
      }
    }

    const { notifications } = readConfig();
    const evtKey: "stop" | "subagentStop" | "notification" | null =
      event === "Stop"
        ? "stop"
        : event === "SubagentStop"
          ? "subagentStop"
          : event === "Notification"
            ? "notification"
            : null;

    const macos = notifications?.macos;
    const ding = notifications?.dingtalk;
    const macosOn = !!evtKey && !!macos?.enabled && !!macos?.events?.[evtKey];
    const dingOn = !!evtKey && !!ding?.enabled && !!ding?.events?.[evtKey];
    const activePlatforms = platforms.filter(platform =>
      evtKey && notifications?.[platform]?.enabled && notifications[platform]?.events?.[evtKey]);

    if ((macosOn || dingOn || activePlatforms.length) && hookPayload && evtKey) {
      const projectName = projectBasename(entry.cwd);
      const sessionTail = sessionId ? sessionId.slice(-6) : "unknown";
      const title = projectName
        ? `Claude Code · ${projectName}`
        : "Claude Code";

      // 从 transcript 抓 ai-title；可能为 null（早期 session / 还没生成）
      const aiTitle = readAiTitle(hookPayload.transcript_path);
      // macOS body 空间有限，截断到 ~50 字
      const aiTitleShort =
        aiTitle && aiTitle.length > 50 ? `${aiTitle.slice(0, 50)}…` : aiTitle;
      const bodyTail = aiTitleShort ?? `session ${sessionTail}`;

      let body: string;
      let sound: string;
      let eventLabel: string;

      if (hookPayload.hook_event_name === "Stop") {
        body = `${tr("任务完成", "Task complete")} · ${bodyTail}`;
        sound = "Glass";
        eventLabel = tr("任务完成", "Task complete");
      } else if (hookPayload.hook_event_name === "SubagentStop") {
        body = `${tr("子代理完成", "Subagent complete")} · ${bodyTail}`;
        sound = "Tink";
        eventLabel = tr("子代理完成", "Subagent complete");
      } else if (hookPayload.hook_event_name === "Notification") {
        const msg = hookPayload.message || "Claude Code notification";
        body = `${msg} · ${bodyTail}`;
        sound = "Ping";
        eventLabel = msg;
      } else {
        body = `${event} · ${bodyTail}`;
        sound = "Ping";
        eventLabel = event;
      }

      if (macosOn) {
        notify(title, body, sound);
      }

      if (dingOn && ding?.accessToken && ding.secret) {
        const lastAssistant =
          hookPayload.hook_event_name === "Stop" || hookPayload.hook_event_name === "SubagentStop"
            ? hookPayload.last_assistant_message
            : null;
        const sessionLine = aiTitle
          ? `- ${tr("会话", "Session")}: ${aiTitle} (\`${sessionTail}\`)`
          : `- session: \`${sessionTail}\``;
        const md = [
          `### ${title}`,
          `**${eventLabel}** (${event})`,
          "",
          sessionLine,
          projectName ? `- project: \`${projectName}\`` : null,
          `- time: ${new Date().toLocaleString()}`,
          lastAssistant
            ? `\n**${tr("最后回复", "Final reply")}**\n\n${quoteMarkdown(lastAssistant)}`
            : null,
        ]
          .filter(Boolean)
          .join("\n");
        void sendDingTalkMarkdown(
          ding.accessToken,
          ding.secret,
          `${title} · ${eventLabel}`,
          md,
        ).then((r) => {
          if (!r.ok) {
            console.warn(`[dingtalk] 发送失败: ${r.error}`);
          }
        });
      }

      for (const platform of activePlatforms) {
        const feishu = notifications?.[platform];
        if (!feishu) continue;
        const lastAssistant =
          hookPayload.hook_event_name === "Stop" || hookPayload.hook_event_name === "SubagentStop"
            ? hookPayload.last_assistant_message
            : null;
        const lines = [
          title,
          `${eventLabel} (${event})`,
          aiTitle ? `${tr("会话", "Session")}: ${aiTitle} (${sessionTail})` : `session: ${sessionTail}`,
          projectName ? `project: ${projectName}` : null,
          `time: ${new Date().toLocaleString()}`,
          lastAssistant ? `\n${tr("最后回复", "Final reply")}:\n${lastAssistant}` : null,
        ].filter(Boolean);
        if(feishu.delivery==="app") {
          // Managed Stop hooks already send the resumable completion message.
          if(loopback(req.socket.remoteAddress) && event === hookPayload.hook_event_name && evtKey!=="stop") void sendAppHookNotice(entry.cwd, lines.join("\n"), platform).catch(()=>console.warn("飞书应用通知发送失败"));
        } else if(feishu.webhookUrl) void sendFeishuText(
          feishu.webhookUrl,
          feishu.secret ?? "",
          lines.join("\n"),
          platform,
        ).then((r) => {
          if (!r.ok) {
            console.warn(`[${platform}] Send failed: ${r.error}`);
          }
        });
      }
    }

    res.json({ ok: true, id: entry.id });
  });

  // 修改配置
  app.post("/api/set", async (req: Request, res: Response) => {
    try {
    const { action } = req.body;
    if (localChannelActions.has(action)) {
      res.set("Cache-Control", "no-store");
      if (!localDashboard(req)) {
        res.status(403).json({ error: "请通过本机 Dashboard 操作" });
        return;
      }
    }
    const config = readConfig();

    switch (action) {
      case "setActive": {
        const { targetId } = req.body as { targetId: string };
        if (!config.targets.find((t) => t.id === targetId)) {
          res.status(404).json({ error: "Target not found" });
          return;
        }
        config.activeTarget = targetId;
        // 同步更新默认通道的活动目标，保持向后兼容
        const defaultChannel = config.channels.find((c) => c.id === "default");
        if (defaultChannel) {
          defaultChannel.activeTarget = targetId;
        }
        writeConfig(config);
        // 自动联动：如果默认通道已接入 Claude Code，更新 settings
        autoLinkIfConnected(config, "default", targetId);
        res.json({ ok: true });
        break;
      }

      case "addTarget": {
        const { target } = req.body as { target: Omit<Target, "id"> };
        const newTarget: Target = { id: uuidv4(), ...target };
        config.targets.push(newTarget);
        if (!config.activeTarget) config.activeTarget = newTarget.id;
        writeConfig(config);
        res.json({ ok: true, target: newTarget });
        break;
      }

      case "updateTarget": {
        const { target } = req.body as { target: Target };
        const idx = config.targets.findIndex((t) => t.id === target.id);
        if (idx === -1) {
          res.status(404).json({ error: "Target not found" });
          return;
        }
        config.targets[idx] = target;
        writeConfig(config);
        res.json({ ok: true });
        break;
      }

      case "deleteTarget": {
        const { targetId } = req.body as { targetId: string };
        config.targets = config.targets.filter((t) => t.id !== targetId);
        if (config.activeTarget === targetId) {
          config.activeTarget = config.targets[0]?.id ?? "";
        }
        writeConfig(config);
        res.json({ ok: true });
        break;
      }

      case "updateLogCollection": {
        const { logCollection } = req.body as { logCollection: LogCollection };
        config.logCollection = {
          ...config.logCollection,
          ...logCollection,
        };
        writeConfig(config);
        res.json({ ok: true });
        break;
      }

      case "installHooks": {
        const rawPort = req.body.port as number | undefined;
        const port = rawPort === undefined ? getServerPort() : rawPort;
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
          res.status(400).json({ error: "port must be an integer between 1 and 65535" });
          return;
        }
        if(!localDashboard(req)){res.status(403).json({error:'请通过本机 Dashboard 安装 hooks'});return;}
        const result = installHooks(port);
        res.json({ ok: true, count: result.installed.length, events: result.installed });
        break;
      }

      case "caffeinate": {
        const { active } = req.body as { active: boolean };
        if (active) {
          const r = caffeinate.start();
          if (!r.ok) {
            res.status(400).json({ error: r.reason ?? "failed to start caffeinate" });
            return;
          }
        } else {
          caffeinate.stop();
        }
        res.json({
          ok: true,
          active: caffeinate.isActive(),
          supported: caffeinate.isSupported(),
        });
        break;
      }

      case "applyClaudeCodeProxy": {
        const { proxyPort, channelId } = req.body as { proxyPort?: number; channelId?: string };
        const port = proxyPort ?? getServerPort();
        const targetChannelId = channelId ?? "default";
        config.claudeCodeChannelId = targetChannelId;
        writeConfig(config);

        const channel = config.channels.find((c) => c.id === targetChannelId);
        const activeTarget = channel
          ? config.targets.find((t) => t.id === channel.activeTarget)
          : undefined;

        const proxyPath = targetChannelId === "default" ? "proxy" : `${targetChannelId}/proxy`;
        changeClaudeSettings(settings => {
        const newEnv: Record<string, string> = { ...settings.env };

        // 1. BASE_URL: 代理地址
        newEnv.ANTHROPIC_BASE_URL = `http://localhost:${port}/${proxyPath}`;

        // 2. MODEL: 前台显示模型名
        if (activeTarget?.anthropicModel) {
          newEnv.ANTHROPIC_MODEL = activeTarget.anthropicModel;
        } else {
          delete newEnv.ANTHROPIC_MODEL;
        }

        // 3. 认证信息（与直连一致）：bearer → ANTHROPIC_AUTH_TOKEN；x-api-key → ANTHROPIC_API_KEY
        if (activeTarget?.auth?.value) {
          const { type, headerName, value } = activeTarget.auth;
          if (type === "bearer") {
            newEnv.ANTHROPIC_AUTH_TOKEN = value;
            delete newEnv.ANTHROPIC_API_KEY;
          } else if (type === "x-api-key") {
            newEnv.ANTHROPIC_API_KEY = value;
            delete newEnv.ANTHROPIC_AUTH_TOKEN;
          } else if (type === "custom" && headerName) {
            newEnv[headerName] = value;
            delete newEnv.ANTHROPIC_API_KEY;
            delete newEnv.ANTHROPIC_AUTH_TOKEN;
          }
        } else {
          delete newEnv.ANTHROPIC_API_KEY;
          delete newEnv.ANTHROPIC_AUTH_TOKEN;
        }

        // 4. hasCompletedOnboarding: 方便首次使用三方模型
        newEnv.hasCompletedOnboarding = "true";

        settings.env = newEnv;
        });
        res.json({ ok: true, channelId: targetChannelId });
        break;
      }

      case "refreshClaudeCodeStatus": {
        const settings = readClaudeSettings();
        const env = (settings.env ?? {}) as Record<string, string>;
        const currentUrl = env["ANTHROPIC_BASE_URL"] ?? "";
        const currentModel = env["ANTHROPIC_MODEL"] ?? "";

        const proxyPattern = /^http:\/\/localhost:\d+\/(?:([a-zA-Z0-9_-]+)\/)?proxy$/;
        const match = currentUrl.match(proxyPattern);

        if (match) {
          config.claudeCodeChannelId = match[1] || "default";
        } else {
          delete config.claudeCodeChannelId;
        }

        writeConfig(config);
        res.json({
          ok: true,
          detected: !!match,
          channelId: match ? (match[1] || "default") : undefined,
          currentUrl: currentUrl || null,
          currentModel: currentModel || null,
        });
        break;
      }

      case "restoreClaudeCodeProxy": {
        const channelId = config.claudeCodeChannelId ?? "default";
        const channel = config.channels.find((c) => c.id === channelId);
        const target = channel
          ? config.targets.find((t) => t.id === channel.activeTarget)
          : undefined;

        if (!target) {
          res.status(400).json({
            error: `通道「${channelId}」无可用 target，无法切到直连。请先为该通道选择一个活动目标。`,
          });
          return;
        }

        changeClaudeSettings(settings => { settings.env = buildDirectEnv(settings.env ?? {}, target); });

        delete config.claudeCodeChannelId;
        writeConfig(config);
        res.json({
          ok: true,
          restoredUrl: target.url,
          restoredModel: target.anthropicModel ?? null,
          restoredApiKey: target.auth?.value ? true : false,
        });
        break;
      }

      case "addChannel": {
        const { channel } = req.body as { channel: Omit<Channel, "id"> & { id?: string } };
        const channelId = channel.id?.trim() || uuidv4();
        if (!/^[a-zA-Z0-9_-]+$/.test(channelId)) {
          res.status(400).json({ error: "通道 ID 只能包含字母、数字、连字符和下划线" });
          return;
        }
        if (getChannels().find((c) => c.id === channelId)) {
          res.status(400).json({ error: `通道 ID '${channelId}' 已存在` });
          return;
        }
        const newChannel: Channel = { ...channel, id: channelId };
        addChannel(newChannel);
        res.json({ ok: true, channel: newChannel });
        break;
      }

      case "updateChannel": {
        const { channel } = req.body as { channel: Channel };
        const channels = getChannels();
        const idx = channels.findIndex((c) => c.id === channel.id);
        if (idx === -1) {
          res.status(404).json({ error: "Channel not found" });
          return;
        }
        channels[idx] = channel;
        config.channels = channels;
        writeConfig(config);
        res.json({ ok: true });
        break;
      }

      case "deleteChannel": {
        const { channelId } = req.body as { channelId: string };
        if (channelId === "default") {
          res.status(400).json({ error: "Cannot delete default channel" });
          return;
        }
        deleteChannel(channelId);
        res.json({ ok: true });
        break;
      }

      case "updateProjectRemark": {
        const { cwd, remark } = req.body as { cwd: string; remark: string };
        if (typeof cwd !== "string" || typeof remark !== "string") {
          res.status(400).json({ error: "cwd and remark must be strings" });
          return;
        }
        updateProjectRemark(cwd, remark);
        res.json({ ok: true });
        break;
      }

      case "setChannelActive": {
        const { channelId, targetId } = req.body as { channelId: string; targetId: string };
        if (!config.targets.find((t) => t.id === targetId)) {
          res.status(404).json({ error: "Target not found" });
          return;
        }
        setChannelActiveTarget(channelId, targetId);
        // 重新读取 config 以获取最新状态
        const updatedConfig = readConfig();
        // 自动联动：如果该通道已接入 Claude Code，更新 settings
        autoLinkIfConnected(updatedConfig, channelId, targetId);
        res.json({ ok: true });
        break;
      }

      case "testDingTalk": {
        const { accessToken, secret, source } = req.body as {
          accessToken?: string;
          secret?: string;
          source?: "claude" | "codex";
        };
        const notificationConfig = source === "codex" ? config.codexNotifications : config.notifications;
        const productName = source === "codex" ? "Codex" : "Claude Code";
        const token = accessToken ?? notificationConfig?.dingtalk?.accessToken ?? "";
        const sec = secret ?? notificationConfig?.dingtalk?.secret ?? "";
        const r = await sendDingTalkMarkdown(
          token,
          sec,
          `${productName} · 测试`,
          `### ${productName} 钉钉通知测试\n\n配置生效 ✅\n\n- time: ${new Date().toLocaleString()}`,
        );
        if (!r.ok) {
          res.status(400).json({ error: r.error ?? "send failed" });
          return;
        }
        res.json({ ok: true });
        break;
      }

      case "testFeishu": {
        const { webhookUrl, secret, source, platform = "feishu" } = req.body;
        if (platform !== "feishu" && platform !== "lark") {
          res.status(400).json({ error: "Unknown messaging platform" });
          return;
        }
        const settings = source === "codex" ? config.codexNotifications : config.notifications;
        const channel = platform === "lark" ? settings?.lark : settings?.feishu;
        const productName = source === "codex" ? "Codex" : "Claude Code";
        const label = platform === "lark" ? "Lark" : tr("飞书", "Feishu");
        const r = await sendFeishuText(
          webhookUrl ?? channel?.webhookUrl ?? "",
          secret ?? channel?.secret ?? "",
          `${productName} · ${label} · ${tr("通知测试成功", "Test notification")}\n${new Date().toLocaleString()}`,
          platform,
        );
        if (!r.ok) {
          res.status(400).json({ error: r.error ?? "send failed" });
          return;
        }
        res.json({ ok: true });
        break;
      }

      case "updateNotifications": {
        const { notifications, notificationScope } = req.body as {
          notifications: NotificationSettings;
          notificationScope?: "claude" | "codex";
        };
        const prev = notificationScope === "codex"
          ? config.codexNotifications ?? {}
          : config.notifications ?? {};
        const codex = notificationScope === "codex";
        const error = validateNotifications(notifications, codex ? "config.codexNotifications" : "config.notifications");
        if (!notifications || error) {
          res.status(400).json({ error: error ?? "Missing notifications" });
          return;
        }
        for (const platform of platforms) {
          const patch = notifications[platform];
          if (!patch) continue;
          if (patch.delivery === "app") {
            res.status(400).json({ error: "请通过私聊绑定启用可回复通知" });
            return;
          }
        }
        const next: NotificationSettings = { ...prev, ...notifications };
        for (const key of ["macos", "dingtalk", ...platforms] as const) {
          const patch = notifications[key];
          if (!patch) continue;
          next[key] = {
            ...prev[key],
            ...patch,
            events: patch.events ? { ...prev[key]?.events, ...patch.events } : prev[key]?.events,
          };
        }
        if (codex) config.codexNotifications = next;
        else config.notifications = next;
        writeConfig(config);
        if (!codex) for (const platform of platforms) {
          if (notifications[platform]?.delivery === "webhook" || notifications[platform]?.enabled === false) {
            cancelNotificationPairing(platform);
          }
        }
        if (!codex && platforms.some(p => next[p]?.delivery === "app" && next[p]?.enabled && !prev[p]?.enabled)) {
          startFeishuRemoteBridge();
        }
        res.json({ ok: true, notifications: next });
        break;
      }

      case "updateRemoteBridge": {
        const { remoteBridge } = req.body as { remoteBridge: Config["remoteBridge"] };
        const invalid = validateRemoteBridge(remoteBridge);
        if (!remoteBridge || invalid || remoteBridge.wechat !== undefined) {
          res.status(400).json({ error: invalid ?? "Use the local WeChat settings for account changes" });
          return;
        }
        const prev = config.remoteBridge ?? {};
        const next = {
          ...prev,
          ...(remoteBridge ?? {}),
          authToken: remoteBridge?.authToken || prev.authToken,
          wechat: prev.wechat,
          web: {
            ...(prev.web ?? {}),
            ...(remoteBridge?.web ?? {}),
          },
          feishu: {
            ...(prev.feishu ?? {}),
            ...(remoteBridge?.feishu ?? {}),
            bots: remoteBridge?.feishu?.bots
              ? [
                  ...remoteBridge.feishu.bots
                    .filter(bot => !prev.feishu?.bots?.some(b => b.notificationOnly && b.id === bot.id))
                    .map(bot => {
                      const previous = prev.feishu?.bots?.find(b => b.id === bot.id && b.appId === bot.appId &&
                        (b.platform ?? "feishu") === (bot.platform ?? "feishu"));
                      return { ...bot, localResume: previous?.localResume };
                    }),
                  ...(prev.feishu?.bots ?? []).filter(bot => bot.notificationOnly),
                ]
              : prev.feishu?.bots ?? [],
            progressCard: {
              ...(prev.feishu?.progressCard ?? {}),
              ...(remoteBridge?.feishu?.progressCard ?? {}),
            },
          },
          allowedCwds: remoteBridge?.allowedCwds ?? prev.allowedCwds ?? [],
        };
        const error = validateRemoteBridge(next);
        if (error) {
          res.status(400).json({ error });
          return;
        }
        config.remoteBridge = next;
        writeConfig(config);
        restartFeishuRemoteBridge();
        res.json({ ok: true, remoteBridge: publicConfig(config).remoteBridge });
        break;
      }

      case "installRemoteBridgeChannel": {
        const { cwd } = req.body as { cwd?: string };
        const result = installRemoteMcpConfig(cwd || process.cwd(), getServerPort());
        res.json({
          ok: true,
          file: result.file,
          serverName: result.serverName,
          remoteBridge: publicConfig({
            ...config,
            remoteBridge: result.remoteBridge,
          }).remoteBridge,
        });
        break;
      }

      case "launchRemoteBridgeChannel": {
        const { cwd } = req.body as { cwd?: string };
        const targetCwd = cwd || config.remoteBridge?.defaultCwd || process.cwd();
        const result = launchRemoteBridgeChannelForCwd(targetCwd);
        if (!result.ok) {
          res.status(400).json(result);
          return;
        }
        res.json(result);
        break;
      }

      case "testFeishuApp": {
        const { botId, chatId } = req.body as { botId?: string; chatId?: string };
        try {
          await testFeishuApp(botId, chatId);
          res.json({ ok: true });
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        }
        break;
      }

      case "installRemoteFeishuSkill": {
        const { botId } = req.body as { botId?: string };
        const target = findRemoteFeishuSkillTarget(config, botId);
        if (!target) {
          res.status(400).json({ error: "Bot not found" });
          return;
        }
        if (!target.cwd) {
          res.status(400).json({ error: "机器人需要先配置默认路径" });
          return;
        }
        try {
          assertAllowedCwd(target.cwd);
          const result = installFeishuRemoteSkill({
            cwd: target.cwd,
            botId: target.botId,
            botName: target.botName,
          });
          res.json({ ok: true, status: result.status });
        } catch (err) {
          res.status(400).json({
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }

      case "uninstallRemoteFeishuSkill": {
        const { botId } = req.body as { botId?: string };
        const target = findRemoteFeishuSkillTarget(config, botId);
        if (!target) {
          res.status(400).json({ error: "Bot not found" });
          return;
        }
        if (!target.cwd) {
          res.status(400).json({ error: "机器人需要先配置默认路径" });
          return;
        }
        try {
          assertAllowedCwd(target.cwd);
          const result = uninstallFeishuRemoteSkill({
            cwd: target.cwd,
            botId: target.botId,
            botName: target.botName,
          });
          res.json({ ok: true, status: result.status });
        } catch (err) {
          res.status(400).json({
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }

      case "updateBudget": {
        const { budget } = req.body as { budget: BudgetConfig };
        config.budget = { ...(config.budget ?? {}), ...budget };
        writeConfig(config);
        res.json({ ok: true, budget: config.budget });
        break;
      }

      default:
        res.status(400).json({ error: "Unknown action" });
    }
    } catch(error) {if (!res.headersSent) res.status(400).json({error:(error as Error).message});}
  });

  // Config export（敏感字段已脱敏）
  app.get("/api/config/export", (_req: Request, res: Response) => {
    const config = readConfig();
    res.json(sanitizeConfigForExport(config));
  });

  // Config import（智能合并，保留当前敏感值）
  app.post("/api/config/import", (req: Request, res: Response) => {
    if (!localDashboard(req)) {res.status(403).json({error:"请在本机导入配置"});return;}
    const validationError = validateConfigImport(req.body);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    const importConfig = req.body as Config;
    const currentConfig = readConfig();
    const merged = mergeConfig(importConfig, currentConfig);
    writeConfig(merged);
    restartFeishuRemoteBridge();

    res.json({
      ok: true,
      targetCount: merged.targets.length,
      channelCount: merged.channels.length,
    });
  });

  // 清空日志或 hooks
  app.delete("/api/query", (req: Request, res: Response) => {
    const type = req.query.type as string;

    if (type === "logs") {
      clearLogs();
      res.json({ ok: true });
      return;
    }

    if (type === "hooks") {
      clearHooks();
      res.json({ ok: true });
      return;
    }

    if (type === "cost") {
      clearCostRecords();
      res.json({ ok: true });
      return;
    }

    res.status(400).json({ error: "type must be logs, hooks, or cost" });
  });

  // 关闭服务
  app.post("/api/shutdown", (_req: Request, res: Response) => {
    res.json({ ok: true });
    setTimeout(() => process.kill(process.pid,"SIGTERM"), 200);
  });
};
