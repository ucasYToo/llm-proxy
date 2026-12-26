import { findSessions } from "./search";

const sessions = [
  { sessionId: "a-12", title: "整理手册", cwd: "/dev/Atlas", remark: "编辑部", lastEventAt: "2026-01-01", lastAssistantMessage: "hidden" },
  { sessionId: "abc-a-12", title: null, cwd: null, lastEventAt: "2026-01-02" },
];

test("matches summary fields across words without searching the reply", () => {
  expect(findSessions(sessions, "  ATLAS   手册 编辑 ")).toEqual([sessions[0]]);
  expect(findSessions(sessions, "hidden")).toEqual([]);
  expect(findSessions(sessions, "Atlas abc")).toEqual([]);
});

test("prioritizes an exact id, otherwise shows newest first without reordering the dashboard", () => {
  expect(findSessions(sessions, " A-12 ")).toEqual(sessions);
  expect(findSessions(sessions, "12")).toEqual([sessions[1], sessions[0]]);
  expect(findSessions(sessions, " ")).toEqual([sessions[1], sessions[0]]);
  expect(sessions[0].sessionId).toBe("a-12");
});
