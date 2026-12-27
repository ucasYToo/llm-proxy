import { useEffect, useState } from "react";
import { errorText, t } from "../../../i18n";
import {
  fetchFeishuRemoteSkillStatuses, installFeishuRemoteSkillApi, uninstallFeishuRemoteSkillApi,
  updateRemoteBridge, testFeishuApp, type FeishuRemoteSkillStatus, type RemoteBridgeConfig,
  type RemoteBridgeDeliveryMode, type RemoteBridgeFeishuBotConfig as Bot, type RemoteBridgePermissionMode,
} from "../../../lib/api";
import { channelNames, stateLabel, useOperation, type AppStatus, type Platform } from "../useNotifications";
import { Feedback, Toggle } from "../NotificationControls/parts";
import styles from "../NotificationControls/index.module.css";

interface Props {
  config?: RemoteBridgeConfig;
  onChange: () => Promise<void>;
}

const lines = (raw: string) => raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const optional = t("可选", "Optional");
const saved = t("设置已保存", "Settings saved");

function bridgeFields(config?: RemoteBridgeConfig) {
  return {
    enabled: !!config?.enabled,
    webEnabled: config?.web?.enabled ?? true,
    botsEnabled: !!config?.feishu?.enabled,
    publicBaseUrl: config?.web?.publicBaseUrl ?? "",
    allowedCwds: (config?.allowedCwds ?? []).join("\n"),
    claudeCommand: config?.claudeCommand ?? "claude",
    permissionMode: config?.permissionMode ?? "default",
    deliveryMode: config?.deliveryMode ?? "cli",
  };
}

export function BridgeSettings({ config, onChange }: Props) {
  const [fields, setFields] = useState(() => bridgeFields(config));
  const operation = useOperation();
  const patch = (changes: Partial<typeof fields>) => {
    setFields({ ...fields, ...changes });
    operation.clear();
  };
  const save = () => operation.run(async () => {
    // Update only shared settings. The server retains per-bot credentials,
    // pairing data, WeChat accounts and the local bridge token.
    const next = await updateRemoteBridge({
      enabled: fields.enabled,
      web: { enabled: fields.webEnabled, publicBaseUrl: fields.publicBaseUrl.trim() },
      feishu: { enabled: fields.botsEnabled },
      allowedCwds: lines(fields.allowedCwds),
      claudeCommand: fields.claudeCommand.trim() || "claude",
      permissionMode: fields.permissionMode,
      deliveryMode: fields.deliveryMode,
    });
    setFields(bridgeFields(next));
    await onChange();
    return saved;
  });

  return (
    <fieldset className={styles.stack} disabled={operation.running}
      data-dirty={JSON.stringify(fields) !== JSON.stringify(bridgeFields(config))}>
      <div className={styles.row}>
        <Toggle checked={fields.enabled} onChange={(enabled) => patch({ enabled })}>
          {t("启用远程对话", "Enable Remote Bridge")}
        </Toggle>
        <div className={styles.options}>
          <label>
            <input type="checkbox" checked={fields.webEnabled} onChange={(e) => patch({ webEnabled: e.target.checked })} />
            Web
          </label>
          <label>
            <input type="checkbox" checked={fields.botsEnabled} onChange={(e) => patch({ botsEnabled: e.target.checked })} />
            {t("飞书和 Lark 机器人", "Feishu and Lark bots")}
          </label>
        </div>
      </div>
      <p className={styles.hint}>
        {t("各渠道单独设置机器人、授权用户和项目。微信远程对话和引用续接也需要开启远程对话。",
          "Set bots, users and projects in each channel. WeChat also requires Remote Bridge for new chats and quoted replies.")}
      </p>
      <div className={styles.grid}>
        <label className={styles.field}>{t("Claude 命令", "Claude command")}
          <input type="text" value={fields.claudeCommand} spellCheck={false} placeholder="claude"
            onChange={(e) => patch({ claudeCommand: e.target.value })} />
        </label>
        <label className={styles.field}>Dashboard URL
          <input type="text" value={fields.publicBaseUrl} spellCheck={false} placeholder="https://your-tunnel.example.com"
            onChange={(e) => patch({ publicBaseUrl: e.target.value })} />
        </label>
        <label className={styles.field}>{t("权限模式", "Permission mode")}
          <select value={fields.permissionMode} onChange={(e) => patch({ permissionMode: e.target.value as RemoteBridgePermissionMode })}>
            {["default", "acceptEdits", "bypassPermissions", "plan"].map((value) => <option key={value}>{value}</option>)}
          </select>
        </label>
        <label className={styles.field}>{t("执行方式", "Delivery mode")}
          <select value={fields.deliveryMode} onChange={(e) => patch({ deliveryMode: e.target.value as RemoteBridgeDeliveryMode })}>
            <option value="cli">CLI</option>
            <option value="channel">MCP channel</option>
            <option value="auto">{t("自动", "Auto")}</option>
          </select>
        </label>
      </div>
      <label className={styles.field}>{t("允许的项目路径", "Allowed project paths")}
        <textarea spellCheck={false} rows={3} value={fields.allowedCwds}
          onChange={(e) => patch({ allowedCwds: e.target.value })}
          placeholder={t("每行一个绝对路径", "One absolute path per line")} />
      </label>
      <div className={styles.actions}>
        <button type="button" className="btnPrimary" onClick={save}>{t("保存并应用", "Save and apply")}</button>
        <Feedback operation={operation} />
      </div>
    </fieldset>
  );
}

function botFields(bot: Bot, config?: RemoteBridgeConfig) {
  const legacyUsers = (bot.platform ?? "feishu") === (config?.feishu?.platform ?? "feishu")
    ? config?.feishu?.allowedUserIds : undefined;
  return {
    enabled: bot.enabled ?? true,
    name: bot.name ?? "",
    handler: bot.handler ?? "bridge",
    defaultCwd: bot.defaultCwd ?? config?.defaultCwd ?? "",
    appId: bot.appId ?? "",
    appSecret: bot.appSecret ?? "",
    encryptKey: bot.encryptKey ?? "",
    verificationToken: bot.verificationToken ?? "",
    allowedUserIds: (bot.allowedUserIds ?? legacyUsers ?? []).join("\n"),
    progressCard: {
      enabled: true, showPartialAnswer: true, showToolEvents: true,
      ...config?.feishu?.progressCard, ...bot.progressCard,
    },
  };
}

function getBots(config?: RemoteBridgeConfig): Bot[] {
  const app = config?.feishu;
  if (!app) return [];
  if (app.bots) return app.bots;
  if (!app.appId && !app.appSecret) return [];
  // Older dashboards used a single application at remoteBridge.feishu.
  return [{
    id: "default", name: t("默认机器人", "Default bot"), enabled: true,
    platform: app.platform, appId: app.appId, appSecret: app.appSecret,
    encryptKey: app.encryptKey, verificationToken: app.verificationToken,
  }];
}

export function RemoteBots({ config, platform, status, initialBotId, onChange, openBridge }: Props & {
  platform: Platform; status?: AppStatus; initialBotId?: string; openBridge: () => void;
}) {
  const all = getBots(config);
  const bots = all.filter((b) => (b.platform ?? "feishu") === platform && !b.notificationOnly);
  const [selected, setSelected] = useState(initialBotId);
  const [adding, setAdding] = useState<Bot>();
  const current = adding ?? bots.find((b) => b.id === selected) ?? bots[0];
  const [changes, setChanges] = useState<ReturnType<typeof botFields>>();
  const [chatId, setChatId] = useState("");
  const operation = useOperation();
  const dirty = !!adding || !!(changes && current && JSON.stringify(changes) !== JSON.stringify(botFields(current, config)));
  const fields = changes ?? botFields(current ?? {}, config);

  const switchBot = (id?: string, next?: Bot) => {
    if (dirty && !window.confirm(t("放弃当前机器人的更改？", "Discard changes to this bot?"))) return;
    setChanges(undefined);
    setSelected(id);
    setAdding(next);
    setChatId("");
    operation.clear();
  };
  const add = () => switchBot(undefined, {
    id: `bot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    platform, name: `${channelNames[platform]} ${t("机器人", "bot")} ${bots.length + 1}`,
  });
  const patch = (input: Partial<typeof fields>) => {
    setChanges({ ...fields, ...input });
    operation.clear();
  };
  const save = (remove = false) => operation.run(async () => {
    if (!current) return;
    if (remove && !window.confirm(t("删除该机器人及其绑定？", "Remove this bot and its pairing?"))) return;
    const next: Bot = {
      ...current, ...fields, platform,
      name: fields.name.trim(), defaultCwd: fields.defaultCwd.trim(),
      appId: fields.appId.trim(), appSecret: fields.appSecret.trim(),
      verificationToken: fields.verificationToken.trim(), encryptKey: fields.encryptKey.trim(),
      allowedUserIds: lines(fields.allowedUserIds),
    };
    // The array spans both platforms. Keep other bots, IDs and their order.
    const updated = adding ? [...all, next]
      : remove ? all.filter((bot) => bot !== current)
      : all.map((bot) => bot === current ? next : bot);
    await updateRemoteBridge({
      feishu: {
        bots: updated,
        // Prevent an empty list from reviving a deleted legacy app on restart.
        ...(remove && !updated.length ? { appId: "", appSecret: "", encryptKey: "", verificationToken: "" } : {}),
      },
    });
    await onChange();
    setSelected(remove ? undefined : current.id);
    setAdding(undefined);
    setChanges(undefined);
    if (remove) setChatId("");
    return remove ? t("机器人已删除", "Bot removed") : saved;
  });
  const test = () => operation.run(async () => {
    await testFeishuApp(current?.id, chatId.trim() || undefined);
    return chatId.trim() ? t("测试消息已发送", "Test message sent") : t("应用凭据有效", "App credentials verified");
  });
  const needsSetup = !config?.enabled || !config.feishu?.enabled;
  const incomplete = !fields.appId.trim() || !fields.appSecret.trim() || !fields.defaultCwd.trim();
  const cardOptions = [
    ["enabled", t("进度卡片", "Progress card")],
    ["showPartialAnswer", t("回复预览", "Reply preview")],
    ["showToolEvents", t("工具摘要", "Tool summary")],
  ] as const;

  return (
    <fieldset className={`${styles.stack} ${styles.botEditor}`} disabled={operation.running} data-dirty={dirty}>
      {needsSetup && <p className={styles.hint}>
        {t("需在 Remote Bridge 中开启远程对话和飞书／Lark 机器人。", "Enable Remote Bridge and Feishu/Lark bots to receive remote commands.")}{" "}
        <button type="button" className={styles.link} onClick={openBridge}>{t("前往设置", "Open settings")} →</button>
      </p>}
      <div className={styles.row}>
        {!current ? <p className={styles.hint}>
          {t("尚未添加机器人。请准备已开启长连接的自建应用。", "No bots yet. Use a custom app with a persistent connection.")}
        </p> : (
          <select className={styles.picker} value={current.id} aria-label={t("选择机器人", "Select bot")}
            onChange={(e) => switchBot(e.target.value)}>
            {bots.map((b) => {
              const live = status?.connections?.find((c) => c.id === b.id);
              return <option key={b.id} value={b.id}>
                {b.name || b.id} · {stateLabel[live?.state ?? (b.enabled === false ? "disabled" : "loading")]}
              </option>;
            })}
            {adding && <option value={adding.id}>{t("新机器人", "New bot")}</option>}
          </select>
        )}
        {adding ? (
          <button type="button" onClick={() => switchBot()}>{t("取消", "Cancel")}</button>
        ) : (
          <button type="button" className={current ? undefined : "btnPrimary"} onClick={add}>
            + {t("添加机器人", "Add bot")}
          </button>
        )}
        {current && <Toggle checked={fields.enabled} onChange={(enabled) => patch({ enabled })}>{t("启用", "Enabled")}</Toggle>}
      </div>
      {current && <>
        <div className={styles.grid}>
          <label className={styles.field}>{t("机器人名称", "Bot name")}
            <input type="text" value={fields.name} onChange={(e) => patch({ name: e.target.value })} />
          </label>
          <label className={styles.field}>{t("会话处理器", "Session handler")}
            <select value={fields.handler} onChange={(e) => patch({ handler: e.target.value as typeof fields.handler })}>
              <option value="bridge">Remote Bridge</option>
              <option value="superagent">SuperAgent</option>
            </select>
          </label>
          <label className={styles.field}>App ID
            <input type="text" value={fields.appId} placeholder="cli_…" spellCheck={false}
              onChange={(e) => patch({ appId: e.target.value })} />
          </label>
          <label className={styles.field}>App Secret
            <input type="password" autoComplete="off" value={fields.appSecret}
              onChange={(e) => patch({ appSecret: e.target.value })} />
          </label>
          <label className={styles.field}>{t("默认路径", "Default project path")}
            <input type="text" value={fields.defaultCwd} placeholder="/Users/you/project" spellCheck={false}
              onChange={(e) => patch({ defaultCwd: e.target.value })} />
          </label>
          <label className={styles.field}>{t("测试 Chat ID", "Test chat ID")}
            <input type="text" value={chatId} placeholder={optional} spellCheck={false}
              onChange={(e) => { setChatId(e.target.value); operation.clear(); }} />
          </label>
        </div>
        <label className={styles.field}>
          {t("允许的用户", "Allowed users")}
          <textarea rows={2} value={fields.allowedUserIds} spellCheck={false}
            placeholder={t("每行一个 open_id 或 user_id", "One open_id or user_id per line")}
            onChange={(e) => patch({ allowedUserIds: e.target.value })} />
          {!fields.allowedUserIds.trim() && <span className={styles.hint}>
            {fields.handler === "superagent"
              ? t("留空时仅可私聊查询自己的 open_id。", "When empty, a private message can only look up the sender’s open_id.")
              : t("留空时不限制发送人，建议仅填写自己的 ID。", "An empty list allows any sender. Enter your own ID to restrict access.")}
          </span>}
        </label>
        {fields.handler === "superagent"
          ? <a href="/superagent/" target="_blank" rel="noreferrer">{t("打开助手工作台", "Open SuperAgent workspace")} ↗</a>
          : current.id && <Skill key={current.id} botId={current.id} cwd={fields.defaultCwd} disabled={dirty} />}
        <details key={current.id} className={styles.advanced}>
          <summary>{t("高级设置", "Advanced settings")}</summary>
          <div className={styles.grid}>
            <label className={styles.field}>Encrypt Key
              <input type="password" autoComplete="off" value={fields.encryptKey} placeholder={optional}
                onChange={(e) => patch({ encryptKey: e.target.value })} />
            </label>
            <label className={styles.field}>Verify Token
              <input type="password" autoComplete="off" value={fields.verificationToken} placeholder={optional}
                onChange={(e) => patch({ verificationToken: e.target.value })} />
            </label>
          </div>
          <div className={styles.options}>
            {cardOptions.map(([key, label]) => (
              <label key={key}><input type="checkbox" checked={fields.progressCard[key]}
                onChange={(e) => patch({ progressCard: { ...fields.progressCard, [key]: e.target.checked } })} />
                {label}
              </label>
            ))}
          </div>
        </details>
        <div className={styles.actions}>
          <button type="button" className="btnPrimary" disabled={fields.enabled && incomplete} onClick={() => save()}>
            {t("保存并应用", "Save and apply")}
          </button>
          <button type="button" disabled={dirty || incomplete || !fields.enabled} onClick={test}>
            {chatId.trim() ? t("发送测试消息", "Send test message") : t("验证凭据", "Verify credentials")}
          </button>
          {!adding && <button type="button" className="btnDanger" onClick={() => save(true)}>
            {t("删除", "Remove")}
          </button>}
          <Feedback operation={operation} />
        </div>
      </>}
      {!current && <Feedback operation={operation} />}
    </fieldset>
  );
}

const normalizePath = (path?: string | null) => path?.trim().replace(/[/\\]+$/, "");
function Skill({ botId, cwd, disabled }: { botId: string; cwd: string; disabled: boolean }) {
  const [status, setStatus] = useState<FeishuRemoteSkillStatus>();
  const [error, setError] = useState("");
  const operation = useOperation();
  useEffect(() => {
    if (disabled) return;
    let active = true;
    fetchFeishuRemoteSkillStatuses().then(({ statuses }) => {
      if (!active) return;
      setError("");
      setStatus(statuses.find((item) => item.botId === botId && normalizePath(item.cwd) === normalizePath(cwd)));
    }).catch((e) => { if (active) setError(errorText(e.message)); });
    return () => { active = false; };
  }, [botId, disabled, cwd]);
  const change = (install: boolean) => operation.run(async () => {
    const mutate = install ? installFeishuRemoteSkillApi : uninstallFeishuRemoteSkillApi;
    const result = await mutate(botId);
    setStatus(result.status);
  });
  const label = disabled || !status ? t("保存后可安装", "Save before installing")
    : status.error ? t("目录不可用", "Directory unavailable")
    : status.needsUpdate ? t("有更新", "Update available")
    : status.installed ? `${t("已安装", "Installed")} ${status.version ?? ""}`
    : t("未安装", "Not installed");
  return (
    <>
      <div className={styles.inline}>
        <span title={status?.skillPath ?? cwd}>{t("文件回传 Skill", "File return skill")} · {label}</span>
        <button type="button" className="btnSm" disabled={disabled || operation.running || !status || !!status.error}
          onClick={() => change(true)}>
          {status?.installed ? status.needsUpdate ? t("更新", "Update") : t("重装", "Reinstall") : t("安装", "Install")}
        </button>
        {status?.installed && <button type="button" className="btnSm" disabled={disabled || operation.running} onClick={() => change(false)}>
          {t("移除", "Remove")}
        </button>}
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <Feedback operation={operation} />
    </>
  );
}
