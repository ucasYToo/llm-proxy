import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readConfig, writeConfig } from "../config/store";
import type { WechatAccountConfig } from "../interfaces/config";
import { atomicJson, localDir, readObject } from "../lib/local-settings";
import { tr } from "../lib/locale";
import { getDb } from "../storage/db";
import { assertAllowedCwd, registerRemoteOutboundSender } from "./service";
import { localStop, outbound, receive, type Peer } from "./wechat/bridge";
import {
  cancelLogin,
  credentials,
  getUpdates,
  inbound,
  loginStep,
  sendText,
  SessionExpired,
  validId,
  WechatError,
  type Credentials,
} from "./wechat/protocol";

interface State extends Credentials {
  binding: string;
  cursor: string;
  context: string;
  expired?: boolean;
}

interface Client extends Peer {
  state: State;
  status: "connecting" | "online" | "error" | "expired";
  abort: AbortController;
}

const clients = new Map<string, Client>();
let unregister: (() => void) | undefined;

function accounts() {
  const entries = readConfig().remoteBridge?.wechat?.accounts;
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (a) =>
      validId(a?.accountId) &&
      validId(a.ownerId) &&
      typeof a.enabled === "boolean" &&
      typeof a.remote === "boolean" &&
      typeof a.notifications === "boolean" &&
      (a.defaultCwd == null || typeof a.defaultCwd === "string") &&
      (a.name == null || typeof a.name === "string"),
  );
}
const store = (list: WechatAccountConfig[]) => {
  const config = readConfig();
  writeConfig({ ...config, remoteBridge: { ...config.remoteBridge, wechat: { accounts: list } } });
};

// A private 0600 file holds everything needed to resume long polling. No bot
// credentials, cursors or conversation tokens enter config exports, logs or SSE.
type Identity = Pick<Credentials, "accountId" | "ownerId">;
function file({ accountId, ownerId }: Identity) {
  const key = createHash("sha256")
    .update(JSON.stringify([accountId, ownerId]))
    .digest("hex");
  return path.join(localDir, "wechat", key + ".json");
}

function restore(identity: Identity): State {
  const data = readObject(file(identity));
  const result = credentials(data);
  if (
    result.accountId !== identity.accountId ||
    result.ownerId !== identity.ownerId ||
    typeof data.binding !== "string" ||
    !data.binding ||
    typeof data.cursor !== "string" ||
    typeof data.context !== "string"
  )
    throw new SessionExpired();
  return {
    ...result,
    binding: data.binding,
    cursor: data.cursor,
    context: data.context,
    expired: data.expired === true,
  };
}

function close(accountId: string) {
  clients.get(accountId)?.abort.abort();
  clients.delete(accountId);
}

function expire(client: Client) {
  if (client.abort.signal.aborted) return;
  client.status = "expired";
  client.abort.abort();
  client.state.expired = true;
  client.state.context = "";
  atomicJson(file(client.state), client.state);
}

async function poll(client: Client) {
  const {
    state,
    abort: { signal },
  } = client;
  let timeout = 35_000;
  let retry = 1_000;
  while (!signal.aborted && client.settings()) {
    let wait = 250; // avoid hot loops on empty, immediate responses
    try {
      const page = await getUpdates(state, state.cursor, signal, timeout);
      if (signal.aborted || !client.settings()) return;
      client.status = "online";
      timeout = page.timeout;
      for (const raw of page.messages) {
        if (signal.aborted || !client.settings()) return;
        const msg = inbound(state, raw);
        if (!msg) continue;
        await receive(client, msg, () => {
          if (state.context === msg.context) return;
          state.context = msg.context;
          atomicJson(file(state), state);
        });
      }
      if (signal.aborted) return;
      if (page.cursor !== state.cursor) {
        atomicJson(file(state), { ...state, cursor: page.cursor });
        state.cursor = page.cursor;
      }
      retry = 1_000;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof SessionExpired) return expire(client);
      client.status = "error";
      wait = retry;
      retry = Math.min(retry * 2, 60_000);
    }
    await delay(wait, undefined, { signal, ref: false }).catch(() => {});
  }
}

function activate(account: WechatAccountConfig) {
  close(account.accountId);
  if (!account.enabled) return;
  let state: State;
  try {
    state = restore(account);
  } catch {
    // Missing or invalid private state requires a fresh QR bind. Other accounts keep working.
    return;
  }
  const abort = new AbortController();
  const client: Client = {
    abort,
    state,
    status: state.expired ? "expired" : "connecting",
    binding: state.binding,
    replies: new Map(),
    settings: () =>
      !abort.signal.aborted && !state.expired
        ? accounts().find(
            (a) => a.enabled && a.accountId === state.accountId && a.ownerId === state.ownerId,
          )
        : undefined,
    async send(text, context = state.context) {
      if (!client.settings()) throw new SessionExpired();
      if (!context)
        throw new WechatError(
          tr("请先在微信里发一条文字消息。", "Send a text message from WeChat first."),
        );
      try {
        return await sendText(state, context, text, abort.signal);
      } catch (error) {
        if (error instanceof SessionExpired) expire(client);
        throw error;
      }
    },
  };
  clients.set(account.accountId, client);
  if (!state.expired)
    void poll(client).catch(() => {
      if (!abort.signal.aborted) client.status = "error";
    });
}

export function startWechat() {
  if (unregister) return;
  unregister = registerRemoteOutboundSender(async (thread, message, kind, id) => {
    if (thread.source !== "wechat" || !thread.sourceBotId || !id) return;
    const client = clients.get(thread.sourceBotId);
    if (client) await outbound(client, thread, message, kind, id);
  });
  for (const account of accounts()) activate(account);
}

export function stopWechat() {
  cancelLogin();
  unregister?.();
  unregister = undefined;
  for (const id of clients.keys()) close(id);
}

export async function handleWechatStop(payload: Record<string, unknown>) {
  const targets = [...clients.values()].filter(
    (client) => client.state.context && client.settings()?.notifications,
  );
  if (targets.length) await localStop(targets, payload);
}

export function wechatStatus() {
  return {
    accounts: accounts().map(
      ({ accountId, ownerId, enabled, name, remote, notifications, defaultCwd }) => {
        const client = clients.get(accountId);
        const current = client?.state.ownerId === ownerId && enabled ? client : undefined;
        return {
          accountId,
          ownerId,
          enabled,
          name,
          remote,
          notifications,
          defaultCwd,
          status: enabled ? (current?.status ?? "expired") : "offline",
          canSend: !!current?.state.context && current.status !== "expired",
        };
      },
    ),
  };
}

function bind(c: Credentials) {
  const list = accounts();
  const existing = list.find((a) => a.accountId === c.accountId);
  if (existing && existing.ownerId !== c.ownerId)
    throw new WechatError(
      tr(
        "账号绑定的用户不同，请先断开原账号。",
        "Disconnect the previous owner before linking this account.",
      ),
    );
  const account: WechatAccountConfig = existing
    ? { ...existing, enabled: true }
    : {
        accountId: c.accountId,
        ownerId: c.ownerId,
        enabled: true,
        remote: false,
        notifications: false,
      };
  const state: State = { ...c, binding: randomUUID(), context: "", cursor: "" };
  atomicJson(file(c), state);
  store(existing ? list.map((a) => (a === existing ? account : a)) : [...list, account]);
  activate(account);
}

function parseSettings(account: WechatAccountConfig, input: Record<string, unknown>) {
  const { enabled, remote, notifications, name, defaultCwd } = input;
  if (
    typeof enabled !== "boolean" ||
    typeof remote !== "boolean" ||
    typeof notifications !== "boolean" ||
    (name != null && typeof name !== "string") ||
    (defaultCwd != null && typeof defaultCwd !== "string")
  )
    throw new WechatError(tr("微信设置格式无效。", "Invalid WeChat settings."));
  const bridge = readConfig().remoteBridge;
  if (enabled && remote && (!bridge?.enabled || (bridge.deliveryMode ?? "cli") !== "cli"))
    throw new WechatError(tr("请启用远程桥并选择 CLI 模式。", "Enable Remote Bridge in CLI mode."));
  let cwd = defaultCwd?.trim();
  if (enabled && remote && !cwd)
    throw new WechatError(tr("请选择默认项目。", "Choose a default project."));
  if (enabled && cwd) {
    try {
      if (!path.isAbsolute(cwd)) throw new Error();
      assertAllowedCwd(cwd);
      cwd = fs.realpathSync(cwd);
    } catch {
      throw new WechatError(
        tr("请选择已授权的项目目录。", "Choose an authorized project directory."),
      );
    }
  }
  return {
    ...account,
    enabled,
    remote,
    notifications,
    name: name?.trim().slice(0, 80),
    defaultCwd: cwd || undefined,
  };
}

export async function wechatAction(
  action: "login" | "save" | "disconnect" | "test",
  body: Record<string, unknown>,
) {
  if (action === "login") return loginStep(body, bind);
  const list = accounts();
  const account = list.find((a) => a.accountId === body.accountId && a.ownerId === body.ownerId);
  if (!account)
    throw new WechatError(tr("未找到已绑定的微信账号。", "No matching WeChat account."));
  const client = clients.get(account.accountId);
  if (action === "disconnect") {
    store(list.filter((a) => a !== account));
    close(account.accountId);
    fs.rmSync(file(account), { force: true });
    getDb()
      .prepare("DELETE FROM wechat_notices WHERE account=? AND owner=?")
      .run(account.accountId, account.ownerId);
  } else if (action === "save") {
    const next = parseSettings(account, body);
    store(list.map((a) => (a === account ? next : a)));
    if (!next.enabled || !client || client.status === "error") activate(next);
  } else {
    if (!client || !account.enabled || client.state.ownerId !== account.ownerId)
      throw new WechatError(tr("请先连接并启用微信。", "Connect and enable WeChat first."));
    await client.send(tr("Claude · 微信通知测试", "Claude · WeChat test notification"));
  }
  return { ok: true };
}
