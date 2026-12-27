/** The CLI and background service use the process locale, independently of browser preferences. */
export function language(env = process.env): "zh-CN" | "en" {
  const tag = env.LLM_PROXY_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG;
  return !tag || /^zh(?:$|[-_.])/i.test(tag) ? "zh-CN" : "en";
}
export function tr(zh: string, en: string): string {
  return language() === "en" ? en : zh;
}
