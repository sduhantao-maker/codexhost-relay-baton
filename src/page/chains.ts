import { MAX_CHAINS, MAX_CHAIN_NAME_CODE_UNITS, MAX_PERSISTED_ID_CHARS, MAX_STEPS_PER_CHAIN } from "../core/limits.js";
import type { Chain, Step } from "../core/model.js";
import { poolName } from "../core/pools.js";
import { RPC_METHODS, type HarnessBalanceReading, type HarnessInfo } from "../core/rpc.js";
import { createDraftStore, sameChain } from "./chain-drafts.js";
import { createMenu, createSelect, createSwitch, type MenuItem } from "./components.js";
import { icon } from "./icons.js";
import { chainName, h, hasOneChain, ICON_SIZE, moneyText, timeHM, tr, type Language, type ViewContext } from "./view.js";

const permissions = new Map<string, [string, string, string, string]>([
  ["codex", ["完全访问", "Full access", "不询问、完全访问（宿主固定）", "Full access without asking (host policy)"]],
  ["claude-code", ["原生 auto", "Native auto", "以原生 auto 权限起跑", "Starts with native auto permissions"]],
  ["antigravity", ["跳过权限检查", "Skips permission checks", "起跑时跳过权限检查", "Starts with permission checks skipped"]],
  ["workbuddy", ["完全访问", "Full access", "完全访问，设不上则起跑失败", "Full access is required to start"]],
  ["deepseek-harness", ["完全访问", "Full access", "完全访问、不询问，核验不过则起跑失败", "Full access without asking, verified before start"]],
  ["pi", ["按 pi 设置", "Uses pi settings", "按 pi 自己的权限设置起跑", "Starts with pi’s permission settings"]],
]);
const detectableById = new Map([
  ["codex", true], ["claude-code", true], ["antigravity", true],
  ["workbuddy", false], ["deepseek-harness", false], ["pi", false],
]);

function quotaEvidence(harness: HarnessInfo | undefined, id: string, lang: Language) {
  const recognized = harness?.quotaDetectable ?? detectableById.get(id) ?? "unverified";
  if (recognized !== true) return recognized === false
    ? tr(lang, "认不出它额度用完", "Quota exhaustion goes unrecognized")
    : tr(lang, "额度识别未核实", "Quota detection unverified");
  if (id === "claude-code") return tr(lang, "能识别（宿主日志）", "Recognized via host log");
  if (id === "antigravity") return tr(lang, "能识别（回复文字）", "Recognized via reply text");
  return tr(lang, "能识别额度用完", "Quota exhaustion recognized");
}

/**
 * W20 (D25, §14). The relay judges this agent's quota by its balance, so its step shows the balance instead of "quota exhaustion
 * goes unrecognized": the amount, or a warning when it is used up (which the relay then skips until a top-up).
 */
function balanceChip(doc: Document, balance: HarnessBalanceReading, lang: Language): HTMLElement {
  if (balance.amount <= 0) {
    return h(doc, "span", { class: "rb-chip rb-chip-warn", title: tr(lang, "充值后自动恢复", "Recovers after a top-up.") },
      icon(doc, "alert"), tr(lang, "余额用完", "Balance used up"));
  }
  const readAt = timeHM(balance.at, lang);
  return h(doc, "span", {
    class: "rb-chip",
    title: tr(lang, `按 DeepSeek 余额判断额度，${readAt} 读到`, `Quota is judged by the DeepSeek balance, read at ${readAt}.`),
  }, `${tr(lang, "余额", "Balance")} ${moneyText(balance.amount, balance.currency)}`);
}

function currentModel(step: Step, harness: HarnessInfo | undefined) {
  return harness?.models.find((model) => model.id === (step.modelId ?? harness.defaultModelId));
}

function retainThinking(step: Step, harness: HarnessInfo | undefined): void {
  if (step.thinkingOptionId && !currentModel(step, harness)?.thinking.includes(step.thinkingOptionId)) {
    delete step.thinkingOptionId;
  }
}

function freshId(doc: Document): string {
  const bytes = doc.defaultView!.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function button(
  doc: Document, label: string, key: string, variant: string, action: () => void, disabled = false,
): HTMLButtonElement {
  const control = h(doc, "button", { type: "button", class: `rb-btn ${variant}`, "data-focus": key, disabled }, label);
  control.addEventListener("click", action);
  return control;
}

function moreMenu(ctx: ViewContext, key: string, label: string, items: MenuItem[]): HTMLElement {
  return createMenu(ctx.doc, {
    menuKey: key, open: ctx.openMenu === key, setOpen: ctx.setOpenMenu, triggerLabel: label, triggerFocusKey: key, items,
  });
}

function assignAgents(ctx: ViewContext, chain: Chain, saved: boolean, pickChain: (id: string) => void): HTMLElement {
  const { doc, lang, snapshot } = ctx;
  const { settings, chains, harnesses } = snapshot;
  const t = (zh: string, en: string) => tr(lang, zh, en);
  const { chainByHarness, defaultChainId } = settings;
  const assigned = Object.entries(chainByHarness);
  const agentName = (id: string) => harnesses.find((item) => item.id === id)?.name ?? id;
  const assign = (agent: string, chainId?: string) => {
    const next = { ...chainByHarness, [agent]: chainId ?? "" };
    if (!chainId) delete next[agent];
    void ctx.write(RPC_METHODS.settingsUpdate, { patch: { chainByHarness: next }, expectSettingsRevision: snapshot.settingsRevision });
  };
  const key = "assign-agents";
  const label = t("指定智能体", "Assign agent");
  const options = new Set([...harnesses.map((item) => item.id), ...Object.keys(chainByHarness)]);
  const menu = createMenu(doc, {
    menuKey: key, open: ctx.openMenu === key, setOpen: ctx.setOpenMenu, triggerLabel: label, triggerFocusKey: key,
    triggerVariant: "secondary", triggerIcon: "plus", triggerText: label, disabled: !saved || ctx.busy || options.size === 0,
    triggerTitle: saved ? label : t("先保存这条链，再指定智能体。", "Save this chain before assigning agents."),
    items: Array.from(options, (id) => {
      const explicit = Object.hasOwn(chainByHarness, id) ? chainByHarness[id] : undefined;
      const effective = chains.find((item) => item.id === explicit) ?? chains.find((item) => item.id === defaultChainId);
      const leading = ctx.agentIcon(id, agentName(id), ICON_SIZE.control);
      return {
        label: agentName(id), secondary: effective ? chainName(effective, lang) : t("默认链", "Default chain"),
        ...(leading ? { leading } : {}),
        focusKey: `assign-${id}`, checked: effective?.id === chain.id,
        onSelect: () => { if (explicit !== chain.id) assign(id, chain.id); },
      };
    }),
  });
  const card = h(doc, "section", { class: "rb-card" }, h(doc, "div", { class: "rb-card-h" },
    h(doc, "div", {}, h(doc, "h3", {}, t("按智能体选链", "Chains by agent")),
      h(doc, "p", {}, t("对话由哪个智能体开始，就用为它指定的链；没有指定的用默认链。",
        "Conversations use the chain assigned to their starting agent, or the default chain."))), menu));
  const isDefault = chain.id === defaultChainId;
  const tokens = h(doc, "div", { class: "rb-tokens" });
  for (const [agent, target] of assigned) {
    if (target !== chain.id) continue;
    const name = agentName(agent);
    const remove = h(doc, "button", { type: "button", disabled: ctx.busy, "data-focus": `unassign-${agent}`,
      "aria-label": t(`移除 ${name}`, `Remove ${name}`) }, icon(doc, "x"));
    remove.addEventListener("click", () => assign(agent));
    const mark = ctx.agentIcon(agent, name, ICON_SIZE.text);
    tokens.append(h(doc, "span", { class: "rb-token" }, ...(mark ? [mark] : []), name, remove));
  }
  const description = isDefault ? t("其余所有智能体都用默认链", "All remaining agents use the default chain")
    : t("还没有为智能体指定这条链。", "No agents assigned to this chain yet.");
  const row = h(doc, "div", { class: "rb-row" }, h(doc, "div", { class: "rb-row-main" },
    h(doc, "div", { class: "rb-label" }, t("用这条链的智能体", "Agents using this chain")),
    ...(isDefault || !tokens.childElementCount ? [h(doc, "div", { class: "rb-desc" }, description)] : [])), tokens);
  card.append(row);
  if (isDefault) {
    const other = h(doc, "div", { class: "rb-tokens" });
    for (const [agent, target] of assigned) {
      const linked = chains.find((item) => item.id === target);
      if (!linked || target === chain.id) continue;
      const mark = ctx.agentIcon(agent, agentName(agent), ICON_SIZE.text);
      const link = h(doc, "button", { type: "button", class: "rb-token rb-token-link", "data-focus": `assigned-to-${agent}` },
        ...(mark ? [mark] : []), `${agentName(agent)} · ${chainName(linked, lang)}`);
      link.addEventListener("click", () => pickChain(target));
      other.append(link);
    }
    if (other.childElementCount) card.append(h(doc, "div", { class: "rb-row" },
      h(doc, "span", { class: "rb-row-main rb-label" }, t("使用其他链", "Using other chains")), other));
  }
  return card;
}

/**
 * The same setting as "Ask before relaying" under Settings (`askBeforeRelay`, D17), where the chain is picked and so where a
 * person looks for it. There is only one value: both rows read it from the snapshot and write it with the same patch.
 */
function askBeforeRelay(ctx: ViewContext): HTMLElement {
  const { doc, lang, snapshot } = ctx;
  const label = tr(lang, "接力前先问我", "Ask before relaying");
  const checked = snapshot.settings.askBeforeRelay === true;
  const toggle = createSwitch(doc, {
    checked, disabled: ctx.busy, label, focusKey: "chain-ask-before-relay",
    onToggle: () => void ctx.write(RPC_METHODS.settingsUpdate, {
      patch: { askBeforeRelay: !checked }, expectSettingsRevision: snapshot.settingsRevision,
    }),
  });
  return h(doc, "section", { class: "rb-card rb-ask-setting", "aria-label": label }, h(doc, "div", { class: "rb-row" },
    h(doc, "div", { class: "rb-row-main" }, h(doc, "div", { class: "rb-label" }, label),
      h(doc, "div", { class: "rb-desc" }, tr(lang,
        "打开后，每次接力前先问你交给谁；关着就按这条链自动接。",
        "When on, you are asked who takes over before every relay. When off, relays follow this chain automatically."))),
    toggle));
}

function saveBar(
  doc: Document, lang: Language, status: string, discard: () => void,
  saveLabel: string, save: () => void, disabled: boolean, writing: boolean,
): HTMLElement {
  return h(doc, "div", { class: "rb-savebar", role: "status" },
    h(doc, "span", { class: "rb-dot warn" }), h(doc, "span", { class: "rb-grow" }, status),
    button(doc, tr(lang, "放弃", "Discard"), "discard-chain", "rb-ghost", discard, writing),
    button(doc, saveLabel, "save-chain", "rb-primary", save, disabled));
}

function forSave(chain: Chain): Chain {
  return { ...chain, name: chain.name.trim() };
}

const notReadyText = (lang: Language) =>
  tr(lang, "接力棒还没准备好，暂时不能保存", "Relay Baton is not ready. Saving is temporarily unavailable.");

export function createChainsView(doc: Document) {
  const store = createDraftStore(doc);
  const { drafts } = store;
  let selectedId = drafts.keys().next().value;
  const recovered = new Set(drafts.keys());
  let restored = recovered.size > 0;
  let verifyAfterWrite: Chain | undefined;
  let expanded: string | undefined;
  let renaming: { id: string; previous: string } | undefined;
  let reviewedId: string | undefined;
  let savedId: string | undefined;
  let savedTimer: number | undefined;
  let stopped = false;

  function showRestored(lang: Language, notice: ViewContext["notice"]): void {
    if (!restored) return;
    restored = false;
    notice(tr(lang, "上次有未保存的修改，已恢复", "Restored unsaved changes from your last visit."));
  }

  function discard(id: string, lang: Language, notice: ViewContext["notice"]): void {
    if (!store.forget(id)) notice(tr(lang, "本机草稿未能清除，重开后请核对。", "Could not clear the local draft. Check it when you reopen the page."));
  }

  function markSaved(id: string, ctx: ViewContext): void {
    discard(id, ctx.lang, ctx.notice);
    if (renaming?.id === id) renaming = undefined;
    if (reviewedId === id) reviewedId = undefined;
    savedId = id;
    doc.defaultView?.clearTimeout(savedTimer);
    savedTimer = doc.defaultView?.setTimeout(() => { savedId = undefined; ctx.render(); }, 2_000);
  }

  function renderOffline(lang: Language, notice: ViewContext["notice"], render: () => void): HTMLElement | undefined {
    const draft = (selectedId && drafts.get(selectedId)) || drafts.values().next().value;
    if (!draft) return undefined;
    showRestored(lang, notice);
    const picker = createSelect(doc, {
      label: tr(lang, "选择接力链", "Select relay chain"), value: draft.chain.id, focusKey: "select-chain",
      options: Array.from(drafts, ([id, item]) => [id, chainName(item.chain, lang)] as const),
      onChange(id) { selectedId = id; render(); },
    });
    return h(doc, "div", { class: "rb-chains" }, picker, saveBar(doc, lang, notReadyText(lang),
      () => { discard(draft.chain.id, lang, notice); render(); }, tr(lang, "保存", "Save"), () => {}, true, false));
  }

  function render(ctx: ViewContext): HTMLElement {
    const { lang, snapshot } = ctx;
    const t = (zh: string, en: string) => tr(lang, zh, en);
    const { chains, harnesses, settings, revision } = snapshot;
    if (!ctx.notReady) {
      // A save may have landed just before the page was unloaded or its response timed out.
      if (recovered.size) {
        for (const id of recovered) {
          const draft = drafts.get(id);
          if (draft && sameChain(chains.find((item) => item.id === id) ?? null, forSave(draft.chain))) {
            discard(id, lang, ctx.notice);
          }
        }
        recovered.clear();
        if (!drafts.size) {
          if (!restored) ctx.notice("");
          restored = false;
        }
      }
      if (verifyAfterWrite) {
        const id = verifyAfterWrite.id;
        const draft = drafts.get(id);
        if (draft && sameChain(forSave(draft.chain), verifyAfterWrite) &&
            sameChain(chains.find((chain) => chain.id === id) ?? null, verifyAfterWrite)) markSaved(id, ctx);
        verifyAfterWrite = undefined;
      }
    }
    showRestored(lang, ctx.notice);
    const pane = h(doc, "div", { class: "rb-chains" });
    const agentById = new Map(harnesses.map((item) => [item.id, item]));
    const choices = chains.map((chain) => drafts.get(chain.id)?.chain ?? chain);
    for (const { chain } of drafts.values()) if (!choices.some((item) => item.id === chain.id)) choices.push(chain);
    if (!choices.some((item) => item.id === selectedId)) {
      selectedId = (choices.find((item) => item.id === settings.defaultChainId) ?? choices[0])?.id;
    }
    // D22 (§14): one saved chain and no unsaved new one. Nothing is chosen between chains then, so the page leaves out what chooses.
    const newDrafts = choices.filter((item) => !chains.some((chain) => chain.id === item.id)).length;
    const single = hasOneChain(snapshot) && newDrafts === 0;
    /** Where focus goes after a change that may leave one chain: the picker, or the button that leads to more chains when there is none. */
    const startKey = (savedChains = chains.length, unsaved = newDrafts) => savedChains === 1 && unsaved === 0 ? "new-chain" : "select-chain";
    function selectChain(id: string): void {
      selectedId = id;
      expanded = undefined;
      renaming = undefined;
      reviewedId = undefined;
      ctx.render("select-chain");
    }
    const picker = createSelect(doc, {
      label: t("选择接力链", "Select relay chain"), focusKey: "select-chain",
      options: choices.map((chain) => [chain.id, chainName(chain, lang)]), value: selectedId ?? "",
      disabled: !choices.length, onChange: selectChain,
    });
    const newChain = button(doc, t("新建链", "New chain"), "new-chain", "rb-ghost", () => {
      const id = freshId(doc);
      persist({ chain: { id, name: "", steps: [], whenExhausted: "wait" }, base: null, revision });
      selectedId = id;
      expanded = undefined;
      renaming = { id, previous: "" };
      ctx.render("chain-name");
    }, ctx.busy || choices.length >= MAX_CHAINS);
    newChain.prepend(icon(doc, "plus"));
    const toolbar = h(doc, "div", { class: "rb-toolbar" }, ...(single ? [] : [picker]), newChain, h(doc, "span", { class: "rb-grow" }));
    pane.append(toolbar, askBeforeRelay(ctx));
    if (!selectedId) {
      pane.append(h(doc, "p", { class: "rb-empty" }, t("暂无接力链。", "No relay chains yet.")));
      return pane;
    }
    const id = selectedId;
    const saved = chains.find((item) => item.id === id) ?? null;
    const draft = drafts.get(id);
    // A change to another chain advances the same revision, but does not conflict with this draft.
    const baseChanged = !!draft && (revision < draft.revision || !sameChain(saved, draft.base));
    const conflict = !!draft && !ctx.notReady && baseChanged && !sameChain(saved, forSave(draft.chain));
    const showServer = conflict && !!saved && reviewedId !== id;
    const current = (showServer ? saved : draft?.chain) ?? saved!;
    const editable = !ctx.busy && !showServer;
    const isDefault = id === settings.defaultChainId;
    function persist(item: NonNullable<typeof draft>): void {
      if (!store.put(item)) ctx.notice(t("草稿暂时只能保留在本页，关闭前请保存。",
        "This draft is kept only on this page. Save it before closing."));
    }
    function edit(change: (chain: Chain) => void, focusKey?: string, inline = false): void {
      if (!editable) return;
      const item = drafts.get(id) ?? { chain: structuredClone(current), base: saved, revision };
      change(item.chain);
      if (sameChain(item.chain, item.base)) discard(id, lang, ctx.notice);
      else persist(item);
      savedId = undefined;
      if (inline) { refreshTags(); refreshBar(); }
      else ctx.render(focusKey);
    }
    const discardTo = (focus: string) => {
      discard(id, lang, ctx.notice);
      renaming = undefined;
      reviewedId = undefined;
      ctx.render(focus);
    };
    const discardCurrent = () => discardTo(startKey(chains.length, saved ? newDrafts : newDrafts - 1));
    const save = () => {
      const item = drafts.get(id);
      if (!item || ctx.busy) return;
      if (showServer) {
        reviewedId = id;
        ctx.render("save-chain");
        return;
      }
      const submit = async () => {
        const chain = forSave(item.chain);
        if (sameChain(chain, saved)) { markSaved(id, ctx); ctx.render(); return; }
        const canAdvance = revision > item.revision && sameChain(saved, item.base);
        const expectRevision = canAdvance || conflict ? revision : item.revision;
        const result = await ctx.write(RPC_METHODS.chainsSave, { chain, expectRevision });
        if (stopped) return;
        if (result === "ok") markSaved(id, ctx);
        else if (result === "changed" || result === "unchanged" || result === "stale") verifyAfterWrite = chain;
        ctx.render();
      };
      if (conflict) ctx.confirm(`replace-${id}`, () => void submit(), revision);
      else void submit();
    };

    const exhaustedLabel = t("步骤都用完时", "When all steps are used");
    toolbar.append(h(doc, "span", { class: "rb-lbl" }, exhaustedLabel),
      createSelect(doc, { label: exhaustedLabel, value: current.whenExhausted, focusKey: "chain-exhausted",
        options: [["wait", t("等额度恢复", "Wait for quota reset")], ["stop", t("停止接力", "Stop relaying")]],
        disabled: !editable, onChange: (value) => edit((chain) => { chain.whenExhausted = value === "stop" ? "stop" : "wait"; }),
      }));
    const deleteKey = `delete-chain-${id}`;
    const chainItems: MenuItem[] = [{ label: t("重命名", "Rename"), focusKey: "rename-chain", disabled: !editable,
      onSelect() { renaming = { id, previous: current.name }; ctx.render("chain-name"); } }];
    if (!isDefault && saved) chainItems.push({
      label: t("设为默认链", "Set as default"), focusKey: "set-default-chain", disabled: ctx.busy,
      onSelect: () => void ctx.write(RPC_METHODS.settingsUpdate, {
        patch: { defaultChainId: id }, expectSettingsRevision: snapshot.settingsRevision,
      }),
    });
    chainItems.push({
      label: ctx.isConfirming(deleteKey, revision) ? t("确认删除这条链", "Confirm chain deletion") : t("删除这条链", "Delete this chain"),
      focusKey: "delete-chain", keepOpen: true, danger: true, disabled: ctx.busy || !saved || isDefault,
      title: isDefault ? t("默认链不能删除。", "The default chain cannot be deleted.")
        : !saved ? t("放弃草稿即可取消新建。", "Discard the draft to cancel creating this chain.") : "",
      onSelect: () => ctx.confirm(deleteKey, () => {
        // The chain that is deleted leaves one chain less, which can leave one: then there is no picker to return to.
        ctx.setOpenMenu(undefined, startKey(chains.length - 1));
        void ctx.write(RPC_METHODS.chainsDelete, { id, expectRevision: revision }).then((result) => {
          if (result === "ok" && !stopped) discardTo(startKey(chains.length - 1));
        });
      }, revision),
    });
    toolbar.append(moreMenu(ctx, "chain-menu", t("更多链操作", "More chain actions"), chainItems));

    const agentNames = Object.entries(settings.chainByHarness).filter(([, chainId]) => chainId === id)
      .map(([agent]) => agentById.get(agent)?.name ?? agent);
    const assignedNames = agentNames.join(t("、", ", "));
    // With one chain there is no "default" among several and no other conversation that it is not used for: it is just the chain.
    const onlyChainTitle = t("接力链", "Relay chain");
    const description = single
      ? t("对话额度用完时，从它所用智能体的下一步接着往下，到最后一步后回到第 1 步。",
        "When a conversation runs out of quota, relay continues with the step after its agent’s step and wraps from the last step back to step 1.")
      : isDefault
      ? t("对话额度用完时，从它所用智能体的下一步接着往下，到最后一步后回到第 1 步；没有单独指定链的对话都用它。",
        "When a conversation runs out of quota, relay continues with the step after its agent’s step and wraps from the last step back to step 1. Conversations without their own chain use this one.")
      : agentNames.length ? t(`这些智能体的对话用它：${assignedNames}`, `Used by conversations started by ${assignedNames}.`)
      : t("还没有为智能体指定这条链。", "No agents assigned to this chain yet.");
    const heading = h(doc, "div");
    if (renaming?.id === id && !showServer) {
      const original = renaming.previous;
      const name = h(doc, "input", { class: "rb-input", value: current.name, maxlength: MAX_CHAIN_NAME_CODE_UNITS,
        placeholder: single ? onlyChainTitle : chainName({ id, name: "" }, lang), "aria-label": t("链名称", "Chain name"), "data-focus": "chain-name", disabled: !editable });
      name.addEventListener("input", () => edit((chain) => { chain.name = name.value; }, undefined, true));
      name.addEventListener("keydown", (event) => {
        if (event.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
        event.preventDefault();
        event.stopPropagation();
        renaming = undefined;
        if (event.key === "Escape") edit((chain) => { chain.name = original; }, "chain-menu");
        else ctx.render("chain-menu");
      });
      heading.append(name);
    } else heading.append(h(doc, "h3", {}, single ? current.name.trim() ? current.name : onlyChainTitle : chainName(current, lang)));
    heading.append(h(doc, "p", {}, description));
    const count = current.steps.length;
    const header = h(doc, "div", { class: "rb-card-h" }, heading, h(doc, "span", { class: "rb-chip" },
      t(`${count} 步`, `${count} ${count === 1 ? "step" : "steps"}`)));
    const board = h(doc, "ol", { class: "rb-steps" }, h(doc, "li", { class: "rb-step rb-step-start" },
      h(doc, "span", { class: "rb-node rb-node-hollow" }), h(doc, "span", { class: "rb-t2" }, t("起跑", "Origin")),
      h(doc, "span", { class: "rb-t3" }, t("当前对话", "Current conversation"))));
    const tagRows: HTMLElement[] = [];
    let expandedNote: HTMLElement | undefined;
    function refreshTags(): void {
      const steps = showServer ? current.steps : (drafts.get(id)?.chain ?? current).steps;
      const pools = new Map<string, number>();
      steps.forEach((step, index) => {
        const row = tagRows[index];
        if (!row) return;
        const harness = agentById.get(step.harnessId);
        // W18 (D23, §14): the host has said nothing about this agent yet, either since the catalog was never read or because it did not
        // answer for it. Its models are not known then, which is not the same as having none, so no model is missing from them.
        const unread = harness ? !harness.available && harness.unavailableReason === "unreachable" : snapshot.harnessesAt === 0;
        const permission = harness?.permissionNote === "unverified" ? undefined : permissions.get(step.harnessId);
        // W20 (D25): a reading of the balance is how the relay recognizes this agent's quota running out.
        const balance = harness?.balance;
        const quotaKnown = balance !== undefined || (harness?.quotaDetectable ?? detectableById.get(step.harnessId)) === true;
        const previous = pools.get(poolName(step));
        if (previous === undefined) pools.set(poolName(step), index + 1);
        const warnings: string[] = [];
        if (previous !== undefined) warnings.push(t(`与第 ${previous} 步同池`, `Shares a pool with step ${previous}`));
        if (step.modelId && !unread && !currentModel(step, harness)) warnings.push(t("模型不存在", "Model missing"));
        if (!permission) warnings.push(t("权限未核实", "Permissions unverified"));
        if (!quotaKnown) warnings.push(quotaEvidence(harness, step.harnessId, lang));
        const visible = warnings.length > 2 ? warnings.slice(0, 1) : warnings;
        row.replaceChildren(...visible.map((warning) => h(doc, "span", { class: "rb-chip rb-chip-warn" }, icon(doc, "alert"), warning)));
        if (warnings.length > 2) {
          row.append(h(doc, "span", { class: "rb-chip rb-chip-warn", title: warnings.join("\n") }, `+${warnings.length - 1}`));
        }
        if (expandedNote && step.id === expanded) {
          const details = [];
          if (permission) details.push(t(permission[2], permission[3]));
          if (balance) details.push(t("按 DeepSeek 余额判断额度", "Quota is judged by the DeepSeek balance"));
          else if (quotaKnown) details.push(quotaEvidence(harness, step.harnessId, lang));
          expandedNote.textContent = [...details, ...warnings].join(" · ");
        }
        if (!step.enabled) row.append(h(doc, "span", { class: "rb-chip rb-chip-muted" }, t("已停用", "Disabled")));
        if (balance) row.append(balanceChip(doc, balance, lang));
        // The four ways to show the agent (§14): read now, kept from an earlier read, not read yet, and unavailable as the host said.
        const notes: string[] = [];
        if (unread) notes.push(t("宿主这次没回答，下次刷新会再读", "The host did not answer this time. It will be asked again at the next refresh."));
        else {
          if (!harness?.available && harness?.unavailableReason) notes.push(harness.unavailableReason);
          if (harness?.keptFrom !== undefined) {
            const readAt = timeHM(harness.keptFrom, lang);
            notes.push(t(`宿主这次没回答，显示的是 ${readAt} 读到的结果`, `The host did not answer this time. Showing the result read at ${readAt}.`));
          }
        }
        row.append(h(doc, "span", { class: "rb-chip", title: notes.join("\n") || undefined },
          h(doc, "span", { class: unread ? "rb-dot" : harness?.available ? "rb-dot ok" : "rb-dot danger" }),
          unread ? t("未读到", "Not read yet") : harness?.available ? t("可用", "Available") : t("不可用", "Unavailable")));
      });
    }

    let dragging: number | undefined;
    const move = (from: number, to: number) => {
      if (from === to || to < 0 || to >= count) return;
      edit((chain) => { const [step] = chain.steps.splice(from, 1); chain.steps.splice(to, 0, step!); });
    };
    current.steps.forEach((step, index) => {
      const key = step.id;
      const agent = agentById.get(step.harnessId);
      const name = agent?.name ?? step.harnessId;
      const model = currentModel(step, agent);
      const perm = agent?.permissionNote === "unverified" ? undefined : permissions.get(step.harnessId);
      const shortPermission = perm ? t(perm[0], perm[1]) : t("未核实", "Unverified");
      const open = expanded === key;
      const label = (zh: string, en: string) => t(`第 ${index + 1} 步${zh}`, `Step ${index + 1} ${en}`);
      const row = h(doc, "li", {
        class: `rb-step${open ? " rb-step-open" : ""}${step.enabled ? "" : " rb-step-off"}`, "data-step-id": key,
      });
      const summary = h(doc, "button", { type: "button", class: "rb-step-summary rb-row-main", "aria-expanded": String(open),
        "aria-label": label(`，${name}`, name), "data-focus": `step-${key}` },
      h(doc, "span", { class: "rb-name" }, name),
      h(doc, "span", { class: "rb-meta" }, model?.label ?? step.modelId ?? t("默认模型", "Default model"),
        h(doc, "i", {}, "·"), step.thinkingOptionId ?? t("默认", "Default"), h(doc, "i", {}, "·"), shortPermission));
      const toggleOpen = () => { expanded = open ? undefined : key; ctx.render(`step-${key}`); };
      summary.addEventListener("click", toggleOpen);
      summary.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggleOpen(); }
      });
      row.addEventListener("click", (event) => {
        if (!(event.target as Element).closest("button, .rb-edit, .rb-menu-wrap")) toggleOpen();
      });
      const grip = h(doc, "button", { type: "button", class: "rb-grip", draggable: String(editable), disabled: !editable,
        "aria-keyshortcuts": "ArrowUp ArrowDown Home End", "aria-label": label("调序（上下箭头）", "reorder (arrow keys)"),
        "data-focus": `move-${key}` }, icon(doc, "grip"));
      function reorderKey(event: KeyboardEvent): void {
        const target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: count - 1 }[event.key];
        if (target !== undefined && editable) { event.preventDefault(); move(index, target); }
      }
      grip.addEventListener("keydown", reorderKey);
      summary.addEventListener("keydown", reorderKey);
      grip.addEventListener("dragstart", (event) => {
        dragging = index;
        if (event.dataTransfer) { event.dataTransfer.setData("text/plain", String(index)); event.dataTransfer.effectAllowed = "move"; }
      });
      grip.addEventListener("dragend", () => { dragging = undefined; });
      row.addEventListener("dragover", (event) => {
        if (dragging !== undefined) { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = "move"; }
      });
      row.addEventListener("drop", (event) => {
        if (dragging === undefined) return;
        event.preventDefault();
        const from = dragging;
        dragging = undefined;
        move(from, index);
      });
      const toggleText = step.enabled ? t("停用", "Disable") : t("启用", "Enable");
      const toggle = () => edit((chain) => { const item = chain.steps[index]!; item.enabled = !item.enabled; });
      const deleteStepKey = `delete-step-${id}-${key}`;
      const removeText = ctx.isConfirming(deleteStepKey, revision) ? t("确认删除这一步", "Confirm step deletion") : t("删除这一步", "Delete this step");
      const remove = () => ctx.confirm(deleteStepKey, () => {
        const next = current.steps[index + 1] ?? current.steps[index - 1];
        if (ctx.openMenu) ctx.setOpenMenu(undefined);
        if (expanded === key) expanded = undefined;
        edit((chain) => { chain.steps.splice(index, 1); }, next ? `step-${next.id}` : "add-step");
      }, revision);
      const menu = moreMenu(ctx, `more-${key}`, label("的更多操作", "actions"), [
        { label: t("复制这一步", "Duplicate this step"), focusKey: `copy-${key}`, disabled: !editable || count >= MAX_STEPS_PER_CHAIN,
          onSelect: () => edit((chain) => { chain.steps.splice(index + 1, 0, { ...chain.steps[index]!, id: freshId(doc) }); }) },
        { label: toggleText, focusKey: `menu-toggle-${key}`, onSelect: toggle, disabled: !editable },
        { label: t("上移", "Move up"), focusKey: `up-${key}`, onSelect: () => move(index, index - 1), disabled: !editable || index === 0 },
        { label: t("下移", "Move down"), focusKey: `down-${key}`, onSelect: () => move(index, index + 1), disabled: !editable || index === count - 1 },
        { label: removeText, focusKey: `menu-remove-${key}`, onSelect: remove, disabled: !editable, danger: true, keepOpen: true },
      ]);
      const tags = h(doc, "div", { class: "rb-tags" });
      tagRows.push(tags);
      row.append(grip, h(doc, "span", { class: "rb-node" }, String(index + 1)),
        ctx.agentAvatar(step.harnessId, name, ICON_SIZE.step, "rb-step-icon"), summary, tags, menu);
      if (open) {
        const setStep = (change: (item: Step) => void, inline = false) => edit((chain) => change(chain.steps[index]!), undefined, inline);
        const agents: [string, string][] = harnesses.map((item) => [item.id, item.name]);
        if (!agent) agents.push([step.harnessId, step.harnessId]);
        const defaultModel = agent?.models.find((item) => item.id === agent.defaultModelId);
        const models: [string, string][] = [["", defaultModel ? t(`默认 · ${defaultModel.label}`, `Default · ${defaultModel.label}`) : t("默认", "Default")]];
        for (const model of agent?.models ?? []) models.push([model.id, model.label]);
        if (step.modelId && !model) models.push([step.modelId, step.modelId]);
        const levels = new Set(model?.thinking ?? []);
        if (step.thinkingOptionId) levels.add(step.thinkingOptionId);
        const thinking: [string, string][] = [["", t("默认", "Default")], ...Array.from(levels, (id): [string, string] => [id, id])];
        const selectField = (
          kind: string, title: string, options: [string, string][], value: string, onChange: (value: string) => void,
          leading?: HTMLElement | SVGElement,
        ) => {
          const wrap = createSelect(doc, { label: title, options, value, onChange, focusKey: `${kind}-${key}`, disabled: !editable, block: true, leading });
          const fieldId = `rb-chain-field-${kind}`;
          wrap.querySelector("select")!.id = fieldId;
          return h(doc, "div", { class: "rb-field" }, h(doc, "label", { for: fieldId }, title), wrap);
        };
        const pool = h(doc, "input", { id: "rb-chain-field-pool", class: "rb-input", value: step.pool ?? "", placeholder: step.harnessId,
          maxlength: MAX_PERSISTED_ID_CHARS, "data-focus": `pool-${key}`, disabled: !editable });
        pool.addEventListener("input", () => setStep((item) => {
          if (pool.value.trim()) item.pool = pool.value.trim(); else delete item.pool;
        }, true));
        const fields = h(doc, "div", { class: "rb-grid4" },
          selectField("agent", t("智能体", "Agent"), agents, step.harnessId, (value) => setStep((item) => {
            item.harnessId = value;
            delete item.modelId;
            retainThinking(item, agentById.get(value));
          }), ctx.agentIcon(step.harnessId, name, ICON_SIZE.control)),
          selectField("model", t("模型", "Model"), models, step.modelId ?? "", (value) => setStep((item) => {
            if (value) item.modelId = value; else delete item.modelId;
            retainThinking(item, agent);
          })),
          selectField("thinking", t("思考档", "Thinking"), thinking, step.thinkingOptionId ?? "", (value) => setStep((item) => {
            if (value) item.thinkingOptionId = value; else delete item.thinkingOptionId;
          })),
          h(doc, "div", { class: "rb-field" }, h(doc, "label", { for: pool.id }, t("额度池", "Quota pool")), pool));
        expandedNote = h(doc, "span", {});
        row.append(h(doc, "div", { class: "rb-edit" }, fields, h(doc, "p", { class: "rb-note" }, icon(doc, "info"), expandedNote),
          h(doc, "div", { class: "rb-edit-actions" },
          button(doc, removeText, `remove-${key}`, "rb-ghost rb-danger-text", remove, !editable), h(doc, "span", { class: "rb-grow" }),
          button(doc, toggleText, `toggle-${key}`, "rb-secondary", toggle, !editable),
          button(doc, t("完成", "Done"), `done-${key}`, "rb-primary", toggleOpen))));
      }
      board.append(row);
    });
    refreshTags();
    const firstAgent = harnesses.find((item) => item.available) ?? harnesses[0];
    const addStep = button(doc, t("添加步骤", "Add step"), "add-step", "rb-ghost rb-accent", () => {
      if (!firstAgent) return;
      const stepId = freshId(doc);
      expanded = stepId;
      edit((chain) => { chain.steps.push({ id: stepId, harnessId: firstAgent.id, enabled: true }); }, `agent-${stepId}`);
    }, !editable || !firstAgent || count >= MAX_STEPS_PER_CHAIN);
    addStep.prepend(icon(doc, "plus"));
    const footer = h(doc, "div", { class: "rb-card-f" }, addStep);
    if (!firstAgent) footer.append(h(doc, "span", { class: "rb-t2" }, t("暂无智能体可选。", "No agents are listed yet.")));
    // Agents are assigned to saved chains, and with fewer than two there is nothing to assign them between.
    pane.append(h(doc, "div", { class: "rb-stack" }, h(doc, "section", { class: "rb-card" }, header, board, footer),
      ...(chains.length >= 2 ? [assignAgents(ctx, current, !!saved, selectChain)] : [])));

    function refreshBar(): void {
      pane.querySelector(".rb-savebar")?.remove();
      if (drafts.has(id)) {
        let status = t("有未保存的修改", "Unsaved changes");
        let label = t("保存", "Save");
        if (ctx.notReady) status = notReadyText(lang);
        else if (showServer) {
          status = t("有未保存的修改。当前显示别处保存的版本。", "Unsaved changes. Showing the version saved elsewhere.");
          label = t("查看草稿", "Review draft");
        } else if (conflict) {
          status = saved ? t("有未保存的修改。保存将覆盖别处的修改。", "Unsaved changes. Saving will replace the newer version.")
            : t("这条链已在别处删除。保存将按草稿重建。", "This chain was deleted elsewhere. Saving will recreate it from the draft.");
          if (ctx.isConfirming(`replace-${id}`, revision)) label = t("确认保存", "Confirm save");
        }
        pane.append(saveBar(doc, lang, status, discardCurrent, label, save, ctx.busy, ctx.busy && !ctx.notReady));
      } else if (savedId === id) pane.append(h(doc, "div", { class: "rb-savebar", role: "status" },
        icon(doc, "check", "rb-ok-text"), t("已保存", "Saved")));
    }
    refreshBar();
    return pane;
  }

  return { render, renderOffline, stop() { stopped = true; doc.defaultView?.clearTimeout(savedTimer); } };
}
