import { createSuperAgent } from "claude-super-agent";
import { getSuperAgent, stopSuperAgent } from "../superagent";

jest.mock("claude-super-agent", () => ({ createSuperAgent: jest.fn() }));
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
    expect(createSuperAgent).toHaveBeenCalledWith(expect.objectContaining({
      claudeCommand: "/demo/claude",
      codexCommand: "/demo/codex",
    }));
    await stopSuperAgent();

    delete process.env[key];
    await getSuperAgent();
    expect(createSuperAgent).toHaveBeenLastCalledWith(expect.objectContaining({
      claudeCommand: "/demo/claude",
      codexCommand: undefined,
    }));
  } finally {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
    await stopSuperAgent();
  }
});
