import { describe, expect, it } from "vitest";
import { environmentLanguage } from "../../src/core/language.js";

describe("W28: the language the environment asks for (§15)", () => {
  it.each([
    [{ LC_ALL: "zh_CN.UTF-8", LC_MESSAGES: "en_US.UTF-8", LANG: "en_US.UTF-8" }, "zh"],
    [{ LC_ALL: "C", LC_MESSAGES: "zh_CN.UTF-8", LANG: "zh_CN.UTF-8" }, "en"],
    [{ LC_ALL: "", LC_MESSAGES: "zh_TW.UTF-8", LANG: "en_US.UTF-8" }, "zh"],
    [{ LC_MESSAGES: "fr_FR.UTF-8", LANG: "zh_CN.UTF-8" }, "en"],
    [{ LC_ALL: "", LC_MESSAGES: "", LANG: "zh-Hant" }, "zh"],
    [{}, "en"],
  ])("takes the first of LC_ALL, LC_MESSAGES and LANG that is set: %o", (env, language) => {
    expect(environmentLanguage(env)).toBe(language);
  });
});
