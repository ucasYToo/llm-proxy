import { formatText, t as uiText } from "../../i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatTime } from "../../lib/format";
import { findSessions, type SearchableSession } from "./search";
import styles from "./index.module.css";

interface Props {
  runtime: "claude" | "codex";
  sessions: SearchableSession[];
  onSelect: (id: string) => void;
  disabled?: boolean;
}

export default function SessionFinder({ runtime, sessions, onSelect, disabled }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<HTMLLIElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<string>();
  const results = useMemo(() => open ? findSessions(sessions, query) : [], [open, sessions, query]);
  const index = Math.max(0, results.findIndex(item => item.sessionId === highlight));
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl+K";
  const name = runtime === "claude" ? "Claude Code" : "Codex";

  useEffect(() => {
    if (disabled) return;
    const handleKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "k" || e.altKey || e.shiftKey ||
          e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable ||
          e.target.closest("input,textarea,select,[role=textbox]"))) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [disabled]);

  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    input.current?.focus();
  }, [open]);

  useEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [index, query, open]);

  function close() {
    dialog.current?.close();
    setOpen(false);
    setQuery("");
    setHighlight(undefined);
  }

  function choose(id: string) {
    close();
    onSelect(id);
  }

  return (
    <>
      <button className={`btnGhost btnSm ${styles.trigger}`} disabled={disabled}
        title={formatText("查找 {0} 会话 ({1})", name, shortcut)} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <svg width="14" height="14" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="1.8" fill="none" aria-hidden="true">
          <circle cx="8.5" cy="8.5" r="6" /><path d="M13 13l5 5" />
        </svg>
        {uiText("查找会话")} <kbd>{shortcut}</kbd>
      </button>
      <dialog ref={dialog} className={styles.finder} aria-label={formatText("查找 {0} 会话", name)}
        onClick={e => { if (e.target === e.currentTarget) close(); }}
        onCancel={e => { e.preventDefault(); close(); }}>
        <div className={styles.header}>
          <input type="search" ref={input} value={query} autoComplete="off"
            placeholder={runtime === "claude" ? uiText("搜索标题、项目路径、备注或会话 ID") : uiText("搜索标题、项目路径或会话 ID")}
            role="combobox" aria-label={uiText("查找会话")} aria-expanded={open} aria-controls="finder-results"
            aria-activedescendant={results.length ? `finder-item-${index}` : undefined}
            onChange={e => { setQuery(e.target.value); setHighlight(undefined); }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                close();
              } else if (results.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                const next = (index + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
                setHighlight(results[next].sessionId);
              } else if (e.key === "Enter" && results.length) {
                e.preventDefault();
                choose(results[index].sessionId);
              }
            }} />
          <button className="btnGhost btnSm" aria-label={uiText("关闭查找")} onClick={close}>Esc</button>
        </div>
        <ul id="finder-results" role="listbox" aria-label={formatText("{0} 会话", name)} className={styles.results}>
          {results.map((s, i) => (
            <li key={s.sessionId} id={`finder-item-${i}`} role="option" aria-selected={i === index}
              ref={i === index ? active : undefined} onClick={() => choose(s.sessionId)}
              title={[s.title, s.remark, s.cwd, s.sessionId].filter(Boolean).join("\n")}>
              <strong>{s.title || s.sessionId}</strong><time>{formatTime(s.lastEventAt)}</time>
              <span>{s.remark && `${s.remark} · `}{s.cwd || uiText("未知路径")}</span><code>{s.sessionId}</code>
            </li>
          ))}
        </ul>
        {!results.length && <div className={styles.empty}>{sessions.length ? uiText("没有匹配的会话，试试路径或部分 ID") : uiText("当前看板还没有会话")}</div>}
        <div className={styles.footer}>
          <span role="status">{name} · {results.length} / {sessions.length} {uiText("个已加载会话")}</span>
          <span>{uiText("↑ ↓ 选择　↵ 打开")}</span>
        </div>
      </dialog>
    </>
  );
}
