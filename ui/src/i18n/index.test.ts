import { browserLocale, formatText, t } from "./index";
import { english } from "./en";

test("a saved preference wins over browser detection", () => {
  expect(browserLocale("en", "zh-CN")).toBe("en");
  expect(browserLocale("zh-CN", "en-US")).toBe("zh-CN");
  expect(browserLocale(null, "zh-Hans")).toBe("zh-CN");
  expect(browserLocale("invalid", "fr-FR")).toBe("en");
});

test("translated templates preserve placeholders and never interpolate user content twice", () => {
  for (const [key, value] of Object.entries(english)) {
    expect(value.match(/\{\d+\}/g)?.sort()).toEqual(key.match(/\{\d+\}/g)?.sort());
  }
  expect(formatText("昨天 {0}", "{1} · 测试")).toBe("昨天 {1} · 测试");
  expect(t("未翻译的输入")).toBe("未翻译的输入");
});
