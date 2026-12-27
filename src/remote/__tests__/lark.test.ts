import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { sourceBotId } from "../feishu/platform";
import type { RemoteThread } from "../../storage/remote";

// A fresh database plus fake transports. Deliberately reuse every ID that
// another tenant or region may legitimately generate, including message IDs.
test("Feishu and Lark isolate pairing, sessions, cards, credentials and file delivery", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lark-")));
  const env = process.env;
  process.env = {
    ...env,
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    LLM_PROXY_LANG: "en",
  };
  jest.resetModules();
  type Params = { appId: string; appSecret: string; domain: number; cache?: object };
  const sessions: Array<{
    params: Params;
    receive: (event: object) => Promise<void>;
    state: string;
  }> = [];
  const clients: Params[] = [];
  const sent: { id: string; type: string; content: string; domain: number }[] = [];
  const patches: number[] = [];
  const uploads: number[] = [];
  const auth: { url: string; body: object }[] = [];
  const requests: { domain: number; url: string; authorization: string }[] = [];
  jest.doMock("@larksuiteoapi/node-sdk", () => {
    const sdk = jest.requireActual<typeof import("@larksuiteoapi/node-sdk")>("@larksuiteoapi/node-sdk");
    return {
      ...sdk,
      EventDispatcher: class {
        register(handlers: object) {
          return handlers;
        }
      },
      WSClient: class {
        constructor(private params: Params) {}
        start({ eventDispatcher }: any) {
          sessions.push({
            params: this.params,
            receive: eventDispatcher["im.message.receive_v1"],
            state: "connected",
          });
        }
        getConnectionStatus() {
          return { state: sessions.find((session) => session.params === this.params)!.state };
        }
        close() {}
      },
      // Exercise the installed SDK's URL construction, token management and
      // message/file APIs. The transport has no network implementation.
      Client: class extends sdk.Client {
        constructor(params: ConstructorParameters<typeof sdk.Client>[0]) {
          const domain = Number(params.domain);
          const httpInstance = {
            post: async (url: string, body: object) => {
              auth.push({ url, body });
              return { tenant_access_token: "fixture-" + domain, expire: 7200 };
            },
            request: async ({ method, url, data, headers }: any) => {
              requests.push({ domain, url, authorization: headers.Authorization });
              if (method === "PATCH") {
                patches.push(domain);
                return { code: 0 };
              }
              if (url.endsWith("/files")) {
                for await (const chunk of data.file) expect(chunk.toString()).toBe("file");
                uploads.push(domain);
                return { data: { file_key: "file1" } };
              }
              const id = "om_" + sent.filter((msg) => msg.domain === domain).length;
              sent.push({ id, domain, type: data.msg_type, content: data.content });
              return { code: 0, data: { message_id: id } };
            },
          };
          super({ ...params, httpInstance: httpInstance as typeof params.httpInstance });
          clients.push(params as Params);
        }
      },
    };
  });
  const run = jest.fn(async (input: any) => ({
    ok: true,
    text: "answer " + input.prompt,
    sessionId: input.resumeSessionId,
    command: "claude",
  }));
  jest.doMock("../cli-runner", () => ({ runClaudePrint: run }));
  jest.doMock("../superagent", () => ({ bindSuperAgentClients: jest.fn() }));
  const bridge = require("../feishu") as typeof import("../feishu");
  const config = require("../../config/store") as typeof import("../../config/store");
  const db = require("../../storage/db") as typeof import("../../storage/db");
  const resume = require("../feishu/local-resume") as typeof import("../feishu/local-resume");
  const appId = "cli_0000000000000000";
  const domestic = {
    id: "cn",
    appId,
    appSecret: "cn-fixture",
    defaultCwd: home,
    allowedUserIds: ["ou_owner"],
  };
  const project = path.join(home, "lark-project");
  fs.mkdirSync(project);
  const international = {
    ...domestic,
    id: "intl",
    platform: "lark" as const,
    appSecret: "intl-fixture",
    defaultCwd: project,
  };
  const larkId = sourceBotId(international);
  const receive = (
    domain: number,
    text: string,
    id: string,
    parent?: string,
    sender = "ou_owner",
    app = appId,
  ) =>
    sessions[domain].receive({
      app_id: app,
      sender: { sender_type: "user", sender_id: { open_id: sender } },
      message: {
        chat_type: "p2p",
        chat_id: "chat",
        message_type: "text",
        message_id: id,
        parent_id: parent,
        content: JSON.stringify({ text }),
      },
    });
  let server: Server | undefined;
  try {
    const cfg = config.readConfig();
    cfg.remoteBridge = {
      ...cfg.remoteBridge,
      enabled: false,
      allowedCwds: [home],
      feishu: {
        enabled: true,
        bots: [
          domestic,
          international,
          { id: "missing", platform: "lark" },
          { id: "off", platform: "lark", enabled: false },
        ],
      },
    };
    config.writeConfig(cfg);
    const app = express();
    app.use(express.json());
    require("../../server/management-routes").setupManagementRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const pair = (botId: string) =>
      fetch(origin + "/api/set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ action: "pairFeishuNotification", botId, platform: "lark" }),
      });
    const cnPair = bridge.beginNotificationPairing({ botId: "cn" });
    expect((await pair("cn")).status).toBe(400);
    const intlPair = await (await pair("intl")).json();
    if (!("command" in cnPair) || !("command" in intlPair)) throw new Error("Pairing commands missing");
    const status = await (
      await fetch(origin + "/api/query?type=feishu-notification&platform=lark")
    ).json();
    expect(status).toMatchObject({ pairingBot: "intl", bots: [{ id: "intl", platform: "lark" }] });
    expect(JSON.stringify(status)).not.toContain(intlPair.command);
    expect(JSON.stringify(status)).not.toContain("intl-fixture");
    expect(sessions.map((s) => s.params.domain)).toEqual([0, 1]);
    expect(clients.map((c) => c.domain)).toEqual([0, 1]);
    expect(clients.map((c) => c.appSecret)).toEqual(["cn-fixture", "intl-fixture"]);
    expect(clients[0].cache).toBeDefined();
    expect(clients[0].cache).not.toBe(clients[1].cache);
    expect(bridge.notificationBotsStatus("lark").connections.map((c) => c.state)).toEqual([
      "ready",
      "unconfigured",
      "disabled",
    ]);
    sessions[1].state = "failed";
    expect(bridge.notificationBotsStatus("lark").bots[0].state).toBe("error");
    expect(bridge.notificationBotsStatus().bots[0].state).toBe("ready");
    sessions[1].state = "connected";
    await receive(1, cnPair.command!, "cross");
    await receive(1, intlPair.command!, "other", undefined, "ou_other");
    await receive(1, intlPair.command!, "otherApp", undefined, "ou_owner", "cli_wrong");
    expect(sent).toHaveLength(0);
    await receive(1, intlPair.command!, "bind");
    expect(bridge.notificationBotsStatus().pairingBot).toBe("cn");
    expect(bridge.notificationBotsStatus().bots[0].bound).toBe(false);
    await receive(0, cnPair.command!, "bind");
    expect(bridge.notificationBotsStatus("lark").bots[0].bound).toBe(true);
    expect(bridge.notificationBotsStatus().bots[0].bound).toBe(true);
    const transcript = path.join(home, ".claude/projects/demo/sid.jsonl");
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, "");
    const stop = {
      hook_event_name: "Stop",
      session_id: "sid",
      cwd: home,
      transcript_path: transcript,
      last_assistant_message: "local answer",
      turn_id: "turn1",
    };
    await Promise.all([bridge.handleLocalClaudeStop(stop), bridge.handleLocalClaudeStop(stop)]);
    const notices = sent.filter((msg) => msg.content.includes("local answer"));
    expect(notices.map((msg) => msg.domain).sort()).toEqual([0, 1]);
    const ref = notices[0].id;
    expect(notices[1].id).toBe(ref);
    expect(resume.lookupNotice("cn", ref, "").notice?.status).toBe("pending");
    expect(resume.lookupNotice(larkId, ref, "").notice?.status).toBe("pending");
    await Promise.all([
      receive(1, "next", "in", ref),
      receive(1, "next", "in", ref),
      receive(0, "other", "in", ref),
    ]);
    for (let i = 0; i < 120 && resume.lookupNotice(larkId, ref, "").notice?.status !== "consumed"; i++)
      await new Promise((r) => setTimeout(r, 15));
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toMatchObject({ resumeSessionId: "sid", cwd: home });
    expect(sent.filter((msg) => msg.type === "interactive").map((msg) => msg.domain)).toEqual([1]);
    expect(
      sent
        .filter((msg) => msg.type === "text" && msg.content.includes("answer next"))
        .map((msg) => msg.domain),
    ).toEqual([1]);
    expect(resume.lookupNotice("cn", ref, "").notice?.status).toBe("superseded");
    expect(resume.lookupNotice(larkId, ref, "").notice?.status).toBe("consumed");
    const thread = db.getDb().prepare("SELECT * FROM remote_threads").get() as RemoteThread;
    expect(thread).toMatchObject({
      sourceBotId: larkId,
      claudeSessionId: "sid",
      sourceChatId: "chat",
      cwd: home,
    });
    const filePath = path.join(home, "demo.txt");
    fs.writeFileSync(filePath, "file");
    await bridge.sendFeishuFileToThread({ thread, filePath });
    expect(uploads).toEqual([1]);
    expect(sent.at(-1)).toMatchObject({ type: "file", domain: 1 });
    await bridge.testResumeBinding("intl");
    await bridge.sendAppHookNotice(home, "alert", "lark");
    expect(sent.at(-1)).toMatchObject({ type: "text", domain: 1 });
    await new Promise((r) => setTimeout(r, 250));
    expect(patches.length).toBeGreaterThan(0);
    expect(new Set(patches)).toEqual(new Set([1]));

    const origins = ["https://open.feishu.cn", "https://open.larksuite.com"];
    expect(auth).toHaveLength(2);
    const sdk = jest.requireActual<typeof import("@larksuiteoapi/node-sdk")>("@larksuiteoapi/node-sdk");
    for (const [i, origin] of origins.entries()) {
      expect(auth).toContainEqual({
        url: origin + "/open-apis/auth/v3/tenant_access_token/internal",
        body: { app_id: appId, app_secret: clients[i].appSecret },
      });
      // Replay our WS options against SDK discovery. A synthetic terminal
      // error instead of a URL keeps this probe entirely offline.
      const discover = jest.fn(async () => ({ code: 12345, msg: "fixture", data: {} }));
      const logger = {
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        trace: jest.fn(),
        debug: jest.fn(),
      };
      const socket = new sdk.WSClient({
        ...sessions[i].params,
        logger,
        autoReconnect: false,
        httpInstance: { request: discover } as unknown as ConstructorParameters<
          typeof sdk.WSClient
        >[0]["httpInstance"],
      });
      try {
        await socket.start({ eventDispatcher: new sdk.EventDispatcher({ logger }) });
        expect(discover).toHaveBeenCalledWith(
          expect.objectContaining({
            url: origin + "/callback/ws/endpoint",
            data: { AppID: appId, AppSecret: clients[i].appSecret },
          }),
        );
      } finally {
        socket.close();
      }
    }
    for (const request of requests) {
      const url = new URL(request.url);
      expect(url.origin).toBe(origins[request.domain]);
      expect(url.pathname).toMatch(/^\/open-apis\/im\/v1\/(messages|files)/);
      expect(request.authorization).toBe("Bearer fixture-" + request.domain);
    }

    // The regular bridge uses its bot's default cwd. A quoted local completion
    // above used its original cwd instead. Duplicate IDs must not cross tenants.
    const general = config.readConfig();
    general.remoteBridge!.enabled = true;
    config.writeConfig(general);
    bridge.restartFeishuRemoteBridge();
    await receive(2, "/show " + thread.shortId, "show");
    expect(sent.at(-1)?.content).toContain("Thread not found");
    await receive(3, "/status", "status");
    expect(sent.at(-1)?.content).toContain("Lark user ID: ou_owner");
    await Promise.all([receive(2, "/new alpha", "same"), receive(3, "/new beta", "same")]);
    for (let i = 0; i < 100 && !sent.some((msg) => msg.content.includes("answer beta")); i++)
      await new Promise((r) => setTimeout(r, 15));
    expect(run).toHaveBeenCalledTimes(3);
    for (const [domain, name, cwd, id] of [
      [0, "alpha", home, "cn"],
      [1, "beta", project, larkId],
    ] as const) {
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd,
          prompt: name,
          env: expect.objectContaining({ CLAUDE_PROXY_REMOTE_BOT_ID: id }),
        }),
      );
      const answers = sent.filter(
        (msg) => msg.type === "text" && msg.content.includes("answer " + name),
      );
      expect(answers.map((msg) => msg.domain)).toEqual([domain]);
    }
    await new Promise((r) => setTimeout(r, 250));

    // An edit to the Lark app must invalidate its old thread and WS callback.
    const next = config.readConfig();
    next.remoteBridge!.feishu!.bots![1].appId = "cli_changed";
    config.writeConfig(next);
    bridge.restartFeishuRemoteBridge();
    expect(bridge.notificationBotsStatus("lark").bots[0].bound).toBe(false);
    await expect(bridge.sendFeishuFileToThread({ thread, filePath })).rejects.toThrow();
    const before = sent.length;
    await receive(1, "next", "stale", ref);
    expect(sent).toHaveLength(before);
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    bridge.stopFeishuRemoteBridge();
    db.closeDb();
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
