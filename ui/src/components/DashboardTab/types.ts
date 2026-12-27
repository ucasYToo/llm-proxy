import { t as uiText } from "../../i18n";
import type { HookEntry, LogEntry, SessionSummary } from "../../lib/api";

export interface Props {
  config: import("../../lib/api").Config;
  onRefresh: () => void;
}

export type SseStatus = "connecting" | "open" | "closed";

export type SessionGroup = {
  key: string;
  cwd: string | null;
  /** 用户对该 cwd 的备注，优先于 cwd 显示 */
  remark: string | null;
  folder: string;
  sessions: SessionSummary[];
  lastEventAt: string;
};

export type SelectedDetail =
  | { kind: "hook"; entry: HookEntry }
  | { kind: "log"; entry: LogEntry };

/* ── Filter Types ── */

export type EventTypeFilter =
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "StopFailure"
  | "PermissionDenied"
  | "Stop"
  | "UserPromptSubmit"
  | "SubagentStart"
  | "SubagentStop"
  | "Notification"
  | "SessionEnd"
  | "apiLog";

export type FilterPreset = "compact" | "all" | "custom";

export const ALL_EVENT_TYPES: EventTypeFilter[] = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "StopFailure",
  "PermissionDenied",
  "Stop",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Notification",
  "SessionEnd",
  "apiLog",
];

export const COMPACT_EVENT_TYPES: Set<EventTypeFilter> = new Set([
  "PostToolUse",
  "PostToolUseFailure",
  "StopFailure",
  "Stop",
  "SubagentStop",
  "Notification",
  "apiLog",
]);

export const EVENT_TYPE_LABELS: Record<EventTypeFilter, string> = {
  PreToolUse: uiText("工具执行前"),
  PostToolUse: uiText("工具执行后"),
  PostToolUseFailure: uiText("工具执行失败"),
  StopFailure: uiText("API 错误"),
  PermissionDenied: uiText("权限拒绝"),
  Stop: uiText("任务完成"),
  UserPromptSubmit: uiText("用户输入"),
  SubagentStart: uiText("子代理启动"),
  SubagentStop: uiText("子代理完成"),
  Notification: uiText("通知"),
  SessionEnd: uiText("会话结束"),
  apiLog: uiText("API 日志"),
};
