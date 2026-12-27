import { t as uiText, formatText } from "../../lib/messages";
import fs from "fs";
import { Command } from "commander";
import path from "path";
import chalk from "chalk";
import { readConfig, writeConfig, getActiveTarget, getChannels, addChannel, deleteChannel, setChannelActiveTarget, sanitizeConfigForExport, validateConfigImport, mergeConfig } from "../../config/store";
import { normalizeCwd } from "../../core/session";
import type { Target, Channel } from "../../interfaces";
import { v4 as uuidv4 } from "uuid";

export const configCommand = (program: Command) => {
  const config = program.command("config").description(uiText("配置管理"));

  config
    .command("list")
    .description(uiText("列出所有目标"))
    .action(() => {
      const cfg = readConfig();
      if (cfg.targets.length === 0) {
        console.log(chalk.yellow(uiText("未配置任何目标")));
        return;
      }

      console.log(chalk.bold(uiText("\n配置的目标:")));
      cfg.targets.forEach((t) => {
        const isActive =
          t.id === cfg.activeTarget ? chalk.green(uiText(" [活动]")) : "";
        console.log(`  ${t.name}${isActive}`);
        console.log(`    URL: ${t.url}`);
        console.log(`    ID:  ${t.id}`);
        if (Object.keys(t.headers).length > 0) {
          console.log(`    Headers: ${JSON.stringify(t.headers)}`);
        }
        if (Object.keys(t.bodyParams).length > 0) {
          console.log(`    BodyParams: ${JSON.stringify(t.bodyParams)}`);
        }
        console.log("");
      });
    });

  config
    .command("add")
    .description(uiText("添加新目标"))
    .requiredOption("--name <name>", uiText("目标名称"))
    .requiredOption("--url <url>", uiText("目标 URL"))
    .option("--headers <json>", uiText("额外的请求头 (JSON)"), "{}")
    .option("--body-params <json>", uiText("额外的 Body 参数 (JSON)"), "{}")
    .option("--anthropic-model <model>", uiText("接入 Claude Code 时写入的 ANTHROPIC_MODEL"))
    .action(
      (options: {
        name: string;
        url: string;
        headers: string;
        bodyParams: string;
        anthropicModel?: string;
      }) => {
        const cfg = readConfig();
        const newTarget: Target = {
          id: uuidv4(),
          name: options.name,
          url: options.url,
          headers: JSON.parse(options.headers),
          bodyParams: JSON.parse(options.bodyParams),
          anthropicModel: options.anthropicModel,
        };

        cfg.targets.push(newTarget);
        if (!cfg.activeTarget) {
          cfg.activeTarget = newTarget.id;
        }
        writeConfig(cfg);

        console.log(chalk.green(formatText("已添加目标: {0}", newTarget.name)));
        console.log(`  ID: ${newTarget.id}`);
        if (newTarget.anthropicModel) {
          console.log(`  ANTHROPIC_MODEL: ${newTarget.anthropicModel}`);
        }
      },
    );

  config
    .command("set-active")
    .description(uiText("设置活动目标"))
    .requiredOption("--name <name>", uiText("目标名称"))
    .action((options: { name: string }) => {
      const cfg = readConfig();
      const target = cfg.targets.find((t) => t.name === options.name);

      if (!target) {
        console.error(chalk.red(formatText("未找到目标: {0}", options.name)));
        process.exit(1);
      }

      cfg.activeTarget = target.id;
      writeConfig(cfg);
      console.log(chalk.green(formatText("活动目标已设置为: {0}", target.name)));
    });

  config
    .command("delete")
    .description(uiText("删除目标"))
    .requiredOption("--name <name>", uiText("目标名称"))
    .action((options: { name: string }) => {
      const cfg = readConfig();
      const target = cfg.targets.find((t) => t.name === options.name);

      if (!target) {
        console.error(chalk.red(formatText("未找到目标: {0}", options.name)));
        process.exit(1);
      }

      cfg.targets = cfg.targets.filter((t) => t.id !== target.id);
      if (cfg.activeTarget === target.id) {
        cfg.activeTarget = cfg.targets[0]?.id ?? "";
      }
      writeConfig(cfg);
      console.log(chalk.green(formatText("已删除目标: {0}", target.name)));
    });

  config
    .command("show")
    .description(uiText("显示当前配置"))
    .action(() => {
      const cfg = readConfig();
      const active = getActiveTarget();

      console.log(chalk.bold(uiText("\n当前配置:")));
      console.log(
        formatText("  活动目标: {0}", active ? chalk.green(active.name) : chalk.yellow(uiText("未设置"))),
      );
      console.log(formatText("  目标数量: {0}", cfg.targets.length));
      console.log(
        formatText("  采集原始请求体: {0}", cfg.logCollection.captureOriginalBody ? chalk.green(uiText("是")) : chalk.red(uiText("否"))),
      );
      console.log(
        formatText("  采集原始流式事件: {0}", cfg.logCollection.captureRawStreamEvents ? chalk.green(uiText("是")) : chalk.red(uiText("否"))),
      );
    });

  config
    .command("export")
    .description(uiText("导出配置为 JSON（敏感字段已脱敏）"))
    .option("-o, --output <file>", uiText("输出到文件（默认 stdout）"))
    .action((options: { output?: string }) => {
      const cfg = readConfig();
      const exported = sanitizeConfigForExport(cfg);
      const json = JSON.stringify(exported, null, 2);
      if (options.output) {
        fs.writeFileSync(options.output, json, "utf-8");
        console.log(chalk.green(formatText("配置已导出到 {0}", options.output)));
      } else {
        console.log(json);
      }
    });

  config
    .command("import")
    .description(uiText("从 JSON 文件导入配置"))
    .requiredOption("-f, --file <path>", uiText("配置文件路径"))
    .action((options: { file: string }) => {
      const raw = fs.readFileSync(path.resolve(options.file), "utf-8");
      const imported = JSON.parse(raw);
      const validationError = validateConfigImport(imported);
      if (validationError) {
        console.error(chalk.red(formatText("无效的配置格式：{0}", validationError)));
        process.exit(1);
      }
      const current = readConfig();
      const merged = mergeConfig(imported, current);
      writeConfig(merged);
      console.log(chalk.green(formatText("配置已从 {0} 导入", options.file)));
      console.log(formatText("  目标: {0} 个", merged.targets.length));
      console.log(formatText("  通道: {0} 个", merged.channels.length));
    });

  // 通道管理子命令
  const channel = config.command("channel").description(uiText("通道管理"));

  channel
    .command("list")
    .description(uiText("列出所有通道"))
    .action(() => {
      const cfg = readConfig();
      const channels = getChannels();
      if (channels.length === 0) {
        console.log(chalk.yellow(uiText("未配置任何通道")));
        return;
      }

      console.log(chalk.bold(uiText("\n配置的通道:")));
      channels.forEach((c) => {
        const activeTarget = cfg.targets.find((t) => t.id === c.activeTarget);
        console.log(`  ${c.name} (ID: ${c.id})`);
        console.log(formatText("    活动目标: {0}", activeTarget ? chalk.green(activeTarget.name) : chalk.yellow(uiText("未设置"))));
        if (c.cwdRoutes?.length) {
          console.log(uiText("    CWD 路由:"));
          c.cwdRoutes.forEach((r) => {
            const t = cfg.targets.find((t) => t.id === r.targetId);
            console.log(`      ${r.cwd} → ${t ? chalk.cyan(t.name) : chalk.yellow(uiText("未知目标"))}`);
          });
        }
        console.log("");
      });
    });

  channel
    .command("add")
    .description(uiText("添加新通道"))
    .requiredOption("--name <name>", uiText("通道名称"))
    .option("--active-target <name>", uiText("活动目标名称"))
    .action((options: { name: string; activeTarget?: string }) => {
      const cfg = readConfig();
      let activeTargetId = "";
      if (options.activeTarget) {
        const target = cfg.targets.find((t) => t.name === options.activeTarget);
        if (!target) {
          console.error(chalk.red(formatText("未找到目标: {0}", options.activeTarget)));
          process.exit(1);
        }
        activeTargetId = target.id;
      }

      const newChannel: Channel = {
        id: uuidv4(),
        name: options.name,
        activeTarget: activeTargetId,
      };

      addChannel(newChannel);
      console.log(chalk.green(formatText("已添加通道: {0}", newChannel.name)));
      console.log(`  ID: ${newChannel.id}`);
    });

  channel
    .command("set-active")
    .description(uiText("设置通道的活动目标"))
    .requiredOption("--channel <channelId>", uiText("通道 ID"))
    .requiredOption("--target <targetName>", uiText("目标名称"))
    .action((options: { channel: string; target: string }) => {
      const cfg = readConfig();
      const target = cfg.targets.find((t) => t.name === options.target);
      if (!target) {
        console.error(chalk.red(formatText("未找到目标: {0}", options.target)));
        process.exit(1);
      }

      setChannelActiveTarget(options.channel, target.id);
      console.log(chalk.green(formatText("通道 {0} 的活动目标已设置为: {1}", options.channel, target.name)));
    });

  channel
    .command("delete")
    .description(uiText("删除通道"))
    .requiredOption("--channel <channelId>", uiText("通道 ID"))
    .action((options: { channel: string }) => {
      if (options.channel === "default") {
        console.error(chalk.red(uiText("不能删除默认通道")));
        process.exit(1);
      }

      deleteChannel(options.channel);
      console.log(chalk.green(formatText("已删除通道: {0}", options.channel)));
    });

  channel
    .command("add-cwd-route")
    .description(uiText("为通道添加 CWD 路由规则"))
    .requiredOption("--channel <channelId>", uiText("通道 ID"))
    .requiredOption("--cwd <path>", uiText("项目工作目录"))
    .requiredOption("--target <targetName>", uiText("目标名称"))
    .action((options: { channel: string; cwd: string; target: string }) => {
      const cfg = readConfig();
      const ch = cfg.channels.find((c) => c.id === options.channel);
      if (!ch) {
        console.error(chalk.red(formatText("未找到通道: {0}", options.channel)));
        process.exit(1);
      }
      const target = cfg.targets.find((t) => t.name === options.target);
      if (!target) {
        console.error(chalk.red(formatText("未找到目标: {0}", options.target)));
        process.exit(1);
      }
      const cwd = normalizeCwd(path.resolve(options.cwd));
      if (!ch.cwdRoutes) ch.cwdRoutes = [];
      const existing = ch.cwdRoutes.findIndex((r) => r.cwd === cwd);
      if (existing >= 0) {
        ch.cwdRoutes[existing].targetId = target.id;
      } else {
        ch.cwdRoutes.push({ cwd, targetId: target.id });
      }
      writeConfig(cfg);
      console.log(chalk.green(formatText("已添加 CWD 路由: {0} → {1}", cwd, target.name)));
    });

  channel
    .command("remove-cwd-route")
    .description(uiText("移除通道的 CWD 路由规则"))
    .requiredOption("--channel <channelId>", uiText("通道 ID"))
    .requiredOption("--cwd <path>", uiText("项目工作目录"))
    .action((options: { channel: string; cwd: string }) => {
      const cfg = readConfig();
      const ch = cfg.channels.find((c) => c.id === options.channel);
      if (!ch) {
        console.error(chalk.red(formatText("未找到通道: {0}", options.channel)));
        process.exit(1);
      }
      if (!ch.cwdRoutes?.length) {
        console.log(chalk.yellow(uiText("该通道没有 CWD 路由规则")));
        return;
      }
      const cwd = normalizeCwd(path.resolve(options.cwd));
      const before = ch.cwdRoutes.length;
      ch.cwdRoutes = ch.cwdRoutes.filter((r) => r.cwd !== cwd);
      if (ch.cwdRoutes.length === before) {
        console.log(chalk.yellow(formatText("未找到 CWD 路由: {0}", cwd)));
        return;
      }
      writeConfig(cfg);
      console.log(chalk.green(formatText("已移除 CWD 路由: {0}", options.cwd)));
    });
};
