import { NotificationControls } from "./NotificationControls";
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Config, HookStatus, RemoteBridgeConfig, RemoteThread, TimelineEntry } from '../../lib/api';
import {
  sendRemoteMessageApi,
  testFeishuApp,
  updateRemoteBridge,
  updateProjectRemarkApi,
  fetchHookStatus,
  installHooksApi,
} from '../../lib/api';
import { LogDetailPanel } from '../LogDetailPanel';
import { HookDetailPanel } from '../HookDetailPanel';
import SessionAnalyticsPanel from '../SessionAnalyticsPanel';
import SessionFinder from '../SessionFinder';
import type { SessionGroup } from './types';
import { cwdFromEntry, UNKNOWN_GROUP_KEY } from './utils';
import { useDashboardData } from './useDashboardData';
import { useNotifications } from './useNotifications';
import SessionList from './SessionList';
import EventStream from './EventStream';
import DingTalkPanel from './DingTalkPanel';
import FeishuPanel from './FeishuPanel';
import MacosNotifyPanel from './MacosNotifyPanel';
import RemoteBridgePanel from './RemoteBridgePanel';
import ProjectCard from './ProjectCard';
import styles from './index.module.css';
import { ProjectOverviewList, PROJECT_CARD_LIMIT, type ProjectOverviewRow } from '../ProjectOverviewList';
import { isShowFeishu } from '../../constant';

interface Props {
  config: Config;
  onRefresh: () => void;
}

const DashboardTab = ({ config, onRefresh }: Props) => {
  const data = useDashboardData();
  const activeRow = useRef<HTMLButtonElement>(null);
  const selectSession = (id: string | null, fromFinder = false) => {
    data.selectSession(id, fromFinder);
    if (id) requestAnimationFrame(() => activeRow.current?.scrollIntoView({ block: 'nearest' }));
  };
  const [remoteDrafts, setRemoteDrafts] = useState(new Map<string, { text: string; sending: boolean }>());
  const draft = data.selectedSession ? remoteDrafts.get(data.selectedSession) : undefined;
  const updateDraft = (id: string, text: string, sending = false) => {
    setRemoteDrafts((current) => {
      const next = new Map(current);
      if (text) next.set(id, { text, sending });
      else next.delete(id);
      return next;
    });
  };
  const [remoteConfigOpen, setRemoteConfigOpen] = useState(false);
  const [remoteSaving, setRemoteSaving] = useState(false);
  const [remoteTesting, setRemoteTesting] = useState(false);
  const [hookStatus, setHookStatus] = useState<HookStatus | null>(null);
  const [hookInstalling, setHookInstalling] = useState(false);
  const notify = useNotifications({
    notifications: config.notifications ?? {},
    onRefresh,
  });

  const eventsByProject = useMemo(() => {
    const sessionKeyMap = new Map<string, string>();
    for (const s of data.sessions) {
      if (s.sessionId) {
        sessionKeyMap.set(s.sessionId, s.cwd ?? UNKNOWN_GROUP_KEY);
      }
    }
    const map = new Map<string, TimelineEntry[]>();
    for (const entry of data.globalTimeline) {
      let key: string;
      if (entry.kind === 'hook') {
        const bySession = entry.hook.sessionId
          ? sessionKeyMap.get(entry.hook.sessionId)
          : undefined;
        key = bySession ?? cwdFromEntry(entry.hook) ?? UNKNOWN_GROUP_KEY;
      } else {
        const bySession = entry.log.sessionId
          ? sessionKeyMap.get(entry.log.sessionId)
          : undefined;
        key = bySession ?? entry.log.cwd ?? UNKNOWN_GROUP_KEY;
      }
      const list = map.get(key);
      if (list) list.push(entry);
      else map.set(key, [entry]);
    }
    return map;
  }, [data.globalTimeline, data.sessions]);

  const orphanEvents = useMemo<TimelineEntry[]>(() => {
    const sessionKeys = new Set(data.sessionGroups.map((g: SessionGroup) => g.key));
    const result: TimelineEntry[] = [];
    for (const [key, entries] of eventsByProject) {
      if (!sessionKeys.has(key)) result.push(...entries);
    }
    return result.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  }, [eventsByProject, data.sessionGroups]);

  const overflowRows: ProjectOverviewRow[] = data.sessionGroups
    .slice(PROJECT_CARD_LIMIT)
    .map((group) => {
      const latest = group.sessions[0];
      const events = eventsByProject.get(group.key) ?? [];
      return {
        key: group.key,
        name: group.folder,
        cwd: group.cwd,
        title: latest?.title,
        event:
          events[0]?.kind === "log"
            ? events[0].log.path
            : (events[0]?.hook.eventName ?? latest?.lastEventName),
        lastEventAt: group.lastEventAt,
        sessions: group.sessions.length,
        events: events.length,
        open: () => selectSession(latest.sessionId),
        startRemote:
          config.remoteBridge?.enabled &&
          config.remoteBridge.web?.enabled &&
          group.cwd
            ? () => void handleNewRemoteThread(group.cwd)
            : undefined,
      };
    });
  if (orphanEvents.length && data.sessionGroups.length >= PROJECT_CARD_LIMIT) {
    const first = orphanEvents[0];
    overflowRows.push({
      key: "__orphan__",
      name: "其他事件",
      cwd: null,
      sessions: 0,
      events: orphanEvents.length,
      lastEventAt: first.at,
      event: first.kind === "hook" ? first.hook.eventName : first.log.path,
      open: () =>
        data.setSelectedDetail(
          first.kind === "hook"
            ? { kind: "hook", entry: first.hook }
            : { kind: "log", entry: first.log },
        ),
    });
  }

  const selectedSessionSummary = useMemo(
    () => data.sessions.find((s) => s.sessionId === data.selectedSession) ?? null,
    [data.sessions, data.selectedSession],
  );

  const selectedRemoteThread = useMemo<RemoteThread | null>(() => {
    if (!selectedSessionSummary) return null;
    const statusPriority: Record<string, number> = {
      running: 0,
      waiting_permission: 1,
      queued: 2,
      pending: 3,
      done: 4,
      failed: 5,
    };
    const byFreshness = (a: RemoteThread, b: RemoteThread) =>
      (statusPriority[a.status] ?? 9) - (statusPriority[b.status] ?? 9) ||
      (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);
    const sameSession = data.remoteThreads
      .filter((t) => t.source === 'web' && t.claudeSessionId === selectedSessionSummary.sessionId)
      .sort(byFreshness)[0];
    return sameSession ?? null;
  }, [data.remoteThreads, selectedSessionSummary]);

  const remoteEnabled = !!config.remoteBridge?.enabled && !!config.remoteBridge?.web?.enabled;
  const remoteDeliveryMode = config.remoteBridge?.deliveryMode ?? 'cli';
  const remoteUsesChannel = remoteDeliveryMode !== 'cli';
  const hasRemoteInstance = data.remoteInstances.length > 0;
  const hasRemoteRuntime = remoteEnabled && (!remoteUsesChannel || hasRemoteInstance);

  useEffect(() => {
    fetchHookStatus()
      .then(setHookStatus)
      .catch(() => setHookStatus(null));
  }, []);

  const handleInstallHooks = async () => {
    setHookInstalling(true);
    try {
      await installHooksApi();
      setHookStatus(await fetchHookStatus());
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    } finally {
      setHookInstalling(false);
    }
  };

  const handleSaveRemoteBridge = async (next: RemoteBridgeConfig) => {
    setRemoteSaving(true);
    try {
      await updateRemoteBridge(next);
      await onRefresh();
      await data.refreshRemote();
      alert('远程对话配置已保存');
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    } finally {
      setRemoteSaving(false);
    }
  };

  const handleTestFeishuApp = async (botId?: string, chatId?: string) => {
    setRemoteTesting(true);
    try {
      await testFeishuApp(botId, chatId);
      alert(chatId ? '已发送飞书测试消息' : '飞书应用凭证可用');
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    } finally {
      setRemoteTesting(false);
    }
  };

  const handleNewRemoteThread = async (cwd: string | null) => {
    if (!cwd) return;
    const text = window.prompt('新建远程对话 Prompt');
    if (!text?.trim()) return;
    try {
      await sendRemoteMessageApi({
        mode: 'new',
        cwd,
        text,
      });
      await data.refreshRemote();
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    }
  };

  const handleContinueRemote = async () => {
    if (!draft?.text.trim() || draft.sending || !selectedSessionSummary) return;
    const { sessionId, cwd } = selectedSessionSummary;
    updateDraft(sessionId, draft.text, true);
    try {
      await sendRemoteMessageApi({
        mode: selectedRemoteThread ? 'continue' : 'new',
        threadId: selectedRemoteThread?.id,
        cwd,
        claudeSessionId: sessionId,
        text: draft.text.trim(),
      });
    } catch (e) {
      updateDraft(sessionId, draft.text);
      alert(e instanceof Error ? e.message : String(e));
      return;
    }
    await data.refreshRemote();
    updateDraft(sessionId, '');
  };

  return (
    <div className={styles.dashboard}>
      <div className={styles.toolbar}>
        <div className={styles.statusGroup}>
          <span
            className={`${styles.statusDot}${data.sseStatus === 'open' ? ` ${styles.statusDotOpen}` : data.sseStatus === 'closed' ? ` ${styles.statusDotClosed}` : ''}`}
          />
          <span className={styles.statusLabel}>
            {data.sseStatus === 'open'
              ? '实时连接'
              : data.sseStatus === 'closed'
                ? '已断开'
                : '连接中…'}
          </span>
        </div>

        {hookStatus !== null && (
          <div className={styles.toggleGroup}>
            <span className={styles.toggleGroupLabel}>Hooks：</span>
            <span
              className={`${styles.statusDot}${hookStatus.installed ? ` ${styles.statusDotOpen}` : ` ${styles.statusDotClosed}`}`}
            />
            <span className={styles.statusLabel}>
              {hookStatus.installed ? '已连接' : '未安装'}
            </span>
            {!hookStatus.installed && (
              <button
                type="button"
                className="btnGhost btnSm"
                disabled={hookInstalling}
                onClick={() => void handleInstallHooks()}
              >
                {hookInstalling ? '安装中…' : '安装 Hooks'}
              </button>
            )}
          </div>
        )}

        <NotificationControls notify={notify} showFeishu={isShowFeishu} />

        {data.caffeinate.supported && (
          <div className={styles.toggleGroup}>
            <label
              className={styles.toggleChip}
              title="启动 caffeinate -s -i：锁屏 / 合盖时也保持系统不睡眠"
            >
              <input
                type="checkbox"
                checked={data.caffeinate.active}
                onChange={(e) => void data.handleToggleCaffeinate(e.target.checked)}
              />
              防止睡眠
            </label>
          </div>
        )}

        <div className={styles.toolbarSpacer} />

        <div className={styles.toggleGroup}>
          <span className={styles.toggleGroupLabel}>远程：</span>
          <span
            className={`${styles.statusDot}${hasRemoteRuntime ? ` ${styles.statusDotOpen}` : remoteEnabled ? '' : ` ${styles.statusDotClosed}`}`}
          />
          <span className={styles.statusLabel}>
            {!remoteEnabled
              ? '未启用'
              : remoteDeliveryMode === 'cli'
                ? 'CLI fallback'
                : hasRemoteInstance
                ? `${data.remoteInstances.length} channel`
                : '等待 channel'}
          </span>
          <button
            type="button"
            className="btnGhost btnSm"
            onClick={() => setRemoteConfigOpen((v) => !v)}
          >
            {remoteConfigOpen ? '收起配置' : '远程对话配置'}
          </button>
        </div>

        <SessionFinder
          runtime="claude"
          sessions={data.sessions}
          onSelect={(id) => selectSession(id, true)}
          disabled={!!data.selectedDetail}
        />
        {data.selectedSession && (
          <>
            {!data.analyticsSessionId && (
              <button className="btnGhost btnSm" onClick={() => data.setAnalyticsSessionId(data.selectedSession)}>
                📊 会话分析
              </button>
            )}
            {data.analyticsSessionId && (
              <button className="btnGhost btnSm" onClick={() => data.setAnalyticsSessionId(null)}>
                ← 返回事件流
              </button>
            )}
            <button
              className="btnGhost btnSm"
              onClick={() => selectSession(null)}
            >
              ← 返回项目列表
            </button>
          </>
        )}

        <button className="btnGhost btnSm" onClick={data.handleClear}>
          清空记录
        </button>
      </div>

      {notify.macosOpen && (
        <MacosNotifyPanel
          events={notify.macos.events}
          onChange={(next) => void notify.handleChangeMacosEvents(next)}
        />
      )}

      {notify.dingtalkOpen && (
        <DingTalkPanel
          config={notify.dingtalk}
          saving={notify.dingSaving}
          testing={notify.dingTesting}
          onSave={notify.handleSaveDingTalk}
          onTest={notify.handleTestDingTalk}
          onChangeEvents={(next) => void notify.handleChangeDingtalkEvents(next)}
        />
      )}

      {isShowFeishu && notify.feishuOpen && (
        <FeishuPanel
          onReplyChange={onRefresh} config={notify.feishu}
          saving={notify.feishuSaving}
          testing={notify.feishuTesting}
          onSave={notify.handleSaveFeishu}
          onTest={notify.handleTestFeishu}
          onChangeEvents={(next) => void notify.handleChangeFeishuEvents(next)}
        />
      )}

      {remoteConfigOpen && (
        <RemoteBridgePanel
          config={config.remoteBridge}
          saving={remoteSaving}
          testing={remoteTesting}
          onSave={(next) => void handleSaveRemoteBridge(next)}
          onTest={(botId, chatId) => void handleTestFeishuApp(botId, chatId)}
        />
      )}

      {remoteEnabled && remoteUsesChannel && !hasRemoteInstance && (
        <div className={styles.remoteWarning}>
          等待 Claude Code channel 连接。可在「远程对话配置」中切换到 CLI 执行。
        </div>
      )}

      {hookStatus !== null && !hookStatus.installed && (
        <div className={styles.setupPanel}>
          <div>
            <strong>连接 Hooks</strong>
            <p>安装后 Claude Code 会自动向本代理发送事件，方便你查看实时日志和转录。</p>
          </div>
          <button
            type="button"
            className={styles.primaryButton}
            disabled={hookInstalling}
            onClick={() => void handleInstallHooks()}
          >
            {hookInstalling ? '安装中…' : '安装 Hooks'}
          </button>
        </div>
      )}

      {!data.selectedSession ? (
        <div className={styles.projectGrid}>
          {data.sessionGroups.length === 0 && orphanEvents.length === 0 ? (
            <div className={styles.emptyHint}>
              {hookStatus?.installed
                ? '暂无活跃项目。等待 Claude Code 生成新会话时，这里会出现项目卡片。'
                : '安装 Hooks 并启动 Claude Code 后，实时日志和项目卡片会自动出现。'}
            </div>
          ) : (
            <>
              {data.sessionGroups.slice(0, PROJECT_CARD_LIMIT).map((group) => (
                <ProjectCard
                  key={group.key}
                  folder={group.folder}
                  cwd={group.cwd}
                  sessions={group.sessions}
                  events={eventsByProject.get(group.key) ?? []}
                  selectedDetail={data.selectedDetail}
                  onSelectDetail={data.setSelectedDetail}
                  onEnterProject={() => {
                    const latest = group.sessions[0];
                    if (latest) selectSession(latest.sessionId);
                  }}
                  onNewRemoteThread={
                    remoteEnabled
                      ? () => void handleNewRemoteThread(group.cwd)
                      : undefined
                  }
                />
              ))}
              <ProjectOverviewList rows={overflowRows} />
              {orphanEvents.length > 0 && data.sessionGroups.length < PROJECT_CARD_LIMIT && (
                <ProjectCard
                  key="__orphan__"
                  folder="其他事件"
                  cwd={null}
                  sessions={[]}
                  events={orphanEvents}
                  selectedDetail={data.selectedDetail}
                  onSelectDetail={data.setSelectedDetail}
                  onEnterProject={() => {}}
                />
              )}
            </>
          )}
        </div>
      ) : (
        <div className={styles.layout}>
          <SessionList
            activeRow={activeRow}
            sessionGroups={data.sessionGroups}
            sessions={data.sessions}
            selectedSession={data.selectedSession}
            collapsedGroups={data.collapsedGroups}
            eventCount={data.events.length + data.globalLogs.length}
            remoteThreads={data.remoteThreads}
            onSelectSession={selectSession}
            onToggleGroup={data.toggleGroup}
            onSaveRemark={async (cwd, remark) => {
              await updateProjectRemarkApi(cwd, remark);
              await data.refreshSessions();
            }}
          />

          {data.analyticsSessionId ? (
            <SessionAnalyticsPanel
              sessionId={data.analyticsSessionId}
              onClose={() => data.setAnalyticsSessionId(null)}
            />
          ) : (
            <EventStream
              selectedSession={data.selectedSession}
              sessions={data.sessions}
              timeline={data.visibleTimeline}
              timelineStatus={data.timelineStatus}
              filterPreset={data.filter.filterPreset}
              enabledTypes={data.filter.enabledTypes}
              filterSearch={data.filter.filterSearch}
              agentRoleFilter={data.filter.agentRoleFilter}
              agentOptions={data.agentOptions}
              selectedAgentId={data.filter.selectedAgentId}
              selectedDetail={data.selectedDetail}
              targetCount={config.targets.length}
              onSelectDetail={data.setSelectedDetail}
              onSetPreset={data.filter.setPreset}
              onToggleType={data.filter.toggleType}
              onSearchChange={data.filter.setFilterSearch}
              onAgentRoleChange={data.filter.setAgentRoleFilter}
              onSelectAgent={data.filter.setSelectedAgentId}
            />
          )}

          {remoteEnabled && selectedSessionSummary && !data.analyticsSessionId && (
            <form
              className={styles.remoteComposer}
              onSubmit={(e) => {
                e.preventDefault();
                void handleContinueRemote();
              }}
            >
              <input
                key={selectedSessionSummary.sessionId}
                value={draft?.text ?? ''}
                readOnly={draft?.sending}
                onChange={(e) => updateDraft(selectedSessionSummary.sessionId, e.target.value)}
                placeholder={
                  selectedRemoteThread
                    ? `继续远程对话 #${selectedRemoteThread.shortId}`
                    : '在当前项目中新建远程对话'
                }
              />
              <button type="submit" className="btnPrimary btnSm" disabled={draft?.sending || !draft?.text.trim()}>
                {draft?.sending ? '发送中…' : '发送'}
              </button>
            </form>
          )}
        </div>
      )}

      <LogDetailPanel
        log={data.selectedDetail?.kind === 'log' ? data.selectedDetail.entry : null}
        onClose={() => data.setSelectedDetail(null)}
      />
      <HookDetailPanel
        entry={data.selectedDetail?.kind === 'hook' ? data.selectedDetail.entry : null}
        onClose={() => data.setSelectedDetail(null)}
      />
    </div>
  );
};

export default DashboardTab;
