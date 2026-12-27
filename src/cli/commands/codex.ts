import { t as uiText, formatText } from "../../lib/messages";
import { Command } from "commander";
import chalk from "chalk";
import {
  CODEX_HOOK_EVENTS,
  codexHooksPath,
  getCodexHookStatus,
  installCodexHooks,
  relayCodexHook,
  uninstallCodexHooks,
} from "../../lib/codex-hooks";
import {
  getCodexTraceStatus,
  startCodexTraceCapture,
  stopCodexTraceCapture,
  syncCodexTraceIndex,
} from "../../lib/codex-rollout-traces";

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf-8");
};

export const codexCommand = (program: Command): void => {
  const codex = program.command("codex").description(uiText("Codex Dashboard hooks 与对话日志"));
  const hook = codex.command("hook").description(uiText("管理 Codex command hooks"));

  hook
    .command("install")
    .description(uiText("把 Codex hooks 接入独立 Dashboard"))
    .option("-p, --port <number>", uiText("Dashboard 端口"), "1998")
    .action((options: { port: string }) => {
      const port = Number(options.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`invalid port: ${options.port}`);
      }
      const result = installCodexHooks(port);
      console.log(chalk.green(formatText("已安装 {0} 个 Codex hooks", result.installed.length)));
      console.log(formatText("  配置: {0}", result.file));
      console.log(formatText("  事件: {0}", result.installed.join(", ")));
      console.log(
        chalk.dim(
          uiText("\n首次安装或更新后，请在终端启动 Codex CLI，再运行 /hooks 检查并信任配置；桌面 App 当前没有 /hooks 命令。"),
        ),
      );
    });

  const trace = codex
    .command("trace")
    .description(uiText("管理 Codex 原始 Rollout Trace（默认关闭，最大 1 GB）"));

  trace
    .command("start")
    .description(uiText("为下一次 Codex 启动开启原文日志"))
    .action(() => {
      const status = startCodexTraceCapture();
      console.log(chalk.green(uiText("已开启 Codex 原文日志环境开关")));
      console.log(formatText("  目录: {0}", status.rootPath));
      console.log(chalk.yellow(uiText("  请完全退出并重开 Codex；新任务才会开始写入。")));
    });

  trace
    .command("stop")
    .description(uiText("关闭原文日志环境开关"))
    .action(() => {
      stopCodexTraceCapture();
      console.log(chalk.green(uiText("已关闭 Codex 原文日志环境开关")));
      console.log(chalk.yellow(uiText("  请完全退出 Codex，当前进程才会停止写入。")));
    });

  trace
    .command("status")
    .description(uiText("查看原文日志开关、目录和容量"))
    .action(() => {
      const status = syncCodexTraceIndex();
      console.log(
        formatText("Codex 原文日志: {0}", status.configured ? chalk.green(uiText("已配置")) : chalk.dim(uiText("关闭"))),
      );
      console.log(formatText("  目录: {0}", status.rootPath));
      console.log(
        formatText("  容量: {0} MB / {1} GB", (status.usedBytes / 1024 / 1024).toFixed(1), (status.maxBytes / 1024 / 1024 / 1024).toFixed(0)),
      );
      console.log(`  bundles: ${status.bundleCount}`);
    });

  hook
    .command("uninstall")
    .description(uiText("移除本工具安装的 Codex hooks"))
    .action(() => {
      const result = uninstallCodexHooks();
      if (result.removed.length) {
        console.log(chalk.green(formatText("已移除 {0} 个 Codex hook 配置", result.removed.length)));
      } else {
        console.log(chalk.yellow(uiText("没有发现本工具管理的 Codex hooks。")));
      }
      console.log(formatText("  配置: {0}", result.file));
    });

  hook
    .command("status")
    .description(uiText("查看 Codex Dashboard hooks 状态"))
    .action(() => {
      const status = getCodexHookStatus();
      console.log(chalk.bold(`Codex hooks: ${status.file}`));
      console.log(
        status.installed
          ? chalk.green(formatText("已完整安装（{0}/{1}）", status.events.length, CODEX_HOOK_EVENTS.length))
          : chalk.yellow(formatText("未完整安装（{0}/{1}）", status.events.length, CODEX_HOOK_EVENTS.length)),
      );
      if (status.events.length) console.log(formatText("  事件: {0}", status.events.join(", ")));
    });

  hook
    .command("relay", { hidden: true })
    .description(uiText("从 stdin 转发一个 Codex hook payload"))
    .option("-p, --port <number>", uiText("Dashboard 端口"), "1998")
    .action(async (options: { port: string }) => {
      try {
        const raw = await readStdin();
        const payload = JSON.parse(raw) as Record<string, unknown>;
        await relayCodexHook({ port: Number(options.port), payload });
      } catch {
        // The relay is intentionally silent and fail-open.
      }
    });

  codex
    .command("status")
    .description(uiText("查看 Codex Dashboard 接入摘要"))
    .action(() => {
      const status = getCodexHookStatus();
      const traceStatus = getCodexTraceStatus();
      console.log(chalk.bold("Codex Dashboard"));
      console.log(`  hooks: ${status.installed ? chalk.green("ready") : chalk.yellow("not installed")}`);
      console.log(`  config: ${codexHooksPath()}`);
      console.log(
        `  raw trace: ${traceStatus.configured ? chalk.green("configured") : chalk.dim("off")}`,
      );
      console.log(`  trace root: ${traceStatus.rootPath}`);
      console.log(uiText("  capture: hooks + optional local Rollout Trace (ChatGPT 登录保持不变)"));
      console.log("  database: ~/.claude-proxy/codex-logs.db");
    });
};
