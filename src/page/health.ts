import { HEARTBEAT_STALE_AFTER_MS, SCAN_STALE_AFTER_MS } from "../core/limits.js";
import type { RpcSuccess } from "../core/rpc.js";
import { tr, type Language } from "./view.js";

export type HealthReading = RpcSuccess["health.get"];
export type HealthTone = "ok" | "warn" | "danger";

export interface HealthSummary {
  tone: HealthTone;
  shortText: string;
  messages: string[];
}

/**
 * `issuedAt` is the local time at which the call was made that brought `reading`. The age of the heartbeat and of the last scan
 * is judged at that moment, not when the answer is handled or the page is drawn, so a reading that has not been replaced keeps
 * the verdict it got (W24, design §14).
 */
export function healthMessages(reading: HealthReading | undefined, failures: number, issuedAt: number, lang: Language): string[] {
  if (failures >= 3) return [tr(lang, "接力棒的后端没有响应", "The Relay Baton backend is not responding.")];
  if (!reading) return [];
  const status = {
    ok: "",
    loading: tr(lang, "接力棒正在加载", "Relay Baton is loading."),
    faulted: tr(lang, "接力棒已停止工作，请在插件管理里关闭再启用", "Relay Baton has stopped. Disable it in plugin management, then enable it again."),
    stateUnreadable: tr(lang,
      "状态文件读不出。接力棒不会覆盖文件，监视和起跑已停止。请升级插件，或把插件数据目录里的 state.json 改名，再关闭并启用插件，从空白状态开始。",
      "The state file could not be read. Relay Baton keeps the file and suspends monitoring and new relay starts. Update the plugin, or rename state.json in the plugin data folder, then disable and enable the plugin to start with an empty state."),
    noCredentials: tr(lang, "读不到有效的宿主凭据", "Valid host credentials could not be read."),
    credentialsRejected: tr(lang, "宿主拒绝了凭据", "The host rejected the credentials."),
    hostUnreachable: tr(lang, "连不上宿主", "The host is unreachable."),
    unsupportedDataDir: tr(lang, "宿主使用了不受支持的数据目录", "The host uses an unsupported data folder."),
  }[reading.health];
  const messages = status ? [status] : [];
  if (reading.health !== "loading" && (
    issuedAt - reading.heartbeatAt > HEARTBEAT_STALE_AFTER_MS ||
    (reading.monitoring && issuedAt - reading.lastScanAt > SCAN_STALE_AFTER_MS)
  )) messages.push(tr(lang, "监视已停", "Monitoring has stopped."));
  return messages;
}

export function healthSummary(reading: HealthReading | undefined, failures: number, issuedAt: number, lang: Language): HealthSummary {
  const messages = healthMessages(reading, failures, issuedAt, lang);
  if (failures >= 3) {
    return { tone: "danger", shortText: tr(lang, "后端无响应", "Backend unresponsive"), messages };
  }
  if (!reading) {
    return { tone: "warn", shortText: tr(lang, "正在加载", "Loading"), messages };
  }
  const byHealth: Record<HealthReading["health"], [HealthTone, string, string]> = {
    ok: ["ok", "正常", "Healthy"],
    loading: ["warn", "正在加载", "Loading"],
    faulted: ["danger", "已停止工作", "Stopped"],
    stateUnreadable: ["danger", "状态文件读不出", "State unreadable"],
    noCredentials: ["warn", "读不到凭据", "No credentials"],
    credentialsRejected: ["warn", "凭据被拒", "Credentials rejected"],
    hostUnreachable: ["warn", "连不上宿主", "Host unreachable"],
    unsupportedDataDir: ["danger", "数据目录不支持", "Unsupported data dir"],
  };
  const [tone, zh, en] = byHealth[reading.health];
  if (reading.health !== "ok") {
    return { tone, shortText: tr(lang, zh, en), messages };
  }
  if (messages.length > 0) {
    return { tone: "warn", shortText: tr(lang, "监视已停", "Monitoring stopped"), messages };
  }
  return { tone: "ok", shortText: tr(lang, zh, en), messages };
}
