import type { Request } from "express";

export function loopback(address?: string) {
  return (
    address === "::1" ||
    address === "127.0.0.1" ||
    address === "::ffff:127.0.0.1"
  );
}
// Same-origin browser GETs may omit Origin. A reverse proxy is not the
// workstation even if it forwards requests from a loopback address.
export function localDashboardRead(req: Request): boolean {
  if (
    req.headers.forwarded ||
    req.headers["x-forwarded-for"] ||
    req.headers["x-forwarded-host"] ||
    req.headers["x-real-ip"]
  )
    return false;
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  if (!loopback(req.socket.remoteAddress)) return false;
  const host = req.headers.host;
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host))
    return false;
  if (req.headers.origin === undefined) return true;
  try {
    const origin = new URL(String(req.headers.origin));
    return (
      ["http:", "https:"].includes(origin.protocol) && origin.host === host
    );
  } catch {
    return false;
  }
}

export function localDashboard(req: Request): boolean {
  return !!req.headers.origin && localDashboardRead(req);
}
