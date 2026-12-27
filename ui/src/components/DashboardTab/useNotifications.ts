import { useEffect, useState } from "react";
import type { ChannelEvents, WechatAccountConfig } from "../../lib/api";
import { t, errorText } from "../../i18n";

export type Platform = "feishu" | "lark";
export type Scope = "claude" | "codex";
export type NotificationChannel = Platform | "macos" | "dingtalk";
export type Channel = NotificationChannel | "wechat" | "bridge";
export type ConnectionState =
  | "ready" | "connecting" | "reconnecting" | "error" | "disabled" | "unconfigured"
  | "online" | "offline" | "expired" | "enabled" | "loading" | "incomplete";
export interface Connection {
  id: string;
  name: string;
  state: ConnectionState;
}
export interface AppStatus {
  bots: (Connection & { bound: boolean; selected: boolean; notificationOnly: boolean })[];
  connections: Connection[];
  delivery: "app" | "webhook";
  pairingBot?: string;
}
export interface WeChatAccount extends WechatAccountConfig {
  status: ConnectionState;
  canSend: boolean;
}
interface ChannelStatus {
  feishu: AppStatus;
  lark: AppStatus;
  wechat: { accounts: WeChatAccount[] };
}

export const channelNames: Record<Channel, string> = {
  feishu: t("飞书", "Feishu"),
  lark: "Lark",
  wechat: t("微信", "WeChat"),
  dingtalk: t("钉钉", "DingTalk"),
  macos: "macOS",
  bridge: "Remote Bridge",
};

export const domain = (platform: Platform) =>
  platform === "lark" ? "open.larksuite.com" : "open.feishu.cn";

export const stateLabel: Record<ConnectionState, string> = {
  online: t("在线", "Online"),
  ready: t("在线", "Online"),
  enabled: t("已启用", "Enabled"),
  disabled: t("已停用", "Off"),
  loading: t("加载中", "Loading"),
  connecting: t("连接中", "Connecting"),
  reconnecting: t("重连中", "Reconnecting"),
  offline: t("离线", "Offline"),
  expired: t("已过期", "Expired"),
  error: t("错误", "Error"),
  incomplete: t("待完善", "Incomplete"),
  unconfigured: t("未配置", "Not set up"),
};

export const anyEvents = (events?: ChannelEvents) =>
  !!(events?.stop || events?.subagentStop || events?.notification);

// Refresh each channel independently. A failed login or status lookup should
// never block the other platforms, or show stale accounts as online.
const statusUrls = {
  feishu: "/api/query?type=feishu-notification&platform=feishu",
  lark: "/api/query?type=feishu-notification&platform=lark",
  wechat: "/api/wechat/status",
};

export function useChannelStatus(scope: Scope) {
  const [data, setData] = useState<Partial<ChannelStatus>>({});
  const [failed, setFailed] = useState<Partial<Record<keyof ChannelStatus, string>>>({});
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (scope === "codex") return;
    const controller = new AbortController();
    const { signal } = controller;
    const timers = new Set<number>();
    async function load(key: keyof ChannelStatus) {
      let reason = t("暂时无法读取连接状态，正在重试。", "Couldn’t read connection status. Retrying…");
      try {
        const response = await fetch(statusUrls[key], { cache: "no-store", signal });
        if (response.status === 403) reason = t("请通过本机控制台查看和配置此渠道。", "Open the dashboard on this computer to manage this channel.");
        if (!response.ok) throw new Error();
        const value = await response.json();
        if (!Array.isArray(key === "wechat" ? value?.accounts : value?.bots)) throw new Error();
        if (signal.aborted) return;
        setData((prev) => ({ ...prev, [key]: value }));
        setFailed((prev) => ({ ...prev, [key]: "" }));
      } catch {
        if (!signal.aborted) setFailed((prev) => ({ ...prev, [key]: reason }));
      }
      if (!signal.aborted) {
        const timer = window.setTimeout(() => {
          timers.delete(timer);
          void load(key);
        }, 3000);
        timers.add(timer);
      }
    }
    for (const key of Object.keys(statusUrls) as (keyof ChannelStatus)[]) void load(key);
    return () => {
      controller.abort();
      timers.forEach((timer) => clearTimeout(timer));
    };
  }, [scope, revision]);
  return { data, failed, refresh: () => setRevision((n) => n + 1) };
}

export function useOperation() {
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const run = async (action: () => Promise<string | void>) => {
    if (running) return;
    setRunning(true);
    setMessage("");
    setFailed(false);
    try {
      setMessage((await action()) || "");
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? errorText(error.message) : t("操作失败", "Action failed"));
    } finally {
      setRunning(false);
    }
  };
  return { running, message, failed, run, clear: () => setMessage("") };
}
