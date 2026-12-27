// Personal, self-bound accounts only. Wire format:
// https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md
import { randomBytes, randomUUID } from "node:crypto";
import { tr } from "../../lib/locale";

const origin = "https://ilinkai.weixin.qq.com";
const appVersion = require("../../../package.json").version;
const base_info = {
  channel_version: "3.0.1/llm-proxy-view-" + appVersion,
  bot_agent: "llm-proxy-view/" + appVersion,
};

export class WechatError extends Error {}
export class SessionExpired extends WechatError {
  constructor() {
    super(tr("微信授权已失效，请重新扫码。", "WeChat authorization expired. Scan again."));
  }
}
class NetworkError extends WechatError {
  constructor(readonly timedOut: boolean) {
    super(tr("无法连接微信，请稍后重试。", "WeChat is unavailable. Try again later."));
  }
}

function invalid(): never {
  throw new WechatError(tr("微信返回的数据无效。", "Invalid response from WeChat."));
}

function trustedOrigin(url: unknown) {
  if (typeof url !== "string" || !/^https:\/\/(?:[a-z0-9-]+\.)+weixin\.qq\.com\/?$/i.test(url))
    invalid();
  return new URL(url).origin;
}

export function validId(value: unknown): value is string {
  return typeof value === "string" && /^[\w.@+:=-]{1,256}$/.test(value);
}

export interface Credentials {
  accountId: string;
  ownerId: string;
  token: string;
  baseUrl: string;
}

export function credentials(row: Record<string, unknown>): Credentials {
  const { accountId, ownerId, token, baseUrl } = row;
  if (
    !validId(accountId) ||
    !validId(ownerId) ||
    typeof token !== "string" ||
    !/^[\x21-\x7e]{1,8192}$/.test(token)
  )
    invalid();
  return { accountId, ownerId, token, baseUrl: trustedOrigin(baseUrl) };
}

async function request(
  host: string,
  endpoint: string,
  signal: AbortSignal,
  timeoutMs: number,
  data?: object,
  bearer?: string,
): Promise<Record<string, unknown>> {
  const url = trustedOrigin(host) + "/ilink/bot/" + endpoint;
  const timeout = AbortSignal.timeout(timeoutMs);
  const headers: Record<string, string> = {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String(0x030001),
  };
  if (data) {
    headers["Content-Type"] = "application/json";
    headers.AuthorizationType = "ilink_bot_token";
    const uin = randomBytes(4).readUInt32BE().toString();
    headers["X-WECHAT-UIN"] = Buffer.from(uin).toString("base64");
  }
  if (bearer) headers.Authorization = "Bearer " + bearer;
  try {
    const response = await fetch(url, {
      headers,
      method: data ? "POST" : "GET",
      body: data && JSON.stringify(bearer ? { ...data, base_info } : data),
      signal: AbortSignal.any([signal, timeout]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new SessionExpired();
      throw new NetworkError(false);
    }
    // iLink uses int64 message IDs. Never dispatch with a rounded ID.
    const row = JSON.parse(await response.text(), (key, value, ctx?: { source?: string }) =>
      (key === "message_id" || key === "svr_id") &&
      typeof value === "number" &&
      !Number.isSafeInteger(value)
        ? ctx?.source
        : value,
    );
    if (!row || typeof row !== "object" || Array.isArray(row)) invalid();
    if (row.ret === -14 || row.errcode === -14) throw new SessionExpired();
    if (row.ret || row.errcode) throw new NetworkError(false);
    return row;
  } catch (error) {
    // URLs, error bodies and native fetch errors can all contain login data.
    if (error instanceof WechatError) throw error;
    throw new NetworkError(timeout.aborted);
  }
}

interface Login {
  id: string;
  abort: AbortController;
  until: number;
  code: string;
  host: string;
  pin?: string;
  polling?: boolean;
}

let login: Login | undefined;

export function cancelLogin() {
  login?.abort.abort();
  login = undefined;
}

export async function loginStep(
  body: Record<string, unknown>,
  onConfirm: (account: Credentials) => void,
) {
  if (body.action === "start") {
    cancelLogin();
    const pending: Login = {
      id: randomUUID(),
      abort: new AbortController(),
      host: origin,
      code: "",
      until: Date.now() + 5 * 60_000,
    };
    login = pending;
    const row = await request(origin, "get_bot_qrcode?bot_type=3", pending.abort.signal, 15_000, {
      local_token_list: [],
    });
    const { id } = pending;
    if (login !== pending) return { id, status: "cancelled" };
    const qr = row.qrcode_img_content;
    if (typeof qr !== "string" || !qr || typeof row.qrcode !== "string" || !row.qrcode) invalid();
    pending.code = row.qrcode;
    return { id, status: "qr", qr };
  }
  const current = login;
  const id = typeof body.id === "string" ? body.id : "";
  if (!current || id !== current.id || !current.code) return { id, status: "expired" };
  if (body.action === "cancel" || current.until <= Date.now()) {
    cancelLogin();
    return { id, status: body.action === "cancel" ? "cancelled" : "expired" };
  }
  if (body.action !== "poll" || current.polling) invalid();
  if (current.pin === "") {
    if (typeof body.pin !== "string" || !/^\d{1,16}$/.test(body.pin)) return { id, status: "pin" };
    current.pin = body.pin;
  }
  const params = new URLSearchParams({ qrcode: current.code });
  if (current.pin) params.set("verify_code", current.pin);
  current.polling = true;
  try {
    const row = await request(
      current.host,
      "get_qrcode_status?" + params,
      current.abort.signal,
      35_000,
    );
    if (login !== current) return { id, status: "cancelled" };
    if (Date.now() >= current.until) {
      cancelLogin();
      return { id, status: "expired" };
    }
    if (typeof row.status === "string" && row.status.includes("need_verifycode")) {
      current.pin = "";
      return { id, status: "pin" };
    }
    switch (row.status) {
      case "wait":
        return { id, status: "waiting" };
      case "scaned_but_redirect":
        current.host = trustedOrigin("https://" + row.redirect_host);
        return { id, status: "scanned" };
      case "scaned":
        current.pin = undefined;
        return { id, status: "scanned" };
      case "confirmed": {
        const account = credentials({
          accountId: row.ilink_bot_id,
          ownerId: row.ilink_user_id,
          token: row.bot_token,
          baseUrl: row.baseurl ?? current.host,
        });
        cancelLogin();
        onConfirm(account);
        return { id, status: "confirmed", accountId: account.accountId, ownerId: account.ownerId };
      }
      case "binded_redirect":
        cancelLogin();
        throw new WechatError(
          tr("微信已绑定，请检查现有账号。", "Already linked. Check your existing accounts."),
        );
      case "expired":
      case "verify_code_blocked":
        cancelLogin();
        return { id, status: "expired" };
      default:
        invalid();
    }
  } catch (error) {
    if (error instanceof NetworkError)
      return { id, status: login === current ? "waiting" : "cancelled" };
    throw error;
  } finally {
    current.polling = false;
  }
}

export async function getUpdates(
  c: Credentials,
  cursor: string,
  signal: AbortSignal,
  timeout: number,
) {
  try {
    const row = await request(
      c.baseUrl,
      "getupdates",
      signal,
      timeout,
      { get_updates_buf: cursor },
      c.token,
    );
    const next = row.get_updates_buf;
    const interval = row.longpolling_timeout_ms;
    if (row.msgs != null && !Array.isArray(row.msgs)) invalid();
    return {
      messages: (row.msgs ?? []) as unknown[],
      cursor: typeof next === "string" && next ? next : cursor,
      timeout:
        typeof interval === "number" && Number.isSafeInteger(interval) && interval > 0
          ? Math.min(120_000, interval + 5_000)
          : timeout,
    };
  } catch (error) {
    if (error instanceof NetworkError && error.timedOut) return { messages: [], cursor, timeout };
    throw error;
  }
}

function messageId(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return validId(value) && value !== "0" ? value : undefined;
}

// iLink's text limit is 4000. Reserve room for a reply marker on each part
// and never split a UTF-16 surrogate pair.
export function* textParts(text: string) {
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + 3800, text.length);
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    const part = text.slice(start, end);
    if (part.trim()) yield part;
    start = end;
  }
}

export async function sendText(c: Credentials, context: string, text: string, signal: AbortSignal) {
  if (!context || !text.trim()) invalid();
  const sent = await request(
    c.baseUrl,
    "sendmessage",
    signal,
    15_000,
    {
      msg: {
        from_user_id: "",
        to_user_id: c.ownerId,
        client_id: randomUUID(),
        message_type: 2,
        message_state: 2,
        context_token: context,
        item_list: [{ type: 1, text_item: { text } }],
      },
    },
    c.token,
  );
  return messageId(sent.message_id);
}

export interface Incoming {
  id: string;
  text: string;
  context: string;
  quote?: string;
  replyTo?: string;
}

export function inbound(c: Credentials, raw: unknown): Incoming | undefined {
  if (!raw || typeof raw !== "object") return;
  const msg = raw as Record<string, unknown>;
  if (
    msg.message_type !== 1 ||
    msg.from_user_id !== c.ownerId ||
    msg.group_id ||
    msg.delete_time_ms ||
    (msg.to_user_id && msg.to_user_id !== c.accountId) ||
    (msg.message_state != null && msg.message_state !== 2) ||
    typeof msg.context_token !== "string" ||
    !msg.context_token ||
    !Array.isArray(msg.item_list) ||
    msg.item_list.length !== 1
  )
    return;
  const item = msg.item_list[0];
  if (item?.type !== 1 || item.is_completed === false || typeof item.text_item?.text !== "string")
    return;
  const text = item.text_item.text.trim();
  const id =
    messageId(msg.message_id) ?? (validId(msg.client_id) ? "client:" + msg.client_id : undefined);
  if (!text || !id) return;
  const ref = item.ref_msg;
  const quote = ref?.message_item?.text_item?.text ?? ref?.title;
  return {
    id,
    text,
    context: msg.context_token,
    // A quote with missing data must not fall through to an unrelated thread.
    quote: ref == null ? undefined : typeof quote === "string" ? quote : "",
    replyTo: messageId(ref?.svr_id),
  };
}
