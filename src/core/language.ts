import type { PackageLanguage } from "./package.js";

/**
 * §15. The language the environment asks for: the first of LC_ALL, LC_MESSAGES and LANG that is set, Chinese when it starts with `zh`.
 * It is what the backend goes by until an interface has reported its own (W28, D31).
 */
export function environmentLanguage(env: Readonly<Record<string, string | undefined>>): PackageLanguage {
  return (env.LC_ALL || env.LC_MESSAGES || env.LANG || "").startsWith("zh") ? "zh" : "en";
}
