/** 文本截断 */
import { locale, formatText } from "../i18n";
export const truncateText = (text: string, maxLength: number): string => {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + "...";
};

/** 智能时间格式化：今天只显示时间，昨天显示"昨天 HH:mm:ss"，更早显示"M/D HH:mm:ss" */
export const formatTime = (timestamp: string | number): string => {
  const date = new Date(timestamp);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
  const dateDay = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const timeStr = date.toLocaleTimeString(locale, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  if (dateDay.getTime() === today.getTime()) {
    return timeStr;
  } else if (dateDay.getTime() === yesterday.getTime()) {
    return formatText("昨天 {0}", timeStr);
  } else {
    return `${date.getMonth() + 1}/${date.getDate()} ${timeStr}`;
  }
};

/** JSON 值格式化为可读字符串 */
export const formatValue = (val: unknown): string => {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  if (typeof val === "string") return `"${val}"`;
  if (typeof val === "object") {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
};

/** HTTP 状态码对应的 CSS 类名 */
export const statusClass = (status: number): string => {
  if (status === 0) return "statusErr";
  if (status >= 200 && status < 300) return "statusOk";
  return "statusErr";
};

/** 首包延迟格式化（TTFT） */
export const formatTTFT = (ms?: number): string => {
  if (ms == null || ms <= 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
};

/** 每秒生成 token 数（TPS）— 仅计算 decode 阶段 */
export const formatTPS = (
  outputTokens?: number,
  durationMs?: number | null,
  firstChunkMs?: number,
): string => {
  if (
    outputTokens == null ||
    outputTokens <= 0 ||
    durationMs == null ||
    firstChunkMs == null
  ) {
    return "-";
  }
  const decodeMs = durationMs - firstChunkMs;
  if (decodeMs <= 0) return "-";
  const tps = (outputTokens / decodeMs) * 1000;
  return tps >= 100 ? `${Math.round(tps)}` : tps.toFixed(1);
};
