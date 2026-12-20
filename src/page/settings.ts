import { DEEPSEEK_HARNESS_ID } from "../core/classify.js";
import {
  MAX_EXCLUDED_FOLDERS, MAX_GRACE_MS, MAX_HOPS, MAX_WATCHED_THREADS, MIN_GRACE_MS, MIN_HOPS, RECENT_SCAN_INTERVAL_MS,
} from "../core/limits.js";
import type { Settings } from "../core/model.js";
import { isPoolAvailable } from "../core/pools.js";
import { RPC_METHODS, type RpcParams, type WatchedThread } from "../core/rpc.js";
import { PAGE_ACCENTS } from "../ui/page-tokens.js";
import { createMenu, createSelect, createStepper, createSwitch } from "./components.js";
import { icon } from "./icons.js";
import { isRunning, orderRecent } from "./recent.js";
import { abbreviateHome, chainName, dateTime, folderName, h, hasOneChain, ICON_SIZE, timeHMS, tr, waitUntilText, type ViewContext } from "./view.js";

function updateSettings(ctx: ViewContext, patch: RpcParams["settings.update"]["patch"]) {
  return ctx.write(RPC_METHODS.settingsUpdate, { patch, expectSettingsRevision: ctx.snapshot.settingsRevision });
}

function card(doc: Document, title: string, description?: string, action?: HTMLElement) {
  const heading = h(doc, "div", {}, h(doc, "h3", {}, title));
  if (description) heading.append(h(doc, "p", {}, description));
  const header = h(doc, "div", { class: "rb-card-h" }, heading);
  if (action) header.append(action);
  return h(doc, "section", { class: "rb-card", "aria-label": title }, header);
}

function rowText(doc: Document, label: string, description?: string, title = label, descriptionTitle?: string) {
  const main = h(doc, "div", { class: "rb-row-main" }, h(doc, "div", { class: "rb-label rb-ellipsis", title }, label));
  if (description) main.append(h(doc, "div", { class: "rb-desc", title: descriptionTitle }, description));
  return main;
}

/** `descriptionTitle` is the hover text for what does not fit on the description's one line. */
function settingRow(doc: Document, label: string, description: string, control: HTMLElement, descriptionTitle?: string) {
  return h(doc, "div", { class: "rb-row" }, rowText(doc, label, description, label, descriptionTitle), control);
}

/** `reserveDot` keeps the second line of idle rows aligned with the rows that show a dot. */
function watchedRow(ctx: ViewContext, thread: WatchedThread, reserveDot: boolean) {
  const { doc, lang, snapshot } = ctx;
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const title = thread.title || t("未命名的对话", "Untitled conversation");
  const harness = snapshot.harnesses.find(({ id }) => id === thread.harnessId);
  const chain = snapshot.chains.find(({ id }) => id === thread.chainId);
  const source = {
    thread: t("单独指定", "Conversation override"), harness: t("按智能体", "By agent"), default: t("默认", "Default"),
  }[thread.chainSource];
  const chainTitle = chain ? chainName(chain, lang) : t("未命名的链", "Untitled chain");
  // D22 (§14): with one chain there is nothing to choose between, so the line names no chain and the row has no chain box.
  const single = hasOneChain(snapshot);
  // A conversation that is only on the exclusion list may have no known agent.
  const agentName = harness?.name ?? thread.harnessId;
  const meta = (single ? [agentName] : [agentName, `${chainTitle} (${source})`]).filter(Boolean).join(" · ");
  const agentMark = ctx.agentIcon(thread.harnessId, agentName, ICON_SIZE.text);
  const selected = Object.hasOwn(snapshot.settings.chainByThread, thread.threadId)
    ? snapshot.settings.chainByThread[thread.threadId] : undefined;
  const select = single ? undefined : createSelect(doc, {
    label: `${t("单独指定接力链", "Conversation relay chain")} · ${title}`,
    value: snapshot.chains.find(({ id }) => id === selected)?.id ?? "",
    options: [["", t("自动选链", "Automatic")], ...snapshot.chains.map((entry) => [entry.id, chainName(entry, lang)] as const)],
    focusKey: `watch-chain:${thread.threadId}`, disabled: ctx.busy,
    onChange: (value) => void ctx.write(RPC_METHODS.threadsSetChain, {
      threadId: thread.threadId, chainId: value || null, expectSettingsRevision: snapshot.settingsRevision,
    }),
  });
  const { next } = thread;
  let nextLabel = t("没有可用的步骤", "No available steps");
  let nextMark: HTMLElement | SVGElement | undefined;
  if (next.kind === "step" && next.harnessId) {
    const target = snapshot.harnesses.find(({ id }) => id === next.harnessId);
    const modelId = next.modelId ?? target?.defaultModelId;
    const model = target?.models.find(({ id }) => id === modelId);
    nextLabel = `${target?.name ?? next.harnessId} · ${model?.label ?? modelId ?? t("默认模型", "Default model")}`;
    nextMark = ctx.agentIcon(next.harnessId, target?.name ?? next.harnessId, ICON_SIZE.text, "rb-agent-icon-lead");
  } else if (next.kind === "wait" && next.retryAt !== undefined) {
    nextLabel = waitUntilText(next.retryAt, Date.now(), lang);
  }

  const menuKey = `watch-menu:${thread.threadId}`;
  const menu = createMenu(doc, {
    menuKey, open: ctx.openMenu === menuKey, setOpen: ctx.setOpenMenu, triggerFocusKey: menuKey,
    triggerLabel: `${t("更多", "More")} · ${title}`, disabled: ctx.busy,
    items: [{
      label: thread.excluded ? t("恢复接力", "Relay again") : t("不接力这个对话", "Don't relay this conversation"),
      focusKey: `watch-exclude:${thread.threadId}`,
      onSelect: () => {
        if (thread.excluded && !snapshot.settings.excludeThreads.includes(thread.threadId)) {
          ctx.notice(t("请先核对这个对话的工作文件夹和“排除的文件夹”。",
            "Check the conversation’s working folder and the excluded folders first."));
          return;
        }
        void ctx.write(RPC_METHODS.threadsExclude, {
          threadId: thread.threadId, excluded: !thread.excluded, expectSettingsRevision: snapshot.settingsRevision,
        });
      },
    }],
  });
  // Only a running conversation has a dot. The not-relayed tag stays outside the dimmed part of the row.
  const runningLabel = t("运行中", "Running");
  const dot = isRunning(thread)
    ? h(doc, "span", { class: "rb-dot ok", role: "img", "aria-label": runningLabel, title: runningLabel })
    : reserveDot ? h(doc, "span", { class: "rb-watch-gap", "aria-hidden": "true" }) : undefined;
  const main = rowText(doc, title);
  main.append(h(doc, "div", { class: "rb-desc rb-watch-meta" },
    ...(dot ? [dot] : []), ...(agentMark ? [agentMark] : []), h(doc, "span", { class: "rb-ellipsis", title: meta }, meta)));
  const row = h(doc, "div", { class: `rb-row rb-watch${thread.excluded ? " rb-watch-excluded" : ""}` }, main);
  if (thread.excluded) row.append(h(doc, "span", { class: "rb-chip" }, t("不接力", "Not relayed")));
  row.append(
    h(doc, "div", { class: "rb-watch-next" }, t("额度用完后交给", "Next on quota exhaustion"),
      h(doc, "b", { title: nextLabel }, ...(nextMark ? [nextMark] : []), nextLabel)),
    ...(select ? [select] : []), menu);
  return row;
}

function watchStatus(ctx: ViewContext) {
  const { doc, lang, snapshot } = ctx;
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const { watching } = snapshot;
  const threads = orderRecent(watching.threads);
  const interval = RECENT_SCAN_INTERVAL_MS / 1000;
  const stat = (label: string, ...parts: (Node | string)[]) => h(doc, "div", { class: "rb-stat" },
    h(doc, "div", { class: "rb-k" }, label), h(doc, "div", { class: "rb-v" }, ...parts));
  const backend = stat(t("后端", "Backend"), h(doc, "span", { class: `rb-dot ${ctx.backendTone}`, "aria-hidden": "true" }), ctx.backendStatus);
  backend.lastElementChild?.classList.add("rb-v-status");
  const status = h(doc, "section", { class: "rb-card", "aria-label": t("监视", "Monitoring") },
    h(doc, "div", { class: "rb-stats" },
      stat(t("监视中的对话", "Watched conversations"), String(watching.count)),
      stat(t("最近扫描", "Last scan"), timeHMS(watching.lastScanAt, lang), h(doc, "small", {}, t(`每 ${interval} 秒`, `Every ${interval}s`))),
      backend),
    h(doc, "h3", { class: "rb-list-h" }, t("最近的对话", "Recent conversations")),
    ...threads.map((thread) => watchedRow(ctx, thread, threads.some(isRunning))));
  if (!threads.length) status.append(h(doc, "p", { class: "rb-empty" }, t("目前没有对话。", "No conversations to show.")));
  if (watching.count > threads.length) {
    status.append(h(doc, "p", { class: "rb-card-f rb-card-f-note rb-t2" },
      t(`共 ${watching.count} 个对话，显示 ${threads.length} 个。`, `Showing ${threads.length} of ${watching.count} conversations.`)));
  }
  if (watching.atCapacity) {
    status.append(h(doc, "p", { class: "rb-card-f rb-card-f-note rb-warn-text" }, t(
      `运行中的对话多于 ${MAX_WATCHED_THREADS} 个，有的没有被监视`,
      `More than ${MAX_WATCHED_THREADS} conversations are running. Some are not being monitored.`)));
  }
  return status;
}

function numberSetting(ctx: ViewContext, key: "graceMs" | "maxHops", label: string, description: string) {
  const seconds = key === "graceMs";
  const scale = seconds ? 1000 : 1;
  const min = seconds ? MIN_GRACE_MS / scale : MIN_HOPS;
  const max = seconds ? MAX_GRACE_MS / scale : MAX_HOPS;
  const t = (zh: string, en: string) => tr(ctx.lang, zh, en);
  return settingRow(ctx.doc, label, description, createStepper(ctx.doc, {
    value: ctx.snapshot.settings[key] / scale, min, max, buttonStep: 1, inputStep: seconds ? "0.001" : "1",
    unit: seconds ? t("秒", "s") : t("次", ""), label, decLabel: t(`减少${label}`, `Decrease ${label}`),
    incLabel: t(`增加${label}`, `Increase ${label}`), focusKey: key, disabled: ctx.busy,
    onCommit: (value) => void updateSettings(ctx, { [key]: Math.round(value * scale) }),
    onInvalid: () => ctx.notice(t(`${label}应在 ${min} 至 ${max} 之间。`, `${label} must be between ${min} and ${max}.`)),
  }));
}

function toggleSetting(ctx: ViewContext, key: "glass" | "readHostLog" | "relayChildren" | "askBeforeRelay", label: string, description: string) {
  const checked = ctx.snapshot.settings[key] === true;
  return settingRow(ctx.doc, label, description, createSwitch(ctx.doc, {
    checked, disabled: ctx.busy, label, focusKey: key, onToggle: () => void updateSettings(ctx, { [key]: !checked }),
  }));
}

/** Design §6.12 and ui-v2 §7: what happens when a group chat member runs out of quota. */
function groupMembersSetting(ctx: ViewContext) {
  const { doc, snapshot } = ctx;
  const t = (zh: string, en: string) => tr(ctx.lang, zh, en);
  const label = t("群聊成员", "Group members");
  // The description fits on one line like the other rows'. The version requirement is its hover text (ui-v2 §7, §8), and
  // the select carries it too, so that a screen reader gives it as the control's description.
  const hover = t("需要 codexhost 0.34.0 或更新的版本，否则只提醒。",
    "The name and role stay the same. Needs codexhost 0.34.0 or later; otherwise you are only reminded.");
  // A backend older than the page sends no groupMembers, and the default is to take over the seat.
  const select = createSelect(doc, {
    label, title: hover, value: snapshot.settings.groupMembers === "remind" ? "remind" : "relay", focusKey: "groupMembers",
    disabled: ctx.busy,
    options: [["relay", t("接替并在群里说一声", "Take over and tell the group")], ["remind", t("只提醒我", "Only remind me")]],
    onChange: (value) => void updateSettings(ctx, { groupMembers: value as Settings["groupMembers"] }),
  });
  return settingRow(doc, label,
    t("成员额度用完时，换一个智能体坐它的位置，名字和角色不变，并在群里说一声",
      "When a member runs out of quota, another agent takes its seat and the group gets a notice."),
    select, hover);
}

function behaviorSettings(ctx: ViewContext) {
  const { doc, lang, snapshot } = ctx;
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const sleep = t("防止睡眠", "Prevent sleep");
  const keepAwake = createSelect(doc, {
    label: sleep, value: snapshot.settings.keepAwake, focusKey: "keep-awake", disabled: ctx.busy,
    options: [["off", t("关闭", "Off")], ["runs", t("接力过程进行中", "During relay runs")],
      ["watching", t("有对话在运行或正在接力时", "While conversations run or relays are active")]],
    onChange: (value) => void updateSettings(ctx, { keepAwake: value as Settings["keepAwake"] }),
  });
  const section = card(doc, t("接力行为", "Relay behavior"));
  section.append(
    toggleSetting(ctx, "askBeforeRelay", t("接力前先问我", "Ask before relaying"),
      t("打开后，每次接力前先问你：按计划，换一个，或这次不接力。你不回答就一直等，每 10 分钟提醒一次。",
        "When enabled, asks before each relay: follow the plan, choose another step, or don't relay. Waits until you answer and reminds you every 10 minutes.")),
    numberSetting(ctx, "graceMs", t("宽限时间", "Grace period"),
      t("额度用完后先等一会儿，确认不会自己恢复再接手", "Wait for recovery before handing off after quota runs out.")),
    numberSetting(ctx, "maxHops", t("最多接手几次", "Max handoffs"), t("一个任务最多换几次智能体", "How many times a task can change agents.")),
    settingRow(doc, sleep, t("电脑睡眠会打断接力", "Sleep interrupts an active relay."), keepAwake),
    toggleSetting(ctx, "readHostLog", t("读宿主日志", "Read host log"),
      t("用日志里的错误码判断 Claude Code 是否额度用完", "Use host log error codes to detect exhausted Claude Code quota.")),
    toggleSetting(ctx, "relayChildren", t("子对话也接力", "Relay child conversations"),
      t("派出去的子对话额度用完时也接着做：新会话挂在同一个父对话下，并通知父对话",
        "When a child conversation runs out of quota, continue under the same parent and notify it.")),
    groupMembersSetting(ctx));
  return section;
}

function createExcludedFolders() {
  let draft: string | undefined;
  return (ctx: ViewContext) => {
    const { doc, lang, snapshot } = ctx;
    const t = (zh: string, en: string) => tr(lang, zh, en);
    const folders = snapshot.settings.excludeFolders;
    const addLabel = t("添加文件夹", "Add folder");
    const add = h(doc, "button", {
      type: "button", class: "rb-btn rb-secondary", "data-focus": "show-folder-form", "aria-expanded": String(draft !== undefined),
      disabled: ctx.busy || draft !== undefined || folders.length >= MAX_EXCLUDED_FOLDERS,
    }, icon(doc, "plus"), addLabel);
    const section = card(doc, t("排除的文件夹", "Excluded folders"), t("这些文件夹里的对话不接力", "Conversations in these folders are excluded."), add);
    function setForm(open: boolean) {
      draft = open ? "" : undefined;
      ctx.render(open ? "excluded-folder" : "show-folder-form");
    }
    add.addEventListener("click", () => setForm(true));
    for (const [index, folder] of folders.entries()) {
      const display = abbreviateHome(folder);
      const name = folderName(folder);
      const showPath = display !== name && /^~(?:[\\/]|$)/u.test(display);
      const main = rowText(doc, name, undefined, display);
      if (showPath) main.append(h(doc, "div", { class: "rb-desc rb-ellipsis", title: display }, display));
      const remove = h(doc, "button", {
        type: "button", class: "rb-btn rb-ghost", disabled: ctx.busy,
        "aria-label": `${t("移除", "Remove")} · ${name}`, "data-focus": `remove-folder:${index}`,
      }, t("移除", "Remove"));
      remove.addEventListener("click", () => void updateSettings(ctx, { excludeFolders: folders.filter((entry) => entry !== folder) }));
      section.append(h(doc, "div", { class: "rb-row" }, icon(doc, "folder", "rb-t3"), main, remove));
    }
    if (draft === undefined) return section;
    const inputLabel = t("工作文件夹的绝对路径", "Absolute working folder path");
    const path = h(doc, "input", {
      class: "rb-input", type: "text", value: draft, required: true, disabled: ctx.busy,
      "data-focus": "excluded-folder", "aria-label": inputLabel, placeholder: inputLabel,
    });
    path.addEventListener("input", () => { draft = path.value; });
    const cancel = h(doc, "button", { type: "button", class: "rb-btn rb-ghost", disabled: ctx.busy, "data-focus": "cancel-folder" }, t("取消", "Cancel"));
    cancel.addEventListener("click", () => setForm(false));
    const form = h(doc, "form", { class: "rb-row rb-folder-form" }, path,
      h(doc, "button", { type: "submit", class: "rb-btn rb-secondary", disabled: ctx.busy, "data-focus": "add-excluded-folder" }, t("添加", "Add")), cancel);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (ctx.busy || !form.reportValidity()) return;
      if (!path.value.trim() || folders.includes(path.value) || folders.length >= MAX_EXCLUDED_FOLDERS) {
        ctx.notice(t(`请输入尚未排除的文件夹，最多可排除 ${MAX_EXCLUDED_FOLDERS} 个。`,
          `Enter a folder that isn’t already excluded. Up to ${MAX_EXCLUDED_FOLDERS} folders can be excluded.`));
        return;
      }
      void updateSettings(ctx, { excludeFolders: [...folders, path.value] }).then((status) => {
        if (status !== "ok") return;
        draft = undefined;
        ctx.render();
      });
    });
    section.append(form);
    return section;
  };
}

/**
 * D27 (§14). A pool is written by its name, and the pool of one model (`pool:model`, with the agent's id as the pool) by the agent's name
 * and the model: 「Claude Code · claude-sonnet-5-5」.
 */
function poolLabel(pool: string, harnesses: readonly { id: string; name: string }[]): string {
  for (const { id, name } of harnesses) {
    if (pool.length > id.length + 1 && pool.startsWith(`${id}:`)) return `${name} · ${pool.slice(id.length + 1)}`;
  }
  return pool;
}

function poolTable(ctx: ViewContext) {
  const { doc, lang, snapshot } = ctx;
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const section = card(doc, t("额度池", "Quota pools"),
    t("记下哪个额度用完了、什么时候恢复；恢复前链上用到它的步骤会被跳过", "Steps that use an exhausted pool are skipped until it recovers."));
  const pools = Object.entries(snapshot.pools).sort(([a], [b]) => a.localeCompare(b, lang));
  const now = Date.now();
  if (!pools.length) section.append(h(doc, "p", { class: "rb-empty" }, t("没有用完的额度池", "No exhausted quota pools")));
  for (const [pool, state] of pools) {
    const key = `clear-pool:${pool}`;
    const label = ctx.isConfirming(key, state.version) ? t("确认清除", "Confirm clear") : t("清除", "Clear");
    const clear = h(doc, "button", {
      type: "button", class: "rb-btn rb-ghost", disabled: ctx.busy, "data-focus": key,
      "aria-label": `${label} · ${pool}`,
    }, label);
    clear.addEventListener("click", () => ctx.confirm(key, () => {
      void ctx.write(RPC_METHODS.poolsClear, { pool, expectVersion: state.version });
    }, state.version));
    // A pool is recovered by the one rule that picks chain steps (design §6.4): its time has come and it is not manual-only.
    // The page then does not write a past time as "wait until" (ui-v2 §7).
    // W20 (D25, §12.2): the one mark on this pool that does not recover by itself is a used-up balance, and the backend clears it
    // when it reads a balance above 0 again, so it is not for a person to clear.
    const recovery = state.noAutoRecovery
      ? pool === DEEPSEEK_HARNESS_ID ? t("余额用完，充值后自动恢复", "Balance used up. Recovers after a top-up.") : t("只能手动清除", "Manual clear only")
      : isPoolAvailable(state, now) ? t("已恢复", "Recovered") : waitUntilText(state.retryAt, now, lang);
    const exhausted = `${t("用尽时间", "Exhausted at")} · ${dateTime(state.exhaustedAt, lang)}`;
    section.append(h(doc, "div", { class: "rb-row", title: exhausted }, rowText(doc, poolLabel(pool, snapshot.harnesses), recovery, pool),
      h(doc, "span", { class: "rb-desc rb-num" }, t(`${state.tries} 次`, `${state.tries} ${state.tries === 1 ? "failure" : "failures"}`)), clear));
  }
  return section;
}

function appearance(ctx: ViewContext) {
  const { doc, lang, snapshot } = ctx;
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const names = { cyan: t("青色", "Cyan"), blue: t("蓝色", "Blue"), ink: t("墨色", "Ink"), amber: t("琥珀色", "Amber") };
  const label = t("强调色", "Accent color");
  const group = h(doc, "div", { class: "rb-swatches", role: "radiogroup", "aria-label": label });
  const colors = Object.keys(names) as Settings["accent"][];
  for (const [index, color] of colors.entries()) {
    const current = snapshot.settings.accent === color;
    const swatch = h(doc, "button", {
      type: "button", class: "rb-sw", role: "radio", "aria-checked": String(current), "aria-label": names[color],
      title: names[color], disabled: ctx.busy, tabindex: current ? 0 : -1, "data-focus": `accent:${color}`,
    });
    swatch.style.background = `light-dark(${PAGE_ACCENTS[color].light.accent}, ${PAGE_ACCENTS[color].dark.accent})`;
    swatch.addEventListener("click", () => { if (!current) void updateSettings(ctx, { accent: color }); });
    swatch.addEventListener("keydown", (event) => {
      const next = { ArrowRight: index + 1, ArrowDown: index + 1, ArrowLeft: index - 1, ArrowUp: index - 1, Home: 0, End: colors.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const target = group.children[(next + colors.length) % colors.length] as HTMLButtonElement;
      target.focus();
      target.click();
    });
    group.append(swatch);
  }
  const section = card(doc, t("外观", "Appearance"));
  section.append(settingRow(doc, label, "", group),
    toggleSetting(ctx, "glass", t("毛玻璃", "Frosted glass"), t("卡片透出窗口背景", "Let the window background show through cards.")));
  return section;
}

function diagnostics(ctx: ViewContext) {
  const { doc, lang, snapshot: { watching } } = ctx;
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const unavailable = t("暂无", "None");
  const log = { ok: t("可读取", "Readable"), unavailable: t("读不到宿主日志", "Host log unavailable"), off: t("已关闭", "Off") }[watching.hostLog];
  const gap = watching.lastGap;
  const detail = (key: string, value: string) => h(doc, "span", {}, key, " ", h(doc, "b", {}, value));
  const readings = h(doc, "div", { class: "rb-kv" },
    detail(t("最近全目录检查", "Last full sweep"), dateTime(watching.lastSweepAt, lang)),
    detail(t("宿主日志", "Host log"), log),
    detail(t("最近的监视空窗", "Last monitoring gap"), gap ? `${dateTime(gap.from, lang)} – ${dateTime(gap.to, lang)}` : unavailable),
    detail(t("各级读取耗时", "Read latency by priority"), watching.lagMs.map((ms, i) => `${i + 1} / ${ms} ms`).join(" · ") || unavailable));
  if (watching.reconciling) readings.append(detail(t("空窗对账", "Gap reconciliation"), t("进行中", "In progress")));
  return h(doc, "div", { class: "rb-row" }, h(doc, "div", { class: "rb-row-main" },
    h(doc, "div", { class: "rb-label" }, t("诊断信息", "Diagnostics")), readings));
}

export function createSettingsView(
  renderDryRun: (ctx: ViewContext) => HTMLElement,
  renderDevOptions: (ctx: ViewContext) => HTMLElement,
): (ctx: ViewContext) => HTMLElement {
  const renderFolders = createExcludedFolders();
  let advanced: HTMLDetailsElement | undefined;
  return (ctx) => {
    const { doc, lang } = ctx;
    const t = (zh: string, en: string) => tr(lang, zh, en);
    advanced = h(doc, "details", { class: "rb-card rb-adv", open: advanced?.open },
      h(doc, "summary", { "data-focus": "advanced-toggle" }, t("高级", "Advanced"),
        h(doc, "span", { class: "rb-adv-sub" }, t("演练、诊断信息和模拟额度失败", "Dry run, diagnostics and failure simulation")), icon(doc, "chev", "rb-chev")),
      renderDryRun(ctx), diagnostics(ctx), renderDevOptions(ctx));
    return h(doc, "div", { class: "rb-settings rb-stack" },
      watchStatus(ctx), behaviorSettings(ctx), renderFolders(ctx), poolTable(ctx), appearance(ctx), advanced);
  };
}
