import { tr } from "../../lib/locale";
import type { FeishuPlatform } from "./platform";

export interface FeishuStatusContextInput {
  platform?: FeishuPlatform;
  senderId: string | null;
  chatId: string;
  sourceThreadId: string;
  remoteThreadId?: string | null;
  remoteThreadShortId?: string | null;
}

export function buildFeishuStatusContextLines(input: FeishuStatusContextInput): string[] {
  const platform = input.platform === "lark" ? "Lark" : tr("飞书", "Feishu");
  const none = tr("暂无", "none");
  return [
    tr("当前上下文", "Current context"),
    tr(`当前用户${platform} ID：`, `${platform} user ID: `) + (input.senderId ?? tr("未知", "unknown")),
    tr("当前对话 ID：", "Thread ID: ") + (input.remoteThreadId ?? none),
    tr("当前对话短 ID：", "Short thread ID: ") +
      (input.remoteThreadShortId ? `#${input.remoteThreadShortId}` : none),
    tr("当前群/私聊 ID（Chat ID）：", "Chat ID: ") + input.chatId,
    tr("当前消息链 ID：", "Source thread ID: ") + input.sourceThreadId,
  ];
}
