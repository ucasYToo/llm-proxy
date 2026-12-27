import { useEffect, useRef, useState } from "react";
import { t } from "../../../i18n";
import { serviceAction } from "../../../lib/api";
import { stateLabel, useOperation, type AppStatus, type Platform } from "../useNotifications";
import { Feedback } from "./parts";
import styles from "./index.module.css";

interface Pair {
  botId: string;
  command: string;
  expiresAt: number;
  previous: AppStatus;
}

export function ReplyNotifications({ platform, status, onChange, editBot }: {
  platform: Platform;
  status?: AppStatus;
  onChange: () => Promise<void>;
  editBot: (id: string) => void;
}) {
  const [id, setId] = useState<string>();
  const [appId, setAppId] = useState("");
  const [editing, setEditing] = useState(false);
  const [secret, setSecret] = useState("");
  const [pair, setPair] = useState<Pair>();
  const [message, setMessage] = useState("");
  const operation = useOperation();
  const commandRef = useRef<HTMLInputElement>(null);

  // The status hook polls only while the channels dialog is open. Wait for a
  // response newer than the one shown when we requested the pairing command.
  useEffect(() => {
    if (!status || !pair || status === pair.previous) return;
    if (status.pairingBot === pair.botId && Date.now() < pair.expiresAt) return;
    setPair(undefined);
    const paired = status.delivery === "app" && status.bots.some((b) => b.id === pair.botId && b.bound && b.selected);
    setMessage(paired ? t("私聊已绑定", "Direct messages paired")
      : t("口令已失效，请重新生成。", "This code expired. Generate a new one."));
    if (paired) void onChange();
  }, [pair, status, onChange]);

  if (!status) return <p className={styles.hint}>{t("正在读取机器人…", "Loading bots…")}</p>;
  const bot = id !== undefined ? status.bots.find((b) => b.id === id)
    : status.bots.find((b) => b.selected) ?? status.bots[0];
  const bound = bot?.bound && bot.selected && status.delivery === "app";
  const enterCredentials = !bot || editing;

  function reset() {
    setPair(undefined);
    setMessage("");
    setSecret("");
    setAppId("");
    operation.clear();
  }
  const connect = () => operation.run(async () => {
    if (!status) return;
    setMessage("");
    const result = await serviceAction("pairFeishuNotification", {
      platform, botId: bot?.id,
      ...(enterCredentials ? { appId: appId.trim(), appSecret: secret.trim() } : { reuseBinding: !!bot.bound && !bound }),
    });
    reset();
    setEditing(false);
    setId(result.botId);
    if (result.command) setPair({ ...result, previous: status });
    else setMessage(t("已启用可回复通知", "Replyable notifications enabled"));
    await onChange();
  });
  const test = () => operation.run(async () => {
    setMessage("");
    await serviceAction("testResumeBinding", { botId: bot?.id });
    return t("测试通知已发送", "Test notification sent");
  });

  return (
    <div className={styles.stack} data-dirty={!!(appId || secret)}>
      <p className={styles.hint}>
        {bound
          ? t("已绑定私聊。引用回复任务完成消息即可继续原会话。",
            "Private chat paired. Reply directly to a completion message to resume that session.")
          : t("绑定后，通知会改发到机器人私聊。引用回复任务完成消息即可继续原会话。",
            "Pair a private chat to receive notifications there. Reply directly to a completion message to resume that session.")}
      </p>
      {status.bots.length > 0 && !editing && !pair && (
        <label className={styles.field}>
          {t("应用机器人", "App bot")}
          <select value={bot?.id ?? ""} disabled={operation.running} onChange={(e) => {
            setId(e.target.value);
            reset();
          }}>
            {status.bots.map((b) => <option key={b.id} value={b.id}>
              {b.name} · {stateLabel[b.state]}{b.notificationOnly ? t(" · 仅通知", " · Alerts only") : ""}
            </option>)}
            <option value="">{t("＋ 新建通知机器人", "+ New notification bot")}</option>
          </select>
        </label>
      )}
      {enterCredentials && !pair && (
        <>
          <p className={styles.hint}>
            {t("使用自建应用，开启机器人能力并通过长连接订阅接收消息事件。",
              "Use a custom app with a bot and subscribe to incoming messages over a persistent connection.")}
          </p>
          <div className={styles.grid}>
            <label className={styles.field}>App ID
              <input type="text" value={appId} placeholder="cli_…" spellCheck={false} onChange={(e) => setAppId(e.target.value)} />
            </label>
            <label className={styles.field}>App Secret
              <input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} />
            </label>
          </div>
        </>
      )}
      {pair ? (
        <div className={styles.actions}>
          <label className={styles.field}>
            {t("请在 10 分钟内将口令私聊发给机器人", "Send this code to the bot privately within 10 minutes")}
            <input type="text" ref={commandRef} readOnly value={pair.command} onFocus={(e) => e.target.select()} />
          </label>
          <button type="button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(pair.command);
              setMessage(t("口令已复制", "Code copied"));
            } catch {
              commandRef.current?.select();
              setMessage(t("请手动复制口令", "Copy the selected code manually"));
            }
          }}>{t("复制口令", "Copy code")}</button>
        </div>
      ) : (
        <div className={styles.actions}>
          {bound && (
            <button type="button" disabled={operation.running} className="btnPrimary" onClick={test}>
              {t("发送测试通知", "Send test notification")}
            </button>
          )}
          <button type="button" className={bound ? undefined : "btnPrimary"}
            disabled={operation.running || (enterCredentials && !(appId.trim() && secret.trim()))} onClick={connect}>
            {bound ? t("重新绑定", "Pair again") : bot?.bound ? t("使用已绑定私聊", "Use paired chat") : t("绑定私聊", "Pair direct messages")}
          </button>
          {bot?.notificationOnly && !bot.selected && (
            <button type="button" disabled={operation.running} onClick={() => { reset(); setEditing(!editing); }}>
              {editing ? t("取消", "Cancel") : t("修改凭据", "Edit credentials")}
            </button>
          )}
          {bot && !bot.notificationOnly && (
            <button type="button" disabled={operation.running} onClick={() => editBot(bot.id)}>
              {t("管理机器人", "Manage bot")}
            </button>
          )}
        </div>
      )}
      {message && <p role="status" className={styles.hint}>{message}</p>}
      <Feedback operation={operation} />
    </div>
  );
}
