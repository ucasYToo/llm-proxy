import { createHmac } from "node:crypto";
import { sendFeishuText } from "../feishu";
import { dispatchCodexWebhookNotifications } from "../codex";
import { readConfig } from "../../config/store";
import type { Config } from "../../interfaces";

jest.mock("../../config/store", () => ({ readConfig: jest.fn() }));
const feishu = "https://open.feishu.cn/open-apis/bot/v2/hook/cn-fixture";
const lark = "https://open.larksuite.com/open-apis/bot/v2/hook/intl-fixture";
const transport = () =>
  jest
    .spyOn(global, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }));
afterEach(() => jest.restoreAllMocks());

test("Lark group webhooks sign the same payload over the platform-specific transport", async () => {
  const fetch = transport();
  await expect(sendFeishuText(lark, "fixture", "Hello", "lark")).resolves.toEqual({ ok: true });
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(lark);
  expect(init).toMatchObject({ method: "POST", redirect: "error" });
  const payload = JSON.parse(init!.body as string);
  expect(payload).toEqual({
    msg_type: "text",
    content: { text: "Hello" },
    timestamp: expect.stringMatching(/^\d+$/),
    sign: createHmac("sha256", payload.timestamp + "\nfixture")
      .update("")
      .digest("base64"),
  });
});

test("neither platform will forward a notification to the wrong webhook host", async () => {
  const fetch = transport();
  for (const url of [
    feishu,
    lark.replace("https:", "http:"),
    lark.replace(".com", ".com.invalid"),
    lark.replace(".com", ".com@invalid"),
    lark.replace("/hook/", "/wrong/"),
  ]) {
    await expect(sendFeishuText(url, "", "private", "lark")).resolves.toMatchObject({ ok: false });
  }
  await expect(sendFeishuText(lark, "", "private")).resolves.toMatchObject({ ok: false });
  expect(fetch).not.toHaveBeenCalled();
});

test("Codex Lark notifications use independent credentials and event switches", async () => {
  const fetch = transport();
  jest.mocked(readConfig).mockReturnValue({
    notifications: { feishu: { enabled: true, events: { stop: true }, webhookUrl: feishu } },
    codexNotifications: {
      feishu: { enabled: true, events: { stop: false }, webhookUrl: feishu },
      lark: { enabled: true, events: { stop: true }, webhookUrl: lark },
    },
  } as Config);
  const hook = {
    id: "hook1",
    sessionId: "demo-session",
    eventName: "Stop",
    toolName: null,
    cwd: "/demo",
    projectRoot: "/demo",
    payload: { last_assistant_message: "done" },
    createdAt: new Date().toISOString(),
  };
  dispatchCodexWebhookNotifications(hook);
  dispatchCodexWebhookNotifications({ ...hook, eventName: "PermissionRequest" });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(lark);
  expect(fetch.mock.calls[0][1]?.body).toContain("done");
});
