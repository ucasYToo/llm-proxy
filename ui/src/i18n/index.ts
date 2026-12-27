import { diagnostics } from "./errors";
import { english } from "./en";

export type Locale = "zh-CN" | "en";
const preference = "claude-proxy.locale";
export function browserLocale(preferred?: string | null, language?: string): Locale {
  if (preferred === "en" || preferred === "zh-CN") return preferred;
  return !language || /^zh(?:-|$)/i.test(language) ? "zh-CN" : "en";
}

function detectLocale() {
  if (typeof window === "undefined") return browserLocale();
  let saved: string | null = null;
  try { saved = window.localStorage.getItem(preference); } catch { /* private mode */ }
  return browserLocale(new URLSearchParams(window.location.search).get("lang") || saved, window.navigator.language);
}

export const locale = detectLocale();

export function switchLanguage() {
  const next = locale === "en" ? "zh-CN" : "en";
  const url = new URL(window.location.href);
  try {
    window.localStorage.setItem(preference, next);
    url.searchParams.delete("lang");
  } catch {
    url.searchParams.set("lang", next);
  }
  window.history.replaceState(window.history.state, "", url.href);
  window.location.reload();
}

/** Translate interface copy only. Session/user data belongs in format arguments. */
export function t(zh: string, en?: string): string {
  if (locale === "zh-CN") return zh;
  return en ?? (Object.prototype.hasOwnProperty.call(english, zh) ? english[zh] : zh);
}
export function formatText(zh: string, ...values: unknown[]): string {
  return t(zh).replace(/\{(\d+)\}/g, (_, i) => String(values[Number(i)]));
}

const enErrors = new Map(Object.entries(diagnostics).map(([en, zh]) => [zh, en]));
export function errorText(message: string): string {
  if (locale === "zh-CN") {
    return Object.prototype.hasOwnProperty.call(diagnostics, message) ? diagnostics[message] : message;
  }
  return enErrors.get(message) ?? t(message);
}
