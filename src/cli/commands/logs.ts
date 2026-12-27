import { t as uiText, formatText } from "../../lib/messages";
import { Command } from "commander";
import chalk from "chalk";
import { queryLogs, clearLogs } from "../../storage/logs";
import { formatTime } from "../../utils/format";

export const logsCommand = (program: Command) => {
  program
    .command("logs")
    .description(uiText("查看日志"))
    .option("-l, --limit <number>", uiText("限制条数"), "20")
    .option("-t, --target <name>", uiText("按目标筛选"))
    .option("--json", uiText("JSON 格式输出"))
    .action(
      async (options: { limit: string; target?: string; json: boolean }) => {
        const limit = parseInt(options.limit, 10);
        const { target, json } = options;

        // 如果有 target 筛选，需要先查找 targetId
        let targetId: string | undefined;
        if (target) {
          const { readConfig } = await import("../../config/store");
          const cfg = readConfig();
          const t = cfg.targets.find((t) => t.name === target);
          if (t) {
            targetId = t.id;
          }
        }

        const { entries, total } = queryLogs({ limit, targetId });

        if (entries.length === 0) {
          console.log(chalk.yellow(uiText("没有日志")));
          return;
        }

        if (json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }

        console.log(
          chalk.bold(formatText("\n日志 (共 {0} 条，显示 {1} 条):\n", total, entries.length)),
        );

        entries.forEach((log) => {
          const status = log.error
            ? chalk.red(uiText("错误"))
            : log.responseStatus >= 200 && log.responseStatus < 300
              ? chalk.green(uiText("成功"))
              : chalk.yellow(`${log.responseStatus}`);

          console.log(
            chalk.bold(
              `[${formatTime(log.timestamp)}] ${log.targetName} - ${log.method} ${log.path}`,
            ),
          );
          console.log(formatText("  状态: {0}", status));
          console.log(formatText("  耗时: {0}", log.durationMs != null && log.durationMs >= 0 ? log.durationMs + 'ms' : '—'));

          if (log.tokenUsage) {
            console.log(
              formatText("  Token: {0} 输入 / {1} 输出", log.tokenUsage.inputTokens ?? "?", log.tokenUsage.outputTokens ?? "?"),
            );
          }

          if (log.error) {
            console.log(formatText("  错误: {0}", chalk.red(log.error)));
          }

          console.log("");
        });
      },
    );

  program
    .command("clear-logs")
    .description(uiText("清空所有日志"))
    .action(async () => {
      clearLogs();
      console.log(chalk.green(uiText("日志已清空")));
    });
};
