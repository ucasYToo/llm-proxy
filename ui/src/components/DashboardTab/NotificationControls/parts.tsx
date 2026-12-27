import type { ReactNode } from "react";
import { stateLabel, type ConnectionState, type useOperation } from "../useNotifications";
import styles from "./index.module.css";

export function Status({ state }: { state: ConnectionState }) {
  return <span className={styles.status} data-state={state}>{stateLabel[state]}</span>;
}

export function Feedback({ operation }: { operation: ReturnType<typeof useOperation> }) {
  if (!operation.message) return null;
  return (
    <p className={operation.failed ? styles.error : styles.success}
      role={operation.failed ? "alert" : "status"}>
      {operation.message}
    </p>
  );
}

export function Toggle({ checked, onChange, disabled, children }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <label className={styles.toggle}>
      {children}
      <input type="checkbox" role="switch" checked={checked} disabled={disabled}
        onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}
