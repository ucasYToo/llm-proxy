import { language } from "../locale";
import { english, formatText } from "../messages";

test("CLI locale override takes precedence and response content remains untouched", () => {
  expect(language({ LANG: "en_US.UTF-8", LLM_PROXY_LANG: "zh-CN" })).toBe("zh-CN");
  expect(language({ LC_ALL: "zh_CN.UTF-8", LANG: "en" })).toBe("zh-CN");
  expect(language({ LANG: "en_GB.UTF-8" })).toBe("en");
  for (const [key, value] of Object.entries(english)) {
    expect(value.match(/\{\d+\}/g)?.sort()).toEqual(key.match(/\{\d+\}/g)?.sort());
  }
  expect(formatText("未找到目标: {0}", "{1} · 你好")).toContain("{1} · 你好");
});
