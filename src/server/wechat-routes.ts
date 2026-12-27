import type { Express } from "express";
import { tr } from "../lib/locale";
import { wechatAction, wechatStatus } from "../remote/wechat";
import { WechatError } from "../remote/wechat/protocol";
import { localDashboard, localDashboardRead } from "./local-admin";

function denied() {
  return { error: tr("请通过本机控制台配置微信。", "Configure WeChat on the local dashboard.") };
}

export function setupWechatRoutes(app: Express) {
  app.get("/api/wechat/status", (req, res) => {
    if (!localDashboardRead(req)) {
      res.status(403).json(denied());
      return;
    }
    res.set("Cache-Control", "no-store").json(wechatStatus());
  });
  for (const action of ["login", "save", "disconnect", "test"] as const) {
    app.post("/api/wechat/" + action, async (req, res) => {
      res.set("Cache-Control", "no-store");
      if (!localDashboard(req)) {
        res.status(403).json(denied());
        return;
      }
      try {
        res.json(await wechatAction(action, req.body ?? {}));
      } catch (error) {
        res.status(400).json({
          error:
            error instanceof WechatError
              ? error.message
              : tr(
                  "微信操作失败，请检查本机设置。",
                  "WeChat operation failed. Check the local settings.",
                ),
        });
      }
    });
  }
}
