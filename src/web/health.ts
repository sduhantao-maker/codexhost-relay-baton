import { HEALTH_POLL_INTERVAL_MS, HEARTBEAT_STALE_AFTER_MS, SCAN_STALE_AFTER_MS } from "../core/limits.js";
import { RPC_METHODS } from "../core/rpc.js";
import type { Health, RpcSuccess } from "../core/rpc.js";
import type { WebApi } from "../host/types.js";
import { DARK, LIGHT, SANS } from "../ui/tokens.js";

type HealthReading = RpcSuccess[typeof RPC_METHODS.healthGet];
type Notice = Exclude<Health, "ok"> | "stopped" | "unresponsive";

const messages: Record<Notice, { en: string; zh: string }> = {
  loading: { en: "Relay Baton is loading its state.", zh: "接力棒正在读取状态。" },
  faulted: {
    en: "Relay Baton has stopped working. Disable and re-enable it in plugin management.",
    zh: "接力棒已停止工作，请在插件管理里关闭再启用。",
  },
  stateUnreadable: {
    en: "Relay Baton couldn't read its state file. Upgrade the plugin, or rename state.json in the plugin data folder and disable and re-enable the plugin to start with an empty state.",
    zh: "接力棒的状态文件读不出。请升级插件，或将插件数据目录里的 state.json 改名，再关闭并启用插件，从空白状态开始。",
  },
  noCredentials: { en: "Relay Baton couldn't find usable host credentials.", zh: "接力棒未找到可用的宿主凭据。" },
  credentialsRejected: { en: "The host rejected Relay Baton's credentials.", zh: "宿主拒绝了接力棒的凭据。" },
  hostUnreachable: { en: "Relay Baton couldn't reach the host.", zh: "接力棒连不上宿主。" },
  unsupportedDataDir: { en: "Relay Baton requires the default host data folder.", zh: "接力棒只支持默认的宿主数据目录。" },
  stopped: { en: "Relay Baton monitoring has stopped.", zh: "接力棒监视已停。" },
  unresponsive: { en: "Relay Baton's backend is not responding.", zh: "接力棒的后端没有响应。" },
};

function readHealth(response: unknown): HealthReading | undefined {
  if (!response || typeof response !== "object" || !("ok" in response)) return;
  const value = response.ok;
  if (!value || typeof value !== "object") return;
  const { health, heartbeatAt, lastScanAt, monitoring } = value as Partial<Record<keyof HealthReading, unknown>>;
  if (typeof health !== "string" || !(
    health === "ok" || (Object.hasOwn(messages, health) && health !== "stopped" && health !== "unresponsive")
  )) return;
  if (typeof monitoring !== "boolean" ||
      typeof heartbeatAt !== "number" || !Number.isFinite(heartbeatAt) || heartbeatAt < 0 ||
      typeof lastScanAt !== "number" || !Number.isFinite(lastScanAt) || lastScanAt < 0) return;
  return { health: health as Health, heartbeatAt, lastScanAt, monitoring };
}

/**
 * W24 (design §14): a reading is aged at the local time its call was made (`issuedAt`), never at the time its answer is handled
 * or the notice is drawn. The backend answers after the call is made, so the age falls short of the true one by a round trip at
 * most, and a backend that has really stopped is still told. A call that is rejected, brings no reading or has no answer yet
 * leaves the verdict of the last reading as it was.
 */
function noticeFor(reading: HealthReading | undefined, issuedAt: number, rejected: number): Notice | undefined {
  if (rejected >= 3) return "unresponsive";
  if (!reading) return;
  if (reading.health !== "ok") return reading.health;
  if (issuedAt - reading.heartbeatAt > HEARTBEAT_STALE_AFTER_MS ||
      (reading.monitoring && issuedAt - reading.lastScanAt > SCAN_STALE_AFTER_MS)) {
    return "stopped";
  }
}

export function installHealth(
  api: Pick<WebApi, "backend">,
  doc: Document,
  mount: (region: HTMLElement) => (() => void) | undefined,
): () => void {
  const view = doc.defaultView;
  if (!view) return () => {};

  const root = doc.documentElement;
  const region = doc.createElement("div");
  region.setAttribute("data-relay-baton-health", "");
  region.setAttribute("role", "status");
  Object.assign(region.style, {
    position: "fixed",
    insetBlockEnd: "1rem",
    insetInlineEnd: "1rem",
    zIndex: "1000",
    pointerEvents: "none",
    maxWidth: "min(32rem, calc(100% - 2rem))",
  });
  const unmount = mount(region);
  if (!unmount) return () => {};

  const hint = doc.createElement("div");
  Object.assign(hint.style, {
    fontFamily: SANS,
    fontSize: "0.875rem",
    lineHeight: "1.45",
    padding: "0.5rem 0.75rem",
    border: "1px solid",
    borderRadius: "6px",
    overflowWrap: "anywhere",
  });

  let latest: HealthReading | undefined;
  let latestIssuedAt = 0;
  let rejected = 0;
  let pending = false;
  let disposed = false;
  let timer: number | undefined;

  function render(): void {
    const notice = noticeFor(latest, latestIssuedAt, rejected);
    if (!notice) {
      hint.remove();
      return;
    }

    const scheme = `${root.dataset.colorScheme ?? ""} ${root.dataset.theme ?? ""} ${root.style.colorScheme ?? ""} ${root.className}`;
    const dark = /\bdark\b/u.test(scheme) ||
      (!/\blight\b/u.test(scheme) && view?.matchMedia?.("(prefers-color-scheme: dark)").matches);
    const tokens = dark ? DARK : LIGHT;
    const danger = notice === "faulted" || notice === "stateUnreadable" || notice === "unresponsive";
    Object.assign(hint.style, {
      color: tokens.fg,
      backgroundColor: tokens.surface,
      borderColor: tokens.line,
      borderInlineStartColor: danger ? tokens.danger : tokens.warn,
      boxShadow: tokens.shadow,
    });
    const zh = /^zh(?:-|$)/iu.test(root.lang || view?.navigator.language || "");
    hint.lang = zh ? "zh-CN" : "en";
    const message = messages[notice][zh ? "zh" : "en"];
    if (hint.textContent !== message) hint.textContent = message;
    if (!hint.isConnected) region.append(hint);
  }

  async function poll(): Promise<void> {
    if (disposed || pending || doc.visibilityState !== "visible") return;
    pending = true;
    try {
      const issuedAt = Date.now();
      const response = await api.backend.invoke(RPC_METHODS.healthGet);
      if (disposed) return;
      rejected = 0;
      const reading = readHealth(response);
      if (reading) {
        latest = reading;
        latestIssuedAt = issuedAt;
      }
    } catch {
      if (disposed) return;
      rejected++;
    } finally {
      pending = false;
    }
    render();
  }

  function onVisibility(): void {
    view?.clearInterval(timer);
    timer = undefined;
    if (doc.visibilityState !== "visible") return;
    void poll();
    timer = view?.setInterval(poll, HEALTH_POLL_INTERVAL_MS);
  }

  doc.addEventListener("visibilitychange", onVisibility);
  onVisibility();

  return () => {
    disposed = true;
    doc.removeEventListener("visibilitychange", onVisibility);
    view.clearInterval(timer);
    region.remove();
    unmount();
  };
}
