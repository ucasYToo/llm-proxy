import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import {
  cancelLogin,
  credentials,
  getUpdates,
  inbound,
  loginStep,
  SessionExpired,
  WechatError,
} from "./protocol";

const nativeFetch = global.fetch;
const account = { accountId: "bot-a", ownerId: "owner-a" };
const sample = { ...account, token: "synthetic-token", baseUrl: "https://ilinkai.weixin.qq.com" };

function incoming(id: string, text: string, quote?: string) {
  return {
    message_type: 1,
    message_state: 2,
    message_id: id,
    from_user_id: account.ownerId,
    to_user_id: account.accountId,
    context_token: "context-" + id,
    item_list: [
      {
        type: 1,
        text_item: { text },
        ...(quote !== undefined && {
          ref_msg: { message_item: { type: 1, text_item: { text: quote } } },
        }),
      },
    ],
  };
}
afterEach(() => {
  cancelLogin();
  global.fetch = nativeFetch;
});

test("self-bind QR uses validated redirects, unauthenticated polling and PIN", async () => {
  const responses = [
    { qrcode: "login+code", qrcode_img_content: "synthetic QR" },
    { status: "scaned_but_redirect", redirect_host: "region.weixin.qq.com" },
    { status: "confirmed_but_need_verifycode" },
    { status: "scaned" },
    {
      status: "confirmed",
      ilink_bot_id: account.accountId,
      ilink_user_id: account.ownerId,
      bot_token: sample.token,
      baseurl: sample.baseUrl,
    },
  ];
  const requests: any[] = [];
  global.fetch = jest.fn(async (url, init) => {
    requests.push({ url, ...init });
    return Response.json(responses.shift());
  });
  const save = jest.fn();
  const { id } = await loginStep({ action: "start" }, save);
  const poll = { action: "poll", id };
  expect(JSON.parse(requests[0].body)).toEqual({ local_token_list: [] });
  expect(requests[0].headers.Authorization).toBeUndefined();
  expect((await loginStep(poll, save)).status).toBe("scanned");
  expect((await loginStep(poll, save)).status).toBe("pin");
  expect((await loginStep({ ...poll, pin: "0123" }, save)).status).toBe("scanned");
  expect(await loginStep(poll, save)).toEqual({ id, status: "confirmed", ...account });
  expect(requests[3].url).toBe(
    "https://region.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=login%2Bcode&verify_code=0123",
  );
  expect(requests[3].headers).not.toHaveProperty("AuthorizationType");
  expect(requests[4].url).not.toContain("verify_code");
  expect(requests.every((r) => r.redirect === "error")).toBe(true);
  expect(save).toHaveBeenCalledWith(sample);
  expect((await loginStep(poll, save)).status).toBe("expired");
});

test("cancelled QR cannot bind, untrusted credential endpoints and leaks are blocked", async () => {
  const save = jest.fn();
  for (const baseUrl of [
    "http://ilinkai.weixin.qq.com",
    "https://localhost",
    "https://x.weixin.qq.com@127.0.0.1",
    "https://x.weixin.qq.com.evil.test",
    "https://x.weixin.qq.com/login",
  ])
    expect(() => credentials({ ...sample, baseUrl })).toThrow(WechatError);
  let complete!: (res: Response) => void;
  global.fetch = jest
    .fn()
    .mockResolvedValueOnce(Response.json({ qrcode: "code", qrcode_img_content: "qr" }))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          complete = resolve;
        }),
    );
  const { id } = await loginStep({ action: "start" }, save);
  const task = loginStep({ id, action: "poll" }, save);
  expect((await loginStep({ id, action: "cancel" }, save)).status).toBe("cancelled");
  complete(Response.json({ status: "confirmed", bot_token: sample.token }));
  expect((await task).status).toBe("cancelled");
  expect(save).not.toHaveBeenCalled();
  global.fetch = jest.fn().mockRejectedValue(new Error(sample.token));
  await expect(loginStep({ action: "start" }, save)).rejects.not.toThrow(sample.token);
});

test("owner-only text, exact int64 event IDs, cursor handling and invalid sessions", async () => {
  const valid = incoming("number", "hello");
  for (const extra of [
    { group_id: "g" },
    { from_user_id: "other" },
    { to_user_id: "another-bot" },
    { message_type: 2 },
    { message_state: 1 },
    { delete_time_ms: 5 },
    { context_token: "" },
    { item_list: [{ type: 4 }] },
    { item_list: [{ ...valid.item_list[0], is_completed: false }] },
  ])
    expect(inbound(sample, { ...valid, ...extra })).toBeUndefined();
  global.fetch = jest
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({ msgs: [valid], get_updates_buf: "next" }).replace(
          '"number"',
          "9199440888777666555",
        ),
      ),
    )
    .mockResolvedValueOnce(Response.json({ ret: 0, errcode: -14 }));
  const signal = new AbortController().signal;
  const batch = await getUpdates(sample, "cursor", signal, 35000);
  expect(inbound(sample, batch.messages[0])?.id).toBe("9199440888777666555");
  expect(batch.cursor).toBe("next");
  await expect(getUpdates(sample, "next", signal, 35000)).rejects.toThrow(SessionExpired);
});

async function waitFor(check: () => boolean) {
  for (let count = 0; count < 150; count++) {
    if (check()) return;
    await delay(20);
  }
  throw new Error("Timed out waiting for synthetic WeChat requests");
}

test("dashboard QR → private context → managed Stop → quote → exact CLI resume across restarts", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wechat-test-")));
  const env = { ...process.env };
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
  jest.resetModules();
  const run = jest.fn(async (input: any) => ({
    ok: true,
    text: input.prompt === "long" ? "x".repeat(3799) + "🌈 end" : "answer " + input.prompt,
    sessionId: input.resumeSessionId ?? "synthetic-chat",
  }));
  jest.doMock("../cli-runner", () => ({ runClaudePrint: run }));
  jest.doMock("../feishu", () => ({ handleLocalClaudeStop: async () => {} }));
  const bridge = require("../wechat") as typeof import("../wechat");
  const config = require("../../config/store") as typeof import("../../config/store");
  const db = require("../../storage/db") as typeof import("../../storage/db");
  const messages: { token: string; msg: any }[] = [];
  const pages: Record<string, any[]> = { a: [], b: [] };
  const cursors: string[] = [];
  const tokens = ["a", "b"];
  global.fetch = jest.fn(async (url, init) => {
    const endpoint = new URL(String(url)).pathname.split("/").pop();
    const token = (init?.headers as any).Authorization?.replace("Bearer synthetic-", "");
    const payload = init?.body && JSON.parse(String(init.body));
    if (endpoint === "get_bot_qrcode")
      return Response.json({ qrcode: "login", qrcode_img_content: "qr" });
    if (endpoint === "get_qrcode_status") {
      const key = tokens.shift();
      return Response.json({
        status: "confirmed",
        ilink_bot_id: "bot-" + key,
        ilink_user_id: "owner-" + key,
        bot_token: "synthetic-" + key,
        baseurl: sample.baseUrl,
      });
    }
    if (endpoint === "sendmessage") {
      messages.push({ token, msg: payload.msg });
      return Response.json({ ret: 0, message_id: "wx-" + messages.length });
    }
    if (endpoint === "getupdates") {
      cursors.push(token + ":" + payload.get_updates_buf);
      return Response.json(pages[token].shift() ?? { msgs: [] });
    }
    throw new Error("Unexpected network request");
  });
  let server: Server | undefined;
  try {
    const cfg = config.readConfig();
    const secondProject = path.join(home, "other");
    fs.mkdirSync(secondProject);
    cfg.remoteBridge = { ...cfg.remoteBridge, enabled: true, allowedCwds: [home, secondProject] };
    config.writeConfig(cfg);
    const app = express();
    app.use(express.json());
    require("../../server/wechat-routes").setupWechatRoutes(app);
    require("../../server/routes").setupApiRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    bridge.startWechat();
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const api = async (action: string, body?: object, site = origin) => {
      const res = await nativeFetch(origin + "/api/wechat/" + action, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", Origin: site },
        body: body && JSON.stringify(body),
      });
      return { status: res.status, ...((await res.json()) as any) };
    };
    expect((await api("login", { action: "start" }, "https://foreign.test")).status).toBe(403);
    expect((await api("status", undefined, "https://foreign.test")).status).toBe(403);
    expect(global.fetch).not.toHaveBeenCalled();
    const other = { accountId: "bot-b", ownerId: "owner-b" };
    for (const identity of [account, other]) {
      const { id } = await api("login", { action: "start" });
      expect(await api("login", { action: "poll", id })).toEqual({
        id,
        status: "confirmed",
        ...identity,
      });
      expect((await api("test", identity)).status).toBe(400);
    }
    const settings = {
      ...account,
      enabled: true,
      remote: false,
      notifications: true,
      defaultCwd: home,
    };
    expect(
      (await api("save", { ...settings, remote: true, defaultCwd: path.dirname(home) })).status,
    ).toBe(400);
    expect((await api("save", { ...settings, ownerId: other.ownerId })).status).toBe(400);
    const b = (msg: any) => ({ ...msg, to_user_id: other.accountId, from_user_id: other.ownerId });
    pages.a.push({ msgs: [incoming("hello", "hello")], get_updates_buf: "cursor-a" });
    pages.b.push({ msgs: [b(incoming("hello", "hello"))], get_updates_buf: "cursor-b" });
    await waitFor(() => bridge.wechatStatus().accounts.every((a) => a.canSend));
    expect((await api("save", settings)).ok).toBe(true);
    expect(
      (await api("save", { ...settings, ...other, notifications: false, remote: true })).ok,
    ).toBe(true);
    expect(JSON.stringify(await api("status"))).not.toMatch(/synthetic-|context-|cursor-/);
    expect(JSON.stringify(config.readConfig())).not.toMatch(/synthetic-|context-|cursor-/);
    expect(
      config.sanitizeConfigForExport(config.readConfig()).remoteBridge?.wechat,
    ).toBeUndefined();
    const dir = path.join(home, ".claude-proxy", "wechat");
    expect(fs.readdirSync(dir)).toHaveLength(2);
    if (process.platform !== "win32")
      expect(fs.statSync(path.join(dir, fs.readdirSync(dir)[0])).mode & 0o777).toBe(0o600);
    const transcript = path.join(home, ".claude", "projects", "fixture", "local-123.jsonl");
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, "{}\n");
    const stop = async (managed = true) => {
      const res = await nativeFetch(origin + "/api/hooks/Stop", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(managed && { "x-claude-proxy-hook": require("../../lib/local-settings").hookKey() }),
        },
        body: JSON.stringify({
          hook_event_name: "Stop",
          session_id: "local-123",
          turn_id: "same-turn",
          cwd: home,
          transcript_path: transcript,
          last_assistant_message: "only the final answer",
          thinking: "hidden",
        }),
      });
      expect(res.ok).toBe(true);
    };
    await stop(false);
    expect(messages).toHaveLength(0);
    await stop();
    await stop();
    expect(messages).toHaveLength(1);
    db.getDb()
      .prepare(
        `INSERT INTO feishu_resume_notices(id,bot,app,chat,sender,session,cwd,turn,status,created)
       VALUES ('sibling','feishu','app','private','owner','local-123',?,'same-turn','pending',?)`,
      )
      .run(home, Date.now());
    const text = (index: number) => messages[index].msg.item_list[0].text_item.text;
    const quote = text(0);
    expect(quote).toContain("only the final answer");
    expect(quote).not.toContain("hidden");
    expect(messages[0]).toMatchObject({
      token: "a",
      msg: { context_token: "context-hello", to_user_id: "owner-a" },
    });
    bridge.stopWechat();
    bridge.startWechat();
    expect(cursors).toEqual(expect.arrayContaining(["a:cursor-a", "b:cursor-b"]));
    pages.b.push({ msgs: [b(incoming("shared", "wrong bot", quote))] });
    await waitFor(() => messages.length === 2);
    expect(messages[1].token).toBe("b");
    expect(run).not.toHaveBeenCalled();
    const reply = incoming("shared", "continue");
    Object.assign(reply.item_list[0], { ref_msg: { svr_id: "wx-1" } });
    pages.a.push({
      msgs: [reply, reply, { ...incoming("x", "attack"), from_user_id: "stranger" }],
    });
    await waitFor(() => messages.length === 3);
    expect(run).toHaveBeenCalledTimes(1);
    expect(
      db.getDb().prepare("SELECT status FROM feishu_resume_notices WHERE id='sibling'").get(),
    ).toEqual({ status: "superseded" });
    expect(run.mock.calls[0][0]).toMatchObject({
      prompt: "continue",
      cwd: home,
      resumeSessionId: "local-123",
    });
    expect(messages[2]).toMatchObject({
      token: "a",
      msg: { context_token: "context-shared", to_user_id: "owner-a" },
    });
    expect(text(2)).toContain("answer continue");
    const code = text(2).match(/#resume-[a-f\d]+/)![0];
    pages.a.push({
      msgs: [reply, incoming("old", "old quote", quote), incoming("again", code + " follow-up")],
    });
    await waitFor(() => messages.length === 5);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toMatchObject({
      prompt: "follow-up",
      cwd: home,
      resumeSessionId: "local-123",
    });
    pages.b.push({ msgs: [b(incoming("new", "/new standalone"))] });
    await waitFor(() => messages.length === 6);
    expect(run.mock.calls[2][0]).toMatchObject({
      prompt: "standalone",
      cwd: home,
      resumeSessionId: null,
    });
    expect(messages[5].token).toBe("b");
    expect(messages[5].msg.context_token).toBe("context-new");
    const raw = db.getDb().prepare("SELECT * FROM remote_messages").all();
    expect(JSON.stringify(raw)).not.toMatch(/context-|cursor-|synthetic-a|synthetic-b/);
    expect(raw.every((r: any) => r.source === "wechat" && r.sourceBotId)).toBe(true);
    expect((await api("save", { ...settings, defaultCwd: secondProject })).ok).toBe(true);
    pages.a.push({ msgs: [incoming("moved", "wrong project", text(4))] });
    await waitFor(() => messages.length === 7);
    expect(run).toHaveBeenCalledTimes(3);
    expect((await api("save", settings)).ok).toBe(true);
    pages.a.push({ ret: 503 }, { msgs: [incoming("after-retry", "back online", text(4))] });
    await waitFor(() => bridge.wechatStatus().accounts[0].status === "error");
    await waitFor(() => messages.length === 8);
    expect(bridge.wechatStatus().accounts[0].status).toBe("online");
    expect(run.mock.calls[3][0]).toMatchObject({
      prompt: "back online",
      cwd: home,
      resumeSessionId: "local-123",
    });
    pages.a.push({ msgs: [incoming("long", "long", text(7))] });
    await waitFor(() => messages.length === 10);
    expect(text(8).length).toBeLessThanOrEqual(4000);
    expect(text(9)).toContain("🌈 end");
    const part = incoming("part", "reply to part 1");
    Object.assign(part.item_list[0], { ref_msg: { svr_id: "wx-9" } });
    pages.a.push({ msgs: [part] });
    await waitFor(() => messages.length === 11);
    expect(run.mock.calls[5][0]).toMatchObject({
      prompt: "reply to part 1",
      resumeSessionId: "local-123",
    });
    // A second message can refresh the conversation token while the original
    // CLI is running. Its reply must still use the first token.
    let finish!: () => void;
    run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({ ok: true, text: "initial context", sessionId: "synthetic-chat" });
        }),
    );
    pages.b.push({ msgs: [b(incoming("slow", "continue chat"))] });
    await waitFor(() => !!finish);
    pages.b.push({ msgs: [b(incoming("newer", "busy"))] });
    await waitFor(() => messages.length === 12);
    expect(messages[11].msg.context_token).toBe("context-newer");
    finish();
    await waitFor(() => messages.length === 13);
    expect(messages[12].msg.context_token).toBe("context-slow");
    expect(text(12)).toContain("initial context");
    expect(run).toHaveBeenCalledTimes(7);
    pages.b.push({ ret: -14 });
    await waitFor(() => bridge.wechatStatus().accounts.some((a) => a.status === "expired"));
    expect((await api("test", other)).status).toBe(400);
    expect((await api("disconnect", account)).ok).toBe(true);
    expect(fs.readdirSync(dir)).toHaveLength(1);
    expect((await api("status")).accounts[0].accountId).toBe(other.accountId);
  } finally {
    bridge.stopWechat();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    db.closeDb();
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 25000);
