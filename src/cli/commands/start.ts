import { t as uiText, formatText } from "../../lib/messages";
import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { spawn, execSync } from "child_process";
import path from "path";
import fs from "fs";
import { ensureBackground } from "../../lib/service-process";
import { startServer } from "../../server";

export const startCommand = (program: Command) => {
  program
    .command("start")
    .description(uiText("启动代理服务器，默认在后台运行"))
    .option("-p, --port <number>", uiText("监听端口"), "1998")
    .option("--host <address>", uiText("绑定地址"), "localhost")
    .option("--background", uiText("在后台运行，服务就绪后返回（默认）"))
    .option("--foreground", uiText("在前台运行，在当前终端查看日志"))
    .option("--check", uiText("静默确保后台服务正在运行"))
    .option("--ui", uiText("启用 Web UI (服务静态构建文件)"))
    .option("--no-statusbar", uiText("禁用 macOS 状态栏应用"))
    .option("--verbose", uiText("输出详细端点信息和请求访问日志"))
    .action(async (options: { port: string; host: string; ui: boolean; statusbar: boolean; verbose?: boolean; background?: boolean; foreground?: boolean; check?: boolean }) => {
      const port = Number(options.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(uiText("端口无效"));
      if (options.foreground && (options.background || options.check)) throw new Error(uiText("启动模式冲突"));
      const host = options.host;
      const ui = options.ui || true;
      const verbose = Boolean(options.verbose || process.env.CLAUDE_PROXY_VERBOSE === "1");
      const baseUrl = `http://${host}:${port}`;
      if (verbose) {
        process.env.CLAUDE_PROXY_VERBOSE = "1";
      }

      if (!options.foreground) {
        const started = await ensureBackground(host, port, verbose, options.statusbar && !options.check);
        if (!options.check) {
          if (started && options.statusbar && process.platform === "darwin") launchStatusBarApp(port);
          console.log((started ? uiText("后台服务已启动 ") : uiText("服务已在运行 ")) + baseUrl);
        }
        return;
      }
      const spinner = ora(uiText("启动代理服务器...")).start();

      try {
        await startServer({ port, host, serveUI: ui, verbose });
        const statusbarState =
          options.statusbar && process.platform === "darwin"
            ? launchStatusBarApp(port)
            : options.statusbar
              ? "unsupported"
              : "disabled";

        spinner.succeed(chalk.green(uiText("代理服务器已启动!")));

        console.log(formatText("  地址: {0}", chalk.cyan(baseUrl)));
        if (ui) {
          console.log(`  UI:   ${chalk.cyan(baseUrl)}`);
        }
        console.log(formatText("  代理: {0}", chalk.cyan(`${baseUrl}/proxy/*`)));
        if (statusbarState === "started") {
          console.log(formatText("  状态栏: {0}", chalk.green(uiText("已启动"))));
        } else if (verbose && statusbarState === "missing") {
          console.log(chalk.dim(uiText("  状态栏: 未找到可执行文件，已跳过")));
        }
        console.log(
          chalk.dim(
            formatText("  日志: {0}", verbose ? uiText("详细请求日志已启用") : uiText("仅显示 4xx/5xx（--verbose 查看全部请求）")),
          ),
        );

        if (verbose) {
          console.log(uiText("\n可用端点:"));
          console.log(uiText("  GET  /api/query?type=config  - 查询配置"));
          console.log(uiText("  GET  /api/query?type=logs    - 查询日志"));
          console.log(uiText("  POST /api/set                 - 修改配置"));
          console.log(uiText("  ALL  /proxy/*                 - 代理请求"));
        }

        console.log(chalk.dim(uiText("\n按 Ctrl+C 停止服务器")));


      } catch (error) {
        spinner.fail(chalk.red(uiText("启动失败")));
        console.error(error);
        process.exit(1);
      }
    });
};

function launchStatusBarApp(port: number): "started" | "missing" {
  // 先关闭已存在的 statusbar 进程，避免多实例
  try {
    execSync("killall StatusBarApp 2>/dev/null", { stdio: "ignore" });
  } catch {
    // 忽略错误（没有进程在跑时会返回非零）
  }

  const candidates = [
    // 发布包内提交的预编译二进制
    path.resolve(__dirname, "../../../app/macos-status-bar/bin/StatusBarApp"),
    // 本地 swift 构建产物（开发态回退）
    path.resolve(__dirname, "../../../app/macos-status-bar/.build/release/StatusBarApp"),
  ];

  const appPath = candidates.find((p) => fs.existsSync(p));
  if (!appPath) return "missing";

  const child = spawn(appPath, ["--port", String(port)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return "started";
}
