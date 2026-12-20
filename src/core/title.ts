import type { PackageLanguage } from "./package.js";
import { maskSecrets } from "./redact.js";

const MAX_ORIGINAL_TITLE_UNITS = 80;
const MAX_TASK_NAME_UNITS = 120;

function truncate(text: string, codeUnits: number): string {
  const last = text.charCodeAt(codeUnits - 1);
  const next = text.charCodeAt(codeUnits);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splitsPair ? codeUnits - 1 : codeUnits);
}

export function displayTitle(title: string, maxCodeUnits: number): string {
  return truncate(maskSecrets(title), Math.max(0, Math.floor(maxCodeUnits)));
}

export function relayTitle(language: PackageLanguage, baton: number, originalTitle: string): string {
  const prefix = language === "zh" ? `接力 ${baton} · ` : `Relay ${baton} · `;
  return truncate(prefix + displayTitle(originalTitle, MAX_ORIGINAL_TITLE_UNITS), MAX_TASK_NAME_UNITS);
}
