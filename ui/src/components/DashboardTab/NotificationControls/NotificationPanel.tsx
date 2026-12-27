import { useState } from "react";
import { t } from "../../../i18n";
import {
  testDingTalk, testFeishu, updateNotifications,
  type ChannelEvents, type NotificationSettings,
} from "../../../lib/api";
import {
  anyEvents, domain, useOperation,
  type AppStatus, type NotificationChannel, type Platform, type Scope,
} from "../useNotifications";
import { Feedback, Toggle } from "./parts";
import { ReplyNotifications } from "./ReplyNotifications";
import styles from "./index.module.css";

interface Props {
  channel: NotificationChannel;
  scope: Scope;
  settings: NotificationSettings;
  status?: AppStatus;
  canLeave: () => boolean;
  onChange: () => Promise<void>;
  editBot: (id: string) => void;
}

export function NotificationPanel({ channel, scope, settings, status, canLeave, onChange, editBot }: Props) {
  const [pending, setPending] = useState<{ enabled?: boolean; events?: ChannelEvents }>();
  const config = { ...settings[channel], ...pending, events: { ...settings[channel]?.events, ...pending?.events } };
  const platform = channel === "feishu" || channel === "lark" ? channel : null;
  const hasReplies = platform && scope === "claude";
  const activeDelivery = hasReplies ? settings[platform]?.delivery ?? "webhook" : "webhook";
  const [choice, setDelivery] = useState<typeof activeDelivery>();
  const delivery = choice ?? activeDelivery;
  const operation = useOperation();
  const saveSwitches = (patch: { enabled?: boolean; events?: ChannelEvents }) =>
    operation.run(async () => {
      setPending(patch);
      try {
        await updateNotifications({ [channel]: patch }, scope);
        await onChange();
      } finally {
        setPending(undefined);
      }
    });
  const hooks: [keyof ChannelEvents, string, string][] = [
    ["stop", "Stop", t("任务完成", "Task completed")],
    ["subagentStop", "SubagentStop", t("子代理完成", "Subagent completed")],
    scope === "codex"
      ? ["notification", "PermissionRequest", t("请求权限", "Permission requested")]
      : ["notification", "Notification", t("Claude Code 通知", "Claude Code notification")],
  ];

  return (
    <>
      <div className={styles.row}>
        <Toggle checked={!!config?.enabled} disabled={operation.running}
          onChange={(enabled) => void saveSwitches({ enabled })}>
          {t("启用通知", "Enable notifications")}
        </Toggle>
        {hasReplies && <label className={styles.inline}>
          {t("接收方式", "Delivery")}
          <select value={delivery} onChange={(e) => {
            if (canLeave()) setDelivery(e.target.value as typeof delivery);
          }}>
            <option value="webhook">{t("群 Webhook", "Group webhook")}</option>
            <option value="app">{t("可回复私聊", "Replyable DM")}</option>
          </select>
        </label>}
      </div>
      {channel === "macos" && <p className={styles.hint}>
        {t("在这台 Mac 上接收 Claude Code 系统通知及提示音。", "Get Claude Code alerts with sound on this Mac.")}
      </p>}
      {scope === "codex" && <p className={styles.hint}>
        {t("仅发送 Codex Hooks 通知，与 Claude Code 的配置相互独立。", "These webhooks deliver Codex events only. Claude Code has separate settings.")}
      </p>}
      <fieldset className={styles.events} disabled={operation.running}>
        <legend>{t("通知事件", "Events")}</legend>
        <div className={styles.options}>
          {hooks.map(([key, label, description]) => (
            <label key={key} title={description}>
              <input type="checkbox" checked={!!config?.events?.[key]}
                onChange={(e) => void saveSwitches({ events: { [key]: e.target.checked } })} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      {config?.enabled && !anyEvents(config.events) &&
        <p className={styles.hint}>{t("请至少选择一个事件。", "Select at least one event to receive notifications.")}</p>}
      <Feedback operation={operation} />

      {platform && delivery === "app" ? (
        <ReplyNotifications platform={platform} status={status} onChange={onChange} editBot={editBot} />
      ) : channel !== "macos" && (
        <Webhook channel={channel} scope={scope} settings={settings} onChange={onChange}
          switching={activeDelivery === "app"} />
      )}
    </>
  );
}

function Webhook({ channel, scope, settings, switching, onChange }:
  Pick<Props, "scope" | "settings" | "onChange"> & { channel: Platform | "dingtalk"; switching: boolean }) {
  const isDing = channel === "dingtalk";
  const token = isDing ? settings.dingtalk?.accessToken : settings[channel]?.webhookUrl;
  const signature = settings[channel]?.secret;
  const [draft, setDraft] = useState<{ value: string; secret: string }>();
  const value = draft?.value ?? token ?? "";
  const secret = draft?.secret ?? signature ?? "";
  const operation = useOperation();
  const url = value.trim();
  const key = secret.trim();
  const dirty = value !== (token ?? "") || secret !== (signature ?? "");
  const save = () => operation.run(async () => {
    const credentials = isDing
      ? { accessToken: url, secret: key }
      : { webhookUrl: url, secret: key, ...(scope === "claude" ? { delivery: "webhook" } : {}) };
    await updateNotifications({ [channel]: credentials }, scope);
    await onChange();
    setDraft(undefined);
    return t("已保存 Webhook 设置", "Webhook settings saved");
  });
  const test = () => operation.run(async () => {
    if (isDing) await testDingTalk(url, key, scope);
    else await testFeishu(url, key, scope, channel);
    return t("测试消息已发送，请到群内确认。", "Test sent. Check your group chat.");
  });

  return (
    <div className={styles.stack} data-dirty={dirty}>
      <p className={styles.hint}>
        {isDing
          ? t("在群设置中添加自定义机器人，选择加签，填入 Webhook 里的 access_token 和加签密钥。",
            "Add a custom group bot with signing enabled. Enter the access_token from its webhook URL and the signing secret.")
          : t("在群设置中添加自定义机器人，启用签名校验，填入完整的 Webhook URL 和签名密钥。",
            "Add a custom group bot, enable signature verification and enter the full webhook URL and signing secret.")}
      </p>
      <label className={styles.field}>
        {isDing ? "Access token" : "Webhook URL"}
        <input type="password" autoComplete="off" value={value} spellCheck={false}
          placeholder={isDing ? "access_token" : `https://${domain(channel)}/open-apis/bot/v2/hook/…`}
          disabled={operation.running} onChange={(e) => { setDraft({ value: e.target.value, secret }); operation.clear(); }} />
      </label>
      <label className={styles.field}>
        {t("签名密钥", "Signing secret")}
        <input type="password" autoComplete="off" value={secret} placeholder={isDing ? "SEC…" : "Secret"}
          spellCheck={false} disabled={operation.running} onChange={(e) => { setDraft({ value, secret: e.target.value }); operation.clear(); }} />
      </label>
      {switching && <p className={styles.hint}>
        {t("保存后通知将改发到群里，私聊不再接收通知。", "Saving switches delivery from private messages to the group.")}
      </p>}
      <div className={styles.actions}>
        <button type="button" className="btnPrimary" disabled={operation.running || (switching && !url)} onClick={save}>
          {switching ? t("切换到群通知", "Switch to group") : t("保存", "Save")}
        </button>
        <button type="button" disabled={operation.running || !url || (isDing && !key)} onClick={test}>
          {t("发送测试消息", "Send test message")}
        </button>
      </div>
      <Feedback operation={operation} />
    </div>
  );
}
