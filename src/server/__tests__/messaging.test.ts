import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

test("only a managed reply from the correct turn and project can link an unbound remote session", async () => {
  const env = process.env;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "managed-reply-"));
  process.env = {
    ...env,
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
  };
  jest.resetModules();
  let server: Server | undefined;
  try {
    const { setupApiRoutes } = await import("../routes");
    const { hookKey } = await import("../../lib/local-settings");
    const { createRemoteThread, getRemoteThread, insertRemoteMessage } =
      await import("../../storage/remote");
    const app = express();
    app.use(express.json());
    setupApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const url =
      "http://127.0.0.1:" +
      (server!.address() as AddressInfo).port +
      "/api/hooks/PostToolUse";
    const thread = createRemoteThread({
      source: "wechat",
      cwd: home,
      sourceBotId: "fixture",
    });
    const other = createRemoteThread({
      source: "feishu",
      cwd: home,
      sourceBotId: "other",
    });
    const turn = insertRemoteMessage({
      threadId: thread.id,
      direction: "inbound",
      source: thread.source,
      sourceBotId: thread.sourceBotId,
      text: "fixture",
    });
    const key = hookKey();
    const post = async (
      id: string,
      cwd: string,
      hook: string,
      session: string,
    ) => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Claude-Proxy-Remote-Turn": turn.id,
          "X-Claude-Proxy-Hook": hook,
        },
        body: JSON.stringify({
          hook_event_name: "PostToolUse",
          tool_name: "mcp__channel__remote_reply",
          tool_input: { remote_thread_id: id },
          session_id: session,
          cwd,
        }),
      });
      expect(response.status).toBe(200);
      await response.json();
    };
    await post(thread.id, home, "wrong", "no-key");
    await post(thread.id, path.dirname(home), key, "wrong-directory");
    await post(other.id, home, key, "wrong-thread");
    expect(getRemoteThread(thread.id)?.claudeSessionId).toBeNull();
    expect(getRemoteThread(other.id)?.claudeSessionId).toBeNull();
    await post(thread.id, home, key, "original");
    await post(thread.id, home, key, "replacement");
    expect(getRemoteThread(thread.id)?.claudeSessionId).toBe("original");
  } finally {
    server?.close();
    (await import("../../storage/db")).closeDb();
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("forwarded dashboard reads are redacted and channel administration stays local", async () => {
  const env = process.env;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "channel-privacy-"));
  process.env = {
    ...env,
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
  };
  jest.resetModules();
  let server: Server | undefined;
  try {
    const { setupApiRoutes } = await import("../routes");
    const { readConfig, writeConfig } = await import("../../config/store");
    const { randomUUID } = await import("node:crypto");
    const marker = randomUUID();
    const config = readConfig();
    config.notifications = {
      feishu: { secret: marker },
      lark: { webhookUrl: marker, secret: marker },
    };
    config.codexNotifications = { lark: { secret: marker } };
    config.remoteBridge!.feishu!.bots = [
      { id: "domestic", appSecret: marker },
      {
        id: "international",
        platform: "lark",
        appSecret: marker,
        verificationToken: marker,
        encryptKey: marker,
      },
    ];
    writeConfig(config);
    const app = express();
    app.use(express.json());
    setupApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const origin =
      "http://127.0.0.1:" + (server!.address() as AddressInfo).port;
    const url = origin + "/api/query?type=config";
    const forwarded = { "X-Forwarded-For": "192.0.2.1" };
    const view = await fetch(url, { headers: forwarded });
    expect(view.headers.get("cache-control")).toBe("no-store");
    expect(await view.text()).not.toContain(marker);
    const remote = await fetch(url, {
      headers: { Origin: "https://dashboard.example" },
    });
    expect(await remote.text()).not.toContain(marker);
    const local = await (await fetch(url)).json();
    expect(local.remoteBridge.authToken).toBeUndefined();
    expect(local.remoteBridge.feishu.bots[1].appSecret).toBe(marker);
    for (const action of [
      "updateNotifications",
      "testFeishu",
      "updateRemoteBridge",
      "installRemoteBridgeChannel",
    ]) {
      const res = await fetch(origin + "/api/set", {
        method: "POST",
        headers: {
          ...forwarded,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action,
          notifications: { lark: { enabled: true } },
        }),
      });
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain(marker);
    }
    expect(readConfig().notifications?.lark?.enabled).toBeUndefined();
  } finally {
    server?.close();
    process.env = env;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
