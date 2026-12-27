import { createSuperAgent, acceptFeishu, sendFeishu, type Delivery } from "claude-super-agent";
import type { Client } from "@larksuiteoapi/node-sdk";
import {
  acceptSuperAgentMessage,
  bindSuperAgentClients,
  getSuperAgent,
  stopSuperAgent,
} from "../superagent";

jest.mock("claude-super-agent", () => ({
  createSuperAgent: jest.fn(),
  acceptFeishu: jest.fn(),
  sendFeishu: jest.fn(),
}));
jest.mock("../../config/store", () => ({
  readConfig: () => ({ remoteBridge: { claudeCommand: "/demo/claude" } }),
}));
jest.mock("../service", () => ({ assertAllowedCwd: jest.fn() }));

test("SuperAgent uses the configured Codex command and re-reads it on restart", async () => {
  const key = "CLAUDE_PROXY_SUPERAGENT_CODEX_COMMAND";
  const old = process.env[key];
  const stub = { start: jest.fn(), stop: jest.fn() };
  jest.mocked(createSuperAgent).mockReturnValue(stub as unknown as ReturnType<typeof createSuperAgent>);
  try {
    process.env[key] = "/demo/codex";
    await Promise.all([getSuperAgent(), getSuperAgent()]);
    expect(stub.start).toHaveBeenCalledTimes(1);
    expect(createSuperAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        claudeCommand: "/demo/claude",
        codexCommand: "/demo/codex",
      }),
    );
    await stopSuperAgent();

    delete process.env[key];
    await getSuperAgent();
    expect(createSuperAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        claudeCommand: "/demo/claude",
        codexCommand: undefined,
      }),
    );
  } finally {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
    await stopSuperAgent();
  }
});

test("SuperAgent owner scopes and pending deliveries stay tied to the platform and workspace", async () => {
  const stub = { start: jest.fn(), stop: jest.fn() };
  jest.mocked(createSuperAgent).mockReturnValue(stub as unknown as ReturnType<typeof createSuperAgent>);
  const bot = {
    id: "primary",
    appId: "cli_example",
    handler: "superagent" as const,
    defaultCwd: __dirname,
    allowedUserIds: ["ou_owner"],
  };
  const lark = { ...bot, platform: "lark" as const };
  const domesticClient = {} as Client;
  const larkClient = {} as Client;
  try {
    await acceptSuperAgentMessage(bot, domesticClient, {});
    await acceptSuperAgentMessage(lark, larkClient, {});
    const [domestic, international] = jest.mocked(acceptFeishu).mock.calls.map((call) => call[1]);
    expect(domestic.appId).toBe(bot.appId);
    expect(international.appId).not.toBe(domestic.appId);
    expect(international.workspaceId).not.toBe(domestic.workspaceId);
    const { deliver } = jest.mocked(createSuperAgent).mock.calls.at(-1)![0];
    const pending = {
      route: {
        target: { kind: "feishu", botId: lark.id, appId: international.appId, chatId: "oc_example" },
        scope: { workspaceId: international.workspaceId, ownerId: international.appId + ":ou_owner" },
      },
    } as Delivery;
    bindSuperAgentClients(() => ({ bot, client: domesticClient }));
    await expect(deliver!(pending)).rejects.toThrow();
    bindSuperAgentClients(() => ({
      bot: { ...lark, defaultCwd: __dirname + "/.." },
      client: larkClient,
    }));
    await expect(deliver!(pending)).rejects.toThrow();
    bindSuperAgentClients(() => ({ bot: lark, client: larkClient }));
    await deliver!(pending);
    expect(sendFeishu).toHaveBeenCalledTimes(1);
    expect(sendFeishu).toHaveBeenCalledWith(larkClient, pending);
  } finally {
    await stopSuperAgent();
    bindSuperAgentClients(() => undefined);
  }
});
