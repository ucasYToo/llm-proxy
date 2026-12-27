import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { errorText, t } from "../../../i18n";
import { stateLabel, useOperation, type WeChatAccount } from "../useNotifications";
import { Feedback, Toggle } from "./parts";
import styles from "./index.module.css";

interface Props {
  accounts?: WeChatAccount[];
  bridgeEnabled: boolean;
  onChange: () => Promise<void>;
  openBridge: () => void;
}

interface Login {
  id: string;
  status: "qr" | "waiting" | "scanned" | "pin" | "expired" | "confirmed" | "cancelled";
  qr?: string;
  accountId?: string;
  ownerId?: string;
}

async function request<T = { ok: true }>(action: "login" | "save" | "test" | "disconnect", body: object): Promise<T> {
  const res = await fetch("/api/wechat/" + action, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), cache: "no-store",
  });
  const result = await res.json();
  if (!res.ok || result.error) throw new Error(result.error ?? t("微信操作失败", "WeChat request failed"));
  return result;
}

function cancelLogin(id: string) {
  void request("login", { action: "cancel", id }).catch(() => { /* This login may have expired. */ });
}

const accountKey = (account: Pick<WeChatAccount, "accountId" | "ownerId">) =>
  account.accountId + "|" + account.ownerId;
const masked = (id: string) => "…" + id.split("@")[0].slice(-5);

function settings(account: WeChatAccount) {
  return {
    name: account.name ?? "",
    defaultCwd: account.defaultCwd ?? "",
    enabled: account.enabled,
    notifications: account.notifications,
    remote: account.remote,
  };
}

export function WeChatPanel({ accounts, bridgeEnabled, onChange, openBridge }: Props) {
  const [selected, setSelected] = useState<string>();
  const account = accounts?.find((a) => accountKey(a) === selected) ?? accounts?.[0];
  const operation = useOperation();
  const [changes, setChanges] = useState<{ key: string; values: ReturnType<typeof settings> }>();
  const values = account && (changes?.key === accountKey(account) ? changes.values : settings(account));
  const dirty = !!(account && values && JSON.stringify(values) !== JSON.stringify(settings(account)));
  const [login, setLogin] = useState<Login>();
  const [pin, setPin] = useState("");
  const [checkingPin, setCheckingPin] = useState(false);
  const active = useRef(true);
  const loginId = useRef<string>();

  // A login is created only by the explicit Connect action, including in
  // React Strict Mode. On exit revoke the pending code and stop polling.
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (loginId.current) cancelLogin(loginId.current);
      loginId.current = undefined;
    };
  }, []);
  function cancel() {
    if (loginId.current) cancelLogin(loginId.current);
    loginId.current = undefined;
    setLogin(undefined);
    setPin("");
    setCheckingPin(false);
    operation.clear();
  }
  const start = () => operation.run(async () => {
    cancel();
    const result = await request<Login>("login", { action: "start" });
    if (!active.current) {
      cancelLogin(result.id);
      return;
    }
    if (result.status !== "qr" || !result.qr || result.qr.length > 2000) {
      cancelLogin(result.id);
      throw new Error(t("二维码不可用，请重新获取。", "Could not get a QR code. Try again."));
    }
    loginId.current = result.id;
    setLogin(result);
  });

  // A long poll can take 35 seconds. Chain the next one after it resolves.
  const onChanged = useRef(onChange);
  onChanged.current = onChange;
  const [loginError, setLoginError] = useState("");
  async function poll(id: string, code?: string) {
    if (code) setCheckingPin(true);
    setPin("");
    try {
      const result = await request<Login>("login", { action: "poll", id, pin: code });
      if (!active.current || loginId.current !== id || result.id !== id) return;
      if (result.status === "confirmed" && result.accountId && result.ownerId) {
        loginId.current = undefined;
        setLogin(undefined);
        setSelected(accountKey({ accountId: result.accountId, ownerId: result.ownerId }));
        setChanges(undefined);
        await onChanged.current();
      } else {
        setLogin((prev) => ({ ...result, qr: result.qr ?? prev?.qr }));
      }
    } catch (e) {
      if (active.current && loginId.current === id) {
        cancel();
        setLoginError(e instanceof Error ? errorText(e.message) : t("扫码失败，请重试。", "Could not sign in. Try again."));
      }
    } finally {
      if (code && active.current) setCheckingPin(false);
    }
  }

  useEffect(() => {
    if (!login || !["qr", "waiting", "scanned"].includes(login.status)) return;
    const timer = window.setTimeout(() => void poll(login.id), 1500);
    return () => clearTimeout(timer);
  }, [login]);

  function patch(update: Partial<ReturnType<typeof settings>>) {
    if (!account || !values) return;
    setChanges({ key: accountKey(account), values: { ...values, ...update } });
    operation.clear();
  }
  const submit = (action: "test" | "save" | "disconnect") => operation.run(async () => {
    if (!account || !values) return;
    const { accountId, ownerId } = account;
    if (action === "disconnect" && !window.confirm(t(
      "断开这个微信账号并移除本机授权？", "Disconnect this WeChat account and remove its local authorization?",
    ))) return;
    await request(action, {
      accountId, ownerId,
      ...(action === "save" ? { ...values, name: values.name.trim(), defaultCwd: values.defaultCwd.trim() } : {}),
    });
    if (action === "test") return t("测试消息已发送", "Test message sent");
    setChanges(undefined);
    if (action === "disconnect") setSelected(undefined);
    await onChange();
    return action === "save" ? t("微信设置已保存", "WeChat settings saved") : t("已断开连接", "Account disconnected");
  });
  const connect = () => {
    setLoginError("");
    void start();
  };
  if (login) {
    const expired = login.status === "expired" || login.status === "cancelled";
    return (
      <div className={styles.qr}>
        {expired ? <p role="status">{t("二维码已失效，请重新获取。", "QR code expired. Get a new code.")}</p>
          : login.status === "pin" ? (
            <label className={styles.field}>
              {t("输入微信显示的验证码", "Enter the verification code shown in WeChat")}
              <input type="password" inputMode="numeric" autoComplete="one-time-code" maxLength={16} disabled={checkingPin}
                value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} />
            </label>
          ) : (
            <>
              {login.qr && login.status !== "scanned" &&
                <QRCodeSVG value={login.qr} size={182} level="M" marginSize={4}
                  title={t("微信登录二维码", "WeChat sign-in code")} />}
              <p role="status">{login.status === "scanned"
                ? t("已扫码，请在微信中确认。", "Scanned. Confirm in WeChat.")
                : t("请用自己的微信扫码，在手机上确认授权。", "Scan with your own WeChat account and approve on your phone.")}</p>
            </>
          )}
        <div className={styles.actions}>
          {expired && <button type="button" className="btnPrimary" onClick={connect}>{t("重新获取", "New code")}</button>}
          {login.status === "pin" && <button type="button" className="btnPrimary" disabled={!pin || checkingPin}
            onClick={() => void poll(login.id, pin)}>{t("确认", "Confirm")}</button>}
          <button type="button" onClick={cancel}>{t("取消", "Cancel")}</button>
        </div>
      </div>
    );
  }

  if (!accounts) return <p className={styles.hint}>{t("正在读取微信账号…", "Loading WeChat accounts…")}</p>;
  return (
    <fieldset className={styles.stack} disabled={operation.running} data-dirty={dirty}>
      <p className={styles.hint}>
        {t("微信 iLink 仅接受扫码本人发来的私聊。连接后先给机器人发一条「你好」，再启用通知或远程对话。",
          "WeChat iLink accepts private messages only from the account that scanned the code. Send the bot a hello before enabling alerts or remote chat.")}
      </p>
      <div className={styles.row}>
        {account ? (
          <select className={styles.picker} aria-label={t("微信账号", "WeChat account")}
            value={accountKey(account)} onChange={(e) => {
              if (dirty && !window.confirm(t("放弃当前账号的更改？", "Discard changes to this account?"))) return;
              setSelected(e.target.value);
              setChanges(undefined);
              operation.clear();
              setLoginError("");
            }}>
            {accounts.map((a) => (
              <option key={accountKey(a)} value={accountKey(a)}>
                {a.name || t("微信账号", "WeChat account")} {masked(a.accountId)} · {stateLabel[a.enabled ? a.status : "disabled"]}
              </option>
            ))}
          </select>
        ) : <span>{t("尚未连接微信账号", "No WeChat accounts connected")}</span>}
        <button type="button" className={account ? undefined : "btnPrimary"} disabled={dirty} onClick={connect}>
          {operation.running && !account ? t("正在获取二维码…", "Getting code…") :
            account?.status === "expired" ? t("重新扫码", "Scan again") : t("扫码连接", "Connect by QR")}
        </button>
      </div>
      {loginError && <p role="alert" className={styles.error}>{loginError}</p>}
      {account && values && (
        <>
          <div className={styles.row}>
            <Toggle checked={values.enabled} onChange={(enabled) => patch({ enabled })}>
              {t("启用账号", "Enable account")}
            </Toggle>
            <span className={styles.hint}>{t("授权用户", "Authorized user")} {masked(account.ownerId)}</span>
          </div>
          <div className={styles.grid}>
            <label className={styles.field}>{t("账号名称", "Account name")}
              <input type="text" value={values.name} maxLength={80} placeholder={t("可选", "Optional")}
                onChange={(e) => patch({ name: e.target.value })} />
            </label>
            <label className={styles.field}>{t("项目路径", "Project path")}
              <input type="text" value={values.defaultCwd} placeholder="/Users/you/project" spellCheck={false}
                onChange={(e) => patch({ defaultCwd: e.target.value })} />
            </label>
          </div>
          <div className={styles.options}>
            <label>
              <input type="checkbox" checked={values.notifications} onChange={(e) => patch({ notifications: e.target.checked })} />
              {t("完成通知", "Completion alerts")}
            </label>
            <label>
              <input type="checkbox" checked={values.remote} disabled={!bridgeEnabled && !values.remote}
                onChange={(e) => patch({ remote: e.target.checked })} />
              {t("发起远程对话", "Start remote chats")}
            </label>
          </div>
          <p className={styles.hint}>
            {t("新对话需要项目路径。留空时接收所有已授权项目的通知。引用回复完成通知或发送 #resume-… 和指令即可继续原会话。",
              "New chats require a project path. Leave it blank for alerts from all allowed projects. Quote an alert or send #resume-… with your next instruction to resume.")}
          </p>
          <p className={styles.hint}>
            {t("通知可单独使用。续接和新对话需要开启 Remote Bridge 并选择 CLI。", "Alerts work independently. Replies and new chats require Remote Bridge in CLI mode.")}{" "}
            {!bridgeEnabled && <button type="button" className={styles.link} onClick={openBridge}>{t("前往设置", "Open settings")} →</button>}
          </p>
          {account.enabled && !account.canSend && <p className={styles.hint} role="status">
            {t("尚不能发送消息，请先在微信里私聊机器人。", "Send the bot a private message first to enable outbound messages.")}
          </p>}
          <div className={styles.actions}>
            <button type="button" className="btnPrimary" disabled={values.remote && values.enabled && !values.defaultCwd.trim()}
              onClick={() => submit("save")}>{t("保存并应用", "Save and apply")}</button>
            <button type="button" disabled={dirty || !account.canSend || !account.enabled} onClick={() => submit("test")}>
              {t("发送测试消息", "Send test message")}
            </button>
            <button type="button" className="btnDanger" onClick={() => submit("disconnect")}>
              {t("断开连接", "Disconnect")}
            </button>
          </div>
        </>
      )}
      <Feedback operation={operation} />
    </fieldset>
  );
}
