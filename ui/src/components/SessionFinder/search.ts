import type { SessionSummary } from "../../lib/api";

export type SearchableSession = Pick<SessionSummary, "sessionId" | "title" | "cwd" | "lastEventAt"> & {
  remark?: string | null;
};

export function findSessions(sessions: SearchableSession[], query: string) {
  const value = query.trim().toLowerCase();
  const words = value.split(/\s+/);
  const exact = (s: SearchableSession) => Number(s.sessionId.toLowerCase() === value);
  return sessions
    .filter(({ sessionId, title, cwd, remark }) => {
      if (!value) return true;
      const fields = [sessionId, title, cwd, remark].join("\n").toLowerCase();
      return words.every(word => fields.includes(word));
    })
    .sort((a, b) => exact(b) - exact(a) || b.lastEventAt.localeCompare(a.lastEventAt));
}
