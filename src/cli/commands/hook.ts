import { t as uiText, formatText } from "../../lib/messages";
import { Command } from "commander";
import chalk from "chalk";
import { hookKey } from "../../lib/local-settings";
import { ensureBackground, probe } from "../../lib/service-process";
import {
  installHooks,
  uninstallHooks,
  listManagedHooks,
  getManagedHookStatus,
  MANAGED_HOOK_EVENTS,
  CLAUDE_SETTINGS_PATH,
} from "../../lib/claude-settings";

export const hookCommand = (program: Command) => {
  const hook = program
    .command("hook")
    .description(uiText("管理 Claude Code hook（写入 ~/.claude/settings.json）"));

  hook
    .command("forward <event>")
    .option("-p, --port <port>", uiText("本机端口"), "1998")
    .option("--auto-start", uiText("SessionStart 时确保服务运行"))
    .action(
      async (event: string, options: { port: string; autoStart?: boolean }) => {
        try {
          const port = Number(options.port);
          if (
            !["SessionStart", "Stop", "StopFailure"].includes(event) ||
            !Number.isInteger(port) ||
            port < 1 ||
            port > 65535
          )
            return;
          let body = "";
          process.stdin.setEncoding("utf8");
          for await (const chunk of process.stdin) {
            body += chunk;
            if (body.length > 4 * 1024 * 1024) throw new Error(uiText("Hook 输入过大"));
          }
          if (JSON.parse(body).hook_event_name !== event) return;
          if (event === "SessionStart" && options.autoStart)
            await ensureBackground("localhost", port, false, false);
          else if (!(await probe("localhost", port))) return;
          const response = await fetch(
            "http://localhost:" + port + "/api/hooks/" + event,
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(3000),
              headers: {
                "Content-Type": "application/json",
                "X-Claude-Proxy-Hook": hookKey(),
                "X-Claude-Proxy-Remote-Turn":
                  process.env.CLAUDE_PROXY_REMOTE_MESSAGE_ID ?? "",
              },
              body,
            },
          );
          if (!response.ok) throw new Error("HTTP " + response.status);
        } catch (error) {
          console.error(uiText("Claude hook 转发失败:"), (error as Error).message);
        }
      },
    );

  hook
    .command("install")
    .description(uiText("把本工具的 hook 注册到 Claude Code"))
    .option("-p, --port <port>", uiText("本地 proxy 端口"), "1998")
    .action((options: { port: string }) => {
      const port = Number(options.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        console.error(chalk.red(formatText("端口不合法: {0}", options.port)));
        process.exit(1);
      }
      const { installed } = installHooks(port);
      console.log(
        chalk.green(
          formatText("已安装 {0} 个 hook 到 {1}：", installed.length, CLAUDE_SETTINGS_PATH),
        ),
      );
      listManagedHooks().forEach((item) => {
        console.log(`  ${item.event} → ${item.command ?? item.url}`);
      });
      console.log(chalk.dim(uiText("\n下次启动 Claude Code 会自动加载这些 hook。")));
    });

  hook
    .command("uninstall")
    .description(uiText("移除本工具注册的所有 hook"))
    .action(() => {
      const { removed } = uninstallHooks();
      if (removed.length === 0) {
        console.log(chalk.yellow(uiText("未发现由本工具管理的 hook，无需清理。")));
      } else {
        const uniqueEvents = [...new Set(removed)];
        console.log(
          chalk.green(formatText("已移除 {0} 个 hook 事件配置：", uniqueEvents.length)),
        );
        uniqueEvents.forEach((e) => console.log(`  ${e}`));
      }
    });

  hook
    .command("status")
    .description(uiText("查看当前已安装的 hook"))
    .option("-p, --port <port>", uiText("本机端口"), "1998")
    .action((options: { port: string }) => {
      const items = listManagedHooks();
      console.log(chalk.bold(`Claude Code settings: ${CLAUDE_SETTINGS_PATH}`));
      if (items.length === 0) {
        console.log(
          chalk.yellow(
            uiText("\n当前未安装本工具的 hook。运行 `claude-proxy hook install` 来注册。"),
          ),
        );
        console.log(
          chalk.dim(formatText("\n可注册事件：{0}", MANAGED_HOOK_EVENTS.join(", "))),
        );
        return;
      }
      console.log(
        getManagedHookStatus(Number(options.port)).installed
          ? uiText("Hooks 已就绪")
          : uiText("需要修复，请运行 claude-proxy hook install --port ") + options.port,
      );
      console.log(
        chalk.green(formatText("\n当前已安装 {0} 个 managed hook：", items.length)),
      );
      items.forEach((it) => {
        console.log(`  ${it.event} → ${it.command ?? it.url}`);
      });
    });
};
