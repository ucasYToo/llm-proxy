import { formatText, t as uiText } from "../../../i18n";
import type { HookEntry, LogEntry, SessionSummary, TimelineEntry } from "../../../lib/api";
import type { EventTypeFilter, FilterPreset, SelectedDetail } from "../types";
import type { AgentRoleFilter, AgentOption } from "../useEventFilter";
import { basename, cwdFromEntry, formatTime, shortSession } from "../utils";
import { formatTTFT, formatTPS } from "../../../lib/format";
import EventFilterBar from "../EventFilterBar";
import styles from "../index.module.css";

interface Props {
  selectedSession: string | null;
  sessions: SessionSummary[];
  timeline: TimelineEntry[];
  timelineStatus: "loading" | "ready" | "failed";
  filterPreset: FilterPreset;
  enabledTypes: Set<EventTypeFilter>;
  filterSearch: string;
  agentRoleFilter: AgentRoleFilter;
  agentOptions: AgentOption[];
  selectedAgentId: string | null;
  selectedDetail: SelectedDetail | null;
  /** 当前可用的 target 数量；为 1 时事件行不再渲染 target 标签 */
  targetCount: number;
  compactFilter?: boolean;
  onSelectDetail: (d: SelectedDetail | null) => void;
  onSetPreset: (p: "compact" | "all") => void;
  onToggleType: (t: EventTypeFilter) => void;
  onSearchChange: (s: string) => void;
  onAgentRoleChange: (r: AgentRoleFilter) => void;
  onSelectAgent: (agentId: string | null) => void;
}

const EventStream = ({
  selectedSession,
  sessions,
  timeline,
  timelineStatus,
  filterPreset,
  enabledTypes,
  filterSearch,
  agentRoleFilter,
  agentOptions,
  selectedAgentId,
  selectedDetail,
  targetCount,
  compactFilter = false,
  onSelectDetail,
  onSetPreset,
  onToggleType,
  onSearchChange,
  onAgentRoleChange,
  onSelectAgent,
}: Props) => {
  const headerTitle = selectedSession
    ? formatText("{0} 时间轴", basename(sessions.find((s) => s.sessionId === selectedSession)?.cwd) || shortSession(selectedSession))
    : uiText("全局事件流（实时）");

  const scoped = !!selectedSession;
  const hideTarget = targetCount <= 1;

  return (
    <section className={styles.eventStream}>
      <div className={styles.eventStreamHeader}>
        <span>{headerTitle}</span>
        <span className={styles.eventStreamCount}>{timeline.length} {uiText("条")}</span>
      </div>

      <EventFilterBar
        preset={filterPreset}
        enabledTypes={enabledTypes}
        search={filterSearch}
        compact={compactFilter}
        agentRoleFilter={agentRoleFilter}
        agentOptions={agentOptions}
        selectedAgentId={selectedAgentId}
        onSetPreset={onSetPreset}
        onToggleType={onToggleType}
        onSearchChange={onSearchChange}
        onAgentRoleChange={onAgentRoleChange}
        onSelectAgent={onSelectAgent}
      />

      {timeline.length === 0 ? (
        <div className={styles.emptyHint} role="status">
          {timelineStatus === "loading" ? uiText("正在加载会话…") :
            timelineStatus === "failed" ? uiText("会话加载失败，请重新打开会话。") : uiText("这里还没有匹配的事件")}
        </div>
      ) : (
        <ul className={styles.eventList}>
          {timeline.map((item) => {
            if (item.kind === "hook") {
              return (
                <HookRow
                  key={`h-${item.hook.id}`}
                  entry={item.hook}
                  isActive={selectedDetail?.kind === "hook" && selectedDetail.entry.id === item.hook.id}
                  scoped={scoped}
                  onClick={() => onSelectDetail({ kind: "hook", entry: item.hook })}
                />
              );
            }
            return (
              <LogRow
                key={`l-${item.log.id}`}
                entry={item.log}
                isActive={selectedDetail?.kind === "log" && selectedDetail.entry.id === item.log.id}
                scoped={scoped}
                hideTarget={hideTarget}
                onClick={() => onSelectDetail({ kind: "log", entry: item.log })}
              />
            );
          })}
        </ul>
      )}
    </section>
  );
};

const stringifyBrief = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value === null || typeof value === "undefined") return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const compactText = (value: unknown, max = 160): string => {
  const text = stringifyBrief(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const hookSummary = (entry: HookEntry): string => {
  const payload =
    entry.payload && typeof entry.payload === "object"
      ? (entry.payload as Record<string, unknown>)
      : {};

  if (entry.eventName === "UserPromptSubmit") return compactText(payload.prompt);
  if (entry.eventName === "Notification") return compactText(payload.message);
  if (entry.eventName === "Stop" || entry.eventName === "SubagentStop") {
    return compactText(payload.last_assistant_message);
  }
  if (entry.eventName === "StopFailure" || entry.eventName === "PostToolUseFailure") {
    return compactText(payload.error_details ?? payload.error);
  }
  if (entry.eventName === "PermissionDenied") return compactText(payload.reason);
  if (entry.toolName) return compactText(payload.tool_input ?? payload.tool_response);
  return "";
};

const logSummary = (entry: LogEntry): string => {
  const parts = [
    entry.status && entry.status !== "completed" ? entry.status : null,
    (entry.durationMs ?? 0) > 0 ? `${entry.durationMs}ms` : null,
    `TTFT ${formatTTFT(entry.firstChunkMs)}`,
    `TPS ${formatTPS(entry.tokenUsage?.outputTokens, entry.durationMs, entry.firstChunkMs)}`,
    entry.tokenUsage?.totalTokens ? `${entry.tokenUsage.totalTokens} tok` : null,
    entry.error ? compactText(entry.error, 80) : null,
  ].filter(Boolean);
  return parts.join(" · ");
};

export const HookRow = ({
  entry,
  isActive,
  scoped = false,
  onClick,
}: {
  entry: HookEntry;
  isActive: boolean;
  /** scoped=true：已选中某个 session，sid / folder 重复显示无意义，隐藏 */
  scoped?: boolean;
  onClick: () => void;
}) => {
  const folder = basename(cwdFromEntry(entry));
  const summary = hookSummary(entry);
  return (
    <li
      className={`${styles.eventItem}${isActive ? ` ${styles.eventItemActive}` : ""}`}
      onClick={onClick}
    >
      <span className={styles.eventTime}>{formatTime(entry.createdAt)}</span>
      <span className={styles.eventKind} title="hook">◎</span>
      <span className={styles.eventNameTool}>
        <span className={styles.eventName}>{entry.eventName}</span>
        {summary && <span className={styles.eventSummary}>{summary}</span>}
        {entry.toolName && <span className={styles.eventTool}>{entry.toolName}</span>}
      </span>
      {!scoped && folder && <span className={styles.eventCwd}>{folder}</span>}
      {!scoped && (
        <span className={styles.eventSession}>{shortSession(entry.sessionId)}</span>
      )}
    </li>
  );
};

export const LogRow = ({
  entry,
  isActive,
  scoped = false,
  hideTarget = false,
  onClick,
}: {
  entry: LogEntry;
  isActive: boolean;
  scoped?: boolean;
  hideTarget?: boolean;
  onClick: () => void;
}) => {
  const summary = logSummary(entry);
  const statusClass =
    entry.responseStatus >= 500
      ? styles.logStatusErr
      : entry.responseStatus >= 400
        ? styles.logStatusWarn
        : entry.responseStatus > 0
          ? styles.logStatusOk
          : styles.logStatusPending;
  return (
    <li
      className={`${styles.eventItem} ${styles.eventItemLog}${isActive ? ` ${styles.eventItemActive}` : ""}`}
      onClick={onClick}
    >
      <span className={styles.eventTime}>{formatTime(entry.timestamp)}</span>
      <span className={styles.eventKind} title="api log">→</span>
      <span className={styles.eventNameTool}>
        <span className={styles.eventName}>
          {entry.method} {entry.path}
        </span>
        {summary && <span className={styles.eventSummary}>{summary}</span>}
        {!hideTarget && (
          <span className={styles.eventTool}>{entry.targetName}</span>
        )}
      </span>
      <span className={`${styles.logStatus} ${statusClass}`}>
        {entry.responseStatus || (entry.status ?? "—")}
      </span>
      {entry.agentId && (
        <span className={styles.agentRoleBadge} data-role="subagent">
          {entry.agentType ?? uiText("子")}
        </span>
      )}
      <span className={styles.logMeta}>
        {(entry.durationMs ?? 0) > 0 && <span>{entry.durationMs}ms</span>}
        <span title={uiText("首包延迟")}>{formatTTFT(entry.firstChunkMs)}</span>
        <span title="tokens/sec (decode)">
          {formatTPS(entry.tokenUsage?.outputTokens, entry.durationMs, entry.firstChunkMs)}
        </span>
      </span>
      {!scoped && (
        <span className={styles.eventSession}>{shortSession(entry.sessionId)}</span>
      )}
    </li>
  );
};

export default EventStream;
