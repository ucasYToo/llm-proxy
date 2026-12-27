import { useEffect, useRef, useState } from "react";
import { t } from "../../../i18n";
import type { Config } from "../../../lib/api";
import {
  anyEvents, channelNames, domain, stateLabel, useChannelStatus,
  type Channel, type ConnectionState, type Scope,
} from "../useNotifications";
import { ChannelIcon, Icon } from "./ChannelIcon";
import { Status } from "./parts";
import { NotificationPanel } from "./NotificationPanel";
import { WeChatPanel } from "./WeChatPanel";
import { BridgeSettings, RemoteBots } from "../RemoteBridgePanel";
import styles from "./index.module.css";

interface Props {
  config: Config;
  scope?: Scope;
  onRefresh: () => void;
  onRemoteRefresh?: () => void;
}

const title = t("消息渠道", "Messaging Channels");
const providers: Record<Scope, Channel[]> = {
  claude: ["feishu", "lark", "wechat", "dingtalk", "macos", "bridge"],
  codex: ["feishu", "lark", "dingtalk"],
};

export function NotificationControls(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={styles.trigger} aria-haspopup="dialog"
        aria-expanded={open} onClick={() => setOpen(true)}>
        <Icon name="messages" />{title}
      </button>
      {open && <ChannelDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function ChannelDialog({ config, scope = "claude", onRefresh, onRemoteRefresh, onClose }: Props & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [channel, setChannel] = useState<Channel>("feishu");
  const [showBots, setShowBots] = useState(false);
  const [botId, setBotId] = useState<string>();
  const { data, failed, refresh } = useChannelStatus(scope);
  const codex = scope === "codex";
  const notifications = (codex ? config.codexNotifications : config.notifications) ?? {};
  const bridge = config.remoteBridge;
  const platform = channel === "feishu" || channel === "lark" ? channel : null;

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const canLeave = () => !dialog.current?.querySelector('[data-dirty="true"]') ||
    window.confirm(t("放弃尚未保存的更改？", "Discard unsaved changes?"));
  const close = () => {
    if (!canLeave()) return;
    // Close before unmount so native dialog focus restoration still has a target.
    dialog.current?.close();
    onClose();
  };
  const select = (next: Channel, bots = false, id?: string) => {
    if (channel === next && showBots === bots) return;
    if (!canLeave()) return;
    setChannel(next);
    setShowBots(bots);
    setBotId(id);
  };

  const onChange = async () => {
    refresh();
    await onRefresh();
  };
  const onBridgeChange = async () => {
    await onChange();
    await onRemoteRefresh?.();
  };

  function channelState(key: Channel): ConnectionState {
    if (key === "bridge") return bridge?.enabled ? "enabled" : "disabled";
    if (key === "macos") {
      if (!notifications.macos?.enabled) return "disabled";
      return anyEvents(notifications.macos.events) ? "enabled" : "incomplete";
    }
    if (key === "dingtalk") {
      const ding = notifications.dingtalk;
      if (!(ding?.accessToken && ding.secret)) return "unconfigured";
      if (!ding.enabled) return "disabled";
      return anyEvents(ding.events) ? "enabled" : "incomplete";
    }
    if (failed[key]) return "error";
    if (key === "wechat") {
      if (!data.wechat) return "loading";
      const accounts = data.wechat.accounts;
      return summary(accounts.map((a) => a.enabled ? a.status : "disabled")) ?? "unconfigured";
    }
    const settings = notifications[key];
    const connections = data[key]?.connections ?? [];
    const state = summary(connections.map((c) => c.state));
    if (state && state !== "disabled" && state !== "unconfigured") return state;
    if (settings?.enabled && anyEvents(settings.events)) {
      if (settings.delivery !== "app" && settings.webhookUrl) return "enabled";
    }
    if (!data[key] && !codex) return "loading";
    if (settings?.enabled) return "incomplete";
    return state ?? (settings?.webhookUrl ? "disabled" : "unconfigured");
  }

  function capability(key: Channel) {
    if (key === "bridge") return t("通用执行设置", "Shared settings");
    if (key === "macos") return t("系统通知", "Desktop notifications");
    if (codex || key === "dingtalk") return t("Webhook 通知", "Webhook notifications");
    return t("通知 · 远程对话", "Notifications · Remote chat");
  }
  const statusError = platform ? failed[platform] : channel === "wechat" ? failed.wechat : undefined;

  return (
    <dialog className={styles.dialog} ref={dialog} aria-label={title}
      onCancel={(e) => { e.preventDefault(); close(); }}>
      <header className={styles.header}>
        <Icon name="messages" size={20} />
        <h2>{title}</h2>
        <span>{codex ? "Codex" : "Claude Code"}</span>
        <button type="button" className={styles.close} aria-label={t("关闭", "Close")} onClick={close}>
          <Icon name="close" size={19} />
        </button>
      </header>

      <div className={styles.layout}>
        <nav className={styles.nav} aria-label={title}>
          {providers[scope].map((key) => (
            <button key={key} type="button" aria-current={key === channel ? "page" : undefined}
              data-channel={key} onClick={() => { if (key !== channel) select(key); }}>
              <ChannelIcon name={key} />
              <strong>{channelNames[key]}</strong>
              <Status state={channelState(key)} />
              <span className={styles.capability}>{capability(key)}</span>
            </button>
          ))}
        </nav>
        <select className={styles.mobileSelect} aria-label={t("选择渠道", "Choose channel")}
          value={channel} onChange={(e) => select(e.target.value as Channel)}>
          {providers[scope].map((key) => (
            <option key={key} value={key}>{channelNames[key]} · {stateLabel[channelState(key)]}</option>
          ))}
        </select>
        <section className={styles.detail} key={channel + showBots} aria-label={channelNames[channel]}>
          <div className={styles.detailHeader}>
            <h3>{channelNames[channel]}</h3>
            {platform && <a href={`https://${domain(platform)}/app`} target="_blank" rel="noreferrer">
              {domain(platform)} ↗
            </a>}
          </div>
          {!codex && platform && (
            <div className={styles.tabs} role="group" aria-label={channelNames[channel]}>
              <button type="button" aria-pressed={!showBots} onClick={() => select(channel)}>
                {t("通知", "Notifications")}
              </button>
              <button type="button" aria-pressed={showBots} onClick={() => select(channel, true)}>
                {t("远程机器人", "Remote bots")}
              </button>
            </div>
          )}
          {statusError && <p role="alert" className={styles.error}>{statusError}</p>}
          {channel === "bridge" ? (
            <BridgeSettings config={bridge} onChange={onBridgeChange} />
          ) : channel === "wechat" ? (
            (!statusError || data.wechat) && <WeChatPanel accounts={data.wechat?.accounts}
              bridgeEnabled={!!bridge?.enabled && (bridge.deliveryMode ?? "cli") === "cli"}
              onChange={onBridgeChange} openBridge={() => select("bridge")} />
          ) : showBots && platform ? (
            <RemoteBots config={bridge} platform={platform} status={data[platform]} initialBotId={botId}
              onChange={onBridgeChange} openBridge={() => select("bridge")} />
          ) : (
            <NotificationPanel channel={channel} scope={scope} settings={notifications} canLeave={canLeave}
              status={platform ? data[platform] : undefined}
              onChange={onChange} editBot={(id) => select(channel, true, id)} />
          )}
        </section>
      </div>
    </dialog>
  );
}

function summary(states: ConnectionState[]): ConnectionState | undefined {
  const priority: ConnectionState[] = [
    "error", "expired", "offline", "reconnecting", "connecting", "online", "ready", "disabled", "unconfigured",
  ];
  return priority.find((state) => states.includes(state));
}
