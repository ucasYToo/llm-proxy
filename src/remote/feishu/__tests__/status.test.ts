import { buildFeishuStatusContextLines } from "../status";

describe("Feishu status context", () => {
  const initial = process.env.LLM_PROXY_LANG;
  beforeEach(() => { process.env.LLM_PROXY_LANG = "zh-CN"; });
  afterEach(() => {
    if (initial) process.env.LLM_PROXY_LANG = initial;
    else delete process.env.LLM_PROXY_LANG;
  });

  test("shows Lark's platform name in English", () => {
    process.env.LLM_PROXY_LANG = "en";
    const lines = buildFeishuStatusContextLines({
      platform: "lark", senderId: "ou_user", chatId: "oc_chat", sourceThreadId: "om_source",
    });
    expect(lines).toContain("Lark user ID: ou_user");
    expect(lines).toContain("Thread ID: none");
  });

  test("includes user, remote thread, chat and source thread ids", () => {
    expect(
      buildFeishuStatusContextLines({
        senderId: "ou_user",
        chatId: "oc_chat",
        sourceThreadId: "om_root",
        remoteThreadId: "remote-thread-id",
        remoteThreadShortId: "abc12345",
      }),
    ).toEqual([
      "当前上下文",
      "当前用户飞书 ID：ou_user",
      "当前对话 ID：remote-thread-id",
      "当前对话短 ID：#abc12345",
      "当前群/私聊 ID（Chat ID）：oc_chat",
      "当前消息链 ID：om_root",
    ]);
  });

  test("uses explicit placeholders when no remote thread is active", () => {
    const lines = buildFeishuStatusContextLines({
      senderId: null,
      chatId: "oc_chat",
      sourceThreadId: "oc_chat",
    });

    expect(lines).toContain("当前用户飞书 ID：未知");
    expect(lines).toContain("当前对话 ID：暂无");
    expect(lines).toContain("当前对话短 ID：暂无");
  });
});
