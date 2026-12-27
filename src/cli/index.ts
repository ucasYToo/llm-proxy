import { t as uiText } from "../lib/messages";
import { Command } from "commander";
import { rawBodiesCommand } from "./commands/raw-bodies";
import { startCommand } from "./commands/start";
import { configCommand } from "./commands/config";
import { logsCommand } from "./commands/logs";
import { hookCommand } from "./commands/hook";
import { channelCommand } from "./commands/channel";
import { codexCommand } from "./commands/codex";
import pkg from "../../package.json";

const program = new Command();

program
  .name("claude-proxy")
  .description(uiText("LLM Proxy CLI - 代理转发和日志管理工具"))
  .version(pkg.version, "-v, --version");

rawBodiesCommand(program);
startCommand(program);
configCommand(program);
logsCommand(program);
hookCommand(program);
channelCommand(program);
codexCommand(program);

program.parse();
