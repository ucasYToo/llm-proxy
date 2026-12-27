import type { RemoteBridgeFeishuBotConfig } from "../../interfaces/config";

export type FeishuPlatform = "feishu" | "lark";
export const platforms = ["feishu", "lark"] as const;

// Old Feishu rows use the config ID. ':' cannot appear in a config ID, so a
// Lark app can never inherit the old bot's chats, references or pending files.
export function sourceBotId(bot: RemoteBridgeFeishuBotConfig): string {
  return bot.platform === "lark" ? `lark:${bot.id}:${bot.appId}` : (bot.id ?? "");
}

export function isPlatformWebhookUrl(url: string, platform: FeishuPlatform): boolean {
  const origin = platform === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
  try {
    const parsed = new URL(url);
    return (
      parsed.origin === origin &&
      !parsed.username &&
      !parsed.password &&
      /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

// Records created before multi-bot support had no sourceBotId. Only the
// original default Feishu app can own them, and only if unambiguous.
export function legacyFeishuOwner(bots: readonly RemoteBridgeFeishuBotConfig[] = []) {
  const domestic = bots.filter(bot => bot.platform !== "lark" && !bot.notificationOnly);
  const only = domestic[0];
  return domestic.length === 1 && only.id === "default" && only.enabled !== false &&
    only.handler !== "superagent" ? only.id : undefined;
}
