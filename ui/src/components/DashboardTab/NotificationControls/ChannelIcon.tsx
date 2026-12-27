import type { Channel } from "../useNotifications";
import styles from "./index.module.css";

const symbols = {
  messages: <path d="M5 5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm2 5h10M7 14h6" />,
  macos: <path d="M4 4h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm8 12v4m-4 0h8" />,
  bridge: <path d="M4 8h15l-4-4m5 12H5l4 4" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  wechat: <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M2 9a8 7 0 1 1 16 0A7.5 6.7 0 0 0 8 16L5 17l.6-2.5Q2 12.8 2 9ZM7 6.6a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm6 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z" />
    <path fillRule="evenodd" d="M9 15a6.5 5.5 0 1 1 11 4l.4 2.3-2.9-1A6.5 5.5 0 0 1 9 15Zm4-2a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Zm5 0a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Z" />
  </g>,
  dingtalk: <path fill="currentColor" stroke="none" d="m3 2 17 5-4 7h2l-8 9 2-7-5-1-1-3 6 1-6-3-1-3 8 2-8-3z" />,
  lark: <g stroke="none">
    <path fill="#25c6b8" d="M2 3q4 2 13 9L9 17Q4 13 2 3Z" />
    <path fill="#2767ef" d="M2 12q8 8 16-2 1-2 4-1l-3 3Q9 27 2 12Z" />
    <path fill="#009be5" d="m3 6 9 8-3 3Q5 13 3 6Z" />
  </g>,
};

export function Icon({ name, size = 16 }: {
  name: Channel | "messages" | "close"; size?: number;
}) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {symbols[name === "feishu" ? "lark" : name]}
    </svg>
  );
}

export function ChannelIcon({ name }: { name: Channel }) {
  return <span className={styles.icon} data-name={name}><Icon name={name} size={22} /></span>;
}
