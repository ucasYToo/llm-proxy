import { createHash } from "node:crypto";
import { tr } from "../lib/locale";

export function localNoticeBody(payload: Record<string, unknown>): string {
  if (payload.hook_event_name === "StopFailure") return tr("本轮执行失败", "This turn failed.");
  return typeof payload.last_assistant_message === "string"
    ? payload.last_assistant_message.trim().slice(0, 1800)
    : "";
}

// A single completion can surface in several chats. Keep the pre-Lark
// Feishu fallback stable across upgrades, locale changes and transports.
export function localNoticeTurn(payload: Record<string, unknown>, transcriptSize: number): string {
  if (typeof payload.turn_id === "string") return payload.turn_id;
  const body = payload.hook_event_name === "StopFailure" ? "本轮执行失败" : localNoticeBody(payload);
  return createHash("sha256")
    .update(JSON.stringify([transcriptSize, body]))
    .digest("hex");
}
