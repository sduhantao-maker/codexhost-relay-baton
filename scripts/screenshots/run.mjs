// Draw the real page with a fictional backend in a fresh, offline Chrome profile.
// Pass scene name fragments to capture a subset. Set CHROME to override the executable path.
// Set SCREENSHOT_DIR to write the images elsewhere (relative to the repository root), for example an ignored folder,
// instead of over the reviewed set in docs/.
// Pass --market to draw only the four pictures of the market listing, into assets/screenshots/ (the files the manifest names).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../..", import.meta.url));
const args = process.argv.slice(2);
const marketOnly = args.includes("--market");
const filters = args.filter((arg) => arg !== "--market");
const output = process.env.SCREENSHOT_DIR
  ? resolve(root, process.env.SCREENSHOT_DIR)
  : marketOnly ? join(root, "assets", "screenshots") : join(root, "docs", "reviews", "w4-ui-v2-screenshots");
const scenes = [
  { name: "01-chains-dark", tab: "chains", scheme: "dark", edit: true, dirty: true },
  { name: "02-chains-light", tab: "chains", scheme: "light", edit: true },
  { name: "03-chains-720", tab: "chains", scheme: "dark", edit: true, width: 720 },
  { name: "04-records-dark", tab: "records", scheme: "dark" },
  { name: "05-settings-dark", tab: "settings", scheme: "dark" },
  { name: "06-settings-light-solid", tab: "settings", scheme: "light", solid: true },
  { name: "07-settings-en-dark", tab: "settings", scheme: "dark", locale: "en" },
  { name: "08-enable-dialog", tab: "chains", scheme: "dark", confirmation: true },
  // W17 part 2 (D22): a person with one chain sees no chain picker, no agent assignment and no chain names.
  { name: "09-chains-single-dark", tab: "chains", scheme: "dark", single: true },
  { name: "10-settings-single-dark", tab: "settings", scheme: "dark", single: true },
  // W18 (D23): the host did not answer for two agents, one shown from its last answer and one not read yet.
  { name: "11-chains-unanswered-dark", tab: "chains", scheme: "dark", unanswered: true },
  // W20 (D25): the backend read DeepSeek's balance. Above 0 the step shows it; used up the step carries a warning.
  { name: "12-chains-balance-dark", tab: "chains", scheme: "dark", balance: "funded" },
  { name: "13-chains-balance-spent-dark", tab: "chains", scheme: "dark", balance: "spent" },
  // W22 (D27): the question that asks where to relay. The records page with "Custom…" open, the floating card of a simulated failure,
  // and the settings page with the pool of one rate limited model. Then the card with "Custom…" open in light, and on a phone.
  { name: "14-records-ask-custom-dark", tab: "records", scheme: "dark", ask: "custom" },
  { name: "15-card-simulated-dark", tab: "card", card: "simulated", scheme: "dark", width: 460 },
  { name: "16-settings-model-pool-dark", tab: "settings", scheme: "dark", modelPool: true },
  { name: "17-records-ask-custom-light", tab: "records", scheme: "light", ask: "custom" },
  { name: "18-card-custom-light", tab: "card", card: "custom", scheme: "light", width: 460 },
  { name: "19-card-custom-phone-dark", tab: "card", card: "custom", scheme: "dark", width: 390 },
  // W23 (D28): the four pictures of the market listing, the file names being their scene names. Two in Chinese and two in English, in
  // both schemes, alternating: the chain page (one chain, as a new user sees it), the confirmation card with "Choose another" open, the records
  // page and the settings page. Drawn from the same fictional data as every scene above.
  { name: "chains-zh-dark", market: true, tab: "chains", scheme: "dark", single: true },
  { name: "ask-en-light", market: true, tab: "card", card: "choices", scheme: "light", locale: "en", width: 460 },
  { name: "records-zh-light", market: true, tab: "records", scheme: "light" },
  { name: "settings-en-dark", market: true, tab: "settings", scheme: "dark", locale: "en" },
].map((scene) => ({ locale: "zh-CN", width: 1180, ...scene }));
const selected = scenes.filter(({ name, market }) => (!marketOnly || market) && (!filters.length || filters.some((part) => name.includes(part))));
assert(selected.length, "No screenshot scene matches the requested name");

const executable = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((candidate) => candidate && existsSync(candidate));
assert(executable, "Chrome or Chromium was not found. Set CHROME to its executable.");

const { outputFiles: [bundle] } = await build({
  absWorkingDir: root,
  entryPoints: ["scripts/screenshots/harness.ts"],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2022",
});
assert(bundle, "esbuild did not emit the screenshot harness");
const script = bundle.text.replace(/<\/script/giu, "<\\/script");

// W17: the icons of the fictional agents are the reference icons in the repository (docs/design/icon/agents/all). A bitmap or an
// svg file is shown as a data URL, as the host gives it. pi is a vector that follows the text color, which is how CodexHost shows
// it: dark on a light page and white on a dark one.
const iconFolder = join(root, "docs", "design", "icon", "agents", "all");
// D28: the public repository has no docs/ folder, and with it no reference icons of other products. The pictures it holds were drawn with them.
assert(existsSync(iconFolder), "The reference agent icons (docs/design/icon/agents/all) are not in this checkout. The pictures in assets/screenshots/ were drawn with them and are committed as they are.");
const fileIcon = async (file, mime) => ({ icon: `data:${mime};base64,${(await readFile(join(iconFolder, file))).toString("base64")}` });
async function piVector() {
  const svg = await readFile(join(iconFolder, "pi.svg"), "utf8");
  const paths = [...svg.matchAll(/<path\b([^>]*)\/>/gu)].map(([, attributes]) => {
    const fillRule = /\bfill-rule="(evenodd|nonzero)"/u.exec(attributes)?.[1];
    return { d: /\bd="([^"]*)"/u.exec(attributes)[1], ...(fillRule ? { fillRule } : {}) };
  });
  return { iconStyle: { vector: { viewBox: /\bviewBox="([^"]+)"/u.exec(svg)[1], color: "currentColor", paths } } };
}
const demoIcons = {
  codex: await fileIcon("codex.png", "image/png"),
  "claude-code": await fileIcon("claude-code.svg", "image/svg+xml"),
  antigravity: await fileIcon("antigravity.svg", "image/svg+xml"),
  "deepseek-harness": await fileIcon("deepseek-harness.svg", "image/svg+xml"),
  workbuddy: await fileIcon("workbuddy.svg", "image/svg+xml"),
  pi: await piVector(),
};

// The backdrop belongs to the fictional host. The capture rectangle is the plugin root.
const scenePage = (scene) => `<!doctype html>
<html lang="${scene.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<style>
body{margin:0;min-height:100vh;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;
-webkit-font-smoothing:antialiased;background:${scene.solid ? "#f3f3f5" : scene.scheme === "dark"
  ? "radial-gradient(ellipse at 32% 42%,#526f88,transparent 65%),linear-gradient(#1b2d48,#2a4c69 47%,#615540 75%,#332c23)"
  : "radial-gradient(ellipse at 32% 42%,#e4ebf0,transparent 65%),linear-gradient(#aec6dc,#d1e0ec 47%,#e6dcc6 75%,#c8b99c)"}}
${scene.confirmation ? "#demo > div{min-height:100vh;box-sizing:border-box}" : ""}
</style></head><body><main id="demo"></main><script>window.__demoScene=${JSON.stringify(scene)};
window.__demoIcons=${JSON.stringify(demoIcons)};
${script}</script></body></html>`;

function debugUrl(chrome) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome did not start the debugging session")), 15_000);
    const finish = (done, value) => {
      clearTimeout(timer);
      done(value);
    };
    chrome.once("error", (error) => finish(reject, error));
    chrome.once("exit", (code) => finish(reject, new Error(`Chrome exited before connecting (${code})`)));
    let stderr = "";
    chrome.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/u.exec(stderr);
      if (match) finish(resolve, match[1]);
    });
  });
}

async function connect(url) {
  const socket = new WebSocket(url);
  let messageId = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const response = JSON.parse(event.data);
    const waiting = pending.get(response.id);
    if (!waiting) return;
    pending.delete(response.id);
    const { resolve, reject } = waiting;
    if (response.error) reject(new Error(response.error.message));
    else resolve(response.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Chrome's debugging socket could not be opened")), { once: true });
  });
  return {
    close: () => socket.close(),
    send(method, params = {}, sessionId) {
      const id = ++messageId;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} did not respond`));
        }, 12_000);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timeout); resolve(value); },
          reject: (error) => { clearTimeout(timeout); reject(error); },
        });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
  };
}

async function until(evaluate, expression, label) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await evaluate(expression);
    if (value) return value;
    await pause(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function press(send, key) {
  const virtualKeyCode = { Tab: 9, Enter: 13, ArrowRight: 39, ArrowDown: 40 }[key];
  const event = { key, code: key, windowsVirtualKeyCode: virtualKeyCode };
  const down = key === "Enter" ? { type: "keyDown", text: "\r", unmodifiedText: "\r" } : { type: "rawKeyDown" };
  await send("Input.dispatchKeyEvent", { ...event, ...down });
  await send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
}

const focus = (evaluate, selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
const click = (evaluate, selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const shell = ".relay-baton-page";
const enable = '[data-focus="enable-relay"]';
const tab = (name) => `document.querySelector('[role="tab"][aria-selected="true"]').dataset.tab === '${name}'`;

async function prepare(scene, send, evaluate) {
  await until(evaluate, "document.querySelector('[data-step-id]') !== null", "fictional snapshot");
  await until(evaluate, 'document.querySelector(".rb-agent-icon") !== null', "agent icons");
  if (scene.tab === "chains") {
    // W17: every step shows its agent's own icon, with no frame. The one agent without an icon keeps its lettered square.
    const narrow = scene.width <= 720;
    // The narrow scene swaps Codex for the fictional agent that has no icon, named "示例智能体" or "Example harness".
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".rb-step > .rb-avatar"), el => el.textContent)`),
      narrow ? [scene.locale === "en" ? "E" : "示"] : []);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".rb-step > .rb-agent-icon"), el => el.dataset.agentIcon)`),
      narrow ? ["claude-code", "antigravity", "pi", "deepseek-harness", "workbuddy"]
        : ["claude-code", "antigravity", "pi", "codex", "deepseek-harness", "workbuddy"]);
    // pi is a vector that follows the text color.
    const [fill, color] = await evaluate(`(() => { const style = getComputedStyle(document.querySelector('svg.rb-agent-icon[data-agent-icon="pi"]')); return [style.fill, style.color]; })()`);
    assert.equal(fill, color, "the vector icon follows the text color");
    // W17: the "ask before relaying" switch sits between the toolbar and the cards, and shares the setting with the settings page.
    assert(await evaluate(`(() => { const toggle = document.querySelector('[data-focus="chain-ask-before-relay"]');
      const card = toggle.closest(".rb-card"); return card.previousElementSibling.classList.contains("rb-toolbar") && card.nextElementSibling.classList.contains("rb-stack"); })()`),
    "the ask-before-relay switch is between the toolbar and the chain cards");
    // W17 part 2 (D22): with one chain there is no picker and no agent assignment, and the chain is called "Relay chain".
    // The chain's own controls stay: the way to a second chain, what happens when the steps run out, and the chain's menu.
    assert.equal(await evaluate('document.querySelector(\'[data-focus="select-chain"]\') !== null'), !scene.single, "the chain picker");
    assert.equal(await evaluate('document.querySelector(\'[data-focus="assign-agents"]\') !== null'), !scene.single, "the agent assignment");
    for (const key of ["new-chain", "chain-exhausted", "chain-menu"]) {
      assert.equal(await evaluate(`document.querySelector('[data-focus="${key}"]') !== null`), true, key);
    }
    // W18 (D23): the status of an agent is the last chip of its step. Read at the last refresh it is green "可用" with nothing to hover over;
    // kept from an earlier answer it looks the same and says so when hovered; not read yet it is grey and calls no model missing.
    const statusOf = (step) => evaluate(`(() => { const chip = document.querySelector('[data-step-id="${step}"] .rb-tags').lastElementChild;
      return { text: chip.textContent, title: chip.title, dot: chip.querySelector(".rb-dot").className, color: getComputedStyle(chip.querySelector(".rb-dot")).backgroundColor,
        warnings: Array.from(document.querySelectorAll('[data-step-id="${step}"] .rb-chip-warn'), el => el.title || el.textContent).join("|") }; })()`);
    const say = (zh, en) => scene.locale === "en" ? en : zh;
    const fresh = await statusOf("step-neon");
    assert.deepEqual([fresh.text, fresh.title, fresh.dot], [say("可用", "Available"), "", "rb-dot ok"], "an agent read at the last refresh");
    const keptStatus = await statusOf("step-reason");
    const unreadStatus = await statusOf("step-buddy");
    if (scene.unanswered) {
      assert.deepEqual([keptStatus.text, keptStatus.title, keptStatus.dot], [say("可用", "Available"),
        say("宿主这次没回答，显示的是 16:34 读到的结果", "The host did not answer this time. Showing the result read at 16:34."), "rb-dot ok"],
      "an agent kept from its last answer");
      assert.deepEqual([unreadStatus.text, unreadStatus.title, unreadStatus.dot], [say("未读到", "Not read yet"),
        say("宿主这次没回答，下次刷新会再读", "The host did not answer this time. It will be asked again at the next refresh."), "rb-dot"], "an agent not read yet");
      assert.notEqual(unreadStatus.color, fresh.color, "the grey dot is not the green one");
      assert(!unreadStatus.warnings.includes(say("模型不存在", "Model missing")), `no model is missing from an agent that was not read: ${unreadStatus.warnings}`);
    } else {
      assert.deepEqual([keptStatus.text, keptStatus.title, unreadStatus.text, unreadStatus.title],
        [say("可用", "Available"), "", say("可用", "Available"), ""], "no agent without an answer in the ordinary scenes");
    }
    // W20 (D25): DeepSeek's step. Without a reading its quota goes unrecognized, as it always did. With one it shows the balance (above 0,
    // not a warning) or a warning that the balance is used up, and says no more that it is unrecognized. The status chip stays last.
    const deepseekChips = await evaluate(`Array.from(document.querySelectorAll('[data-step-id="step-reason"] .rb-tags > .rb-chip'),
      chip => ({ text: chip.textContent, title: chip.title, warn: chip.classList.contains("rb-chip-warn"), color: getComputedStyle(chip).color }))`);
    const unrecognized = say("认不出它额度用完", "Quota exhaustion goes unrecognized");
    if (scene.balance === "funded") {
      assert.deepEqual(deepseekChips.map(({ text, title, warn }) => [text, title, warn]), [
        [say("余额 ¥12.34", "Balance ¥12.34"), say("按 DeepSeek 余额判断额度，16:34 读到", "Quota is judged by the DeepSeek balance, read at 16:34."), false],
        [say("可用", "Available"), "", false],
      ], "DeepSeek's step with a balance above 0");
    } else if (scene.balance === "spent") {
      assert.deepEqual(deepseekChips.map(({ text, title, warn }) => [text, title, warn]), [
        [say("余额用完", "Balance used up"), say("充值后自动恢复", "Recovers after a top-up."), true],
        [say("可用", "Available"), "", false],
      ], "DeepSeek's step with the balance used up");
      assert.notEqual(deepseekChips[0].color, deepseekChips[1].color, "the warning is not drawn like the status chip");
    } else {
      assert.deepEqual(deepseekChips.map(({ text, warn }) => [text, warn]), [[unrecognized, true], [say("可用", "Available"), false]],
        "DeepSeek's step without a reading");
    }
    const [title, description] = await evaluate('[document.querySelector(".rb-card-h h3").textContent, document.querySelector(".rb-card-h p").textContent]');
    if (scene.single) {
      assert.equal(title, scene.locale === "en" ? "Relay chain" : "接力链");
      assert(!/没有单独指定链|without their own chain/u.test(description), `the description of the one chain: ${description}`);
    } else {
      assert.equal(title, scene.locale === "en" ? "Default chain" : "默认链");
    }
  }
  if (scene.tab !== "chains") {
    await focus(evaluate, '[data-tab="chains"]');
    await press(send, "ArrowRight");
    if (scene.tab === "settings") await press(send, "ArrowRight");
    await until(evaluate, tab(scene.tab), scene.tab);
  }
  if (scene.tab === "settings") {
    assert.equal(await evaluate(`document.querySelector('[data-focus="relayChildren"]').getAttribute("aria-checked")`), "true");
    // Recent conversations, per row: [green dot, dimmed, tag]. Three running, one idle, one set to not relay.
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".rb-watch"), row =>
      [!!row.querySelector(".rb-dot.ok"), row.classList.contains("rb-watch-excluded"), !!row.querySelector(".rb-chip")])`),
    [[true, false, false], [true, false, false], [true, false, false], [false, false, false], [false, true, true]]);
    // W17 part 2 (D22): a chain box in every row, and the chain's name in the line under the title, only when there are two chains.
    assert.equal(await evaluate('document.querySelectorAll(".rb-watch select").length'), scene.single ? 0 : 5, "the chain boxes of the recent conversations");
    assert.equal(await evaluate('Array.from(document.querySelectorAll(".rb-watch-meta"), el => /\\(/u.test(el.textContent)).every(Boolean)'), !scene.single,
      "the chain name and its source in the line under each title");
    assert.equal(await evaluate('Array.from(document.querySelectorAll(".rb-watch-next")).every(el => el.querySelector("b") !== null)'), true, "the next step stays");
    assert.equal(await evaluate('document.querySelectorAll(".rb-settings input[type=time]").length'), 0, "the deadline row is gone");
    // G2: the group members row follows the child conversations row and starts on "take over and tell the group".
    const members = 'document.querySelector(\'[data-focus="groupMembers"]\')';
    assert.equal(await evaluate(`${members}.value`), "relay");
    assert.equal(await evaluate(`${members}.selectedOptions[0].textContent`), scene.locale === "en" ? "Take over and tell the group" : "接替并在群里说一声");
    assert.equal(await evaluate(`${members}.closest(".rb-row").querySelector(".rb-label").textContent`), scene.locale === "en" ? "Group members" : "群聊成员");
    assert(await evaluate(`${members}.closest(".rb-row").previousElementSibling.querySelector('[data-focus="relayChildren"]') !== null`), "the row follows the child conversations row");
    // The description is one line, so the row is as tall as every other row of its card. The version requirement is its hover text.
    const heights = await evaluate(`Array.from(${members}.closest("section").children).filter(el => el.classList.contains("rb-row"))
      .map(el => el.getBoundingClientRect().height)`);
    assert(heights.length >= 6 && heights.every((height) => Math.abs(height - heights[0]) < 0.5), `rows of the relay behavior card differ in height: ${heights}`);
    const hover = scene.locale === "en" ? "The name and role stay the same. Needs codexhost 0.34.0 or later; otherwise you are only reminded."
      : "需要 codexhost 0.34.0 或更新的版本，否则只提醒。";
    assert.equal(await evaluate(`${members}.closest(".rb-row").querySelector(".rb-desc").title`), hover);
    // The select carries it too, so that a screen reader gives it as the control's description.
    assert.equal(await evaluate(`${members}.title`), hover);
    // A pool whose recovery time has passed is written as recovered, in the same secondary color as the text of a pool that
    // is still waiting. A pool that only a person can clear says so.
    const poolText = (name) => `document.querySelector('[data-focus="clear-pool:${name}"]').closest(".rb-row").querySelector(".rb-row-main .rb-desc")`;
    const en = scene.locale === "en";
    assert.equal(await evaluate(`${poolText("antigravity")}.textContent`), en ? "Recovered" : "已恢复");
    assert.equal(await evaluate(`${poolText("codex")}.textContent`), en ? "Wait until 16:58" : "等到 16:58");
    assert.equal(await evaluate(`${poolText("weekend")}.textContent`), en ? "Manual clear only" : "只能手动清除");
    assert.equal(await evaluate(`getComputedStyle(${poolText("antigravity")}).color`), await evaluate(`getComputedStyle(${poolText("codex")}).color`));
  }
  if (scene.edit) {
    await click(evaluate, '[data-focus="step-step-neon"]');
    if (scene.dirty) await evaluate(`{
      const field = document.querySelector('[data-focus="thinking-step-neon"]');
      field.value = "xhigh"; field.dispatchEvent(new Event("change", { bubbles: true }));
    }`);
    assert.equal(await evaluate('document.querySelectorAll(".rb-edit").length'), 1);
    assert.equal(await evaluate('!!document.querySelector(".rb-savebar")'), scene.dirty === true);
    if (scene.width === 720) {
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".rb-grid4")).gridTemplateColumns.split(" ").length'), 2);
      assert(await evaluate('Array.from(document.querySelectorAll(".rb-step-summary"), el => el.offsetWidth).every(w => w >= 100)'),
        "Warning chips squeezed a step name out of the narrow layout");
    }
  }
  if (scene.tab === "records") {
    await click(evaluate, '[data-focus="expand:demo-running"]');
    await click(evaluate, '[data-focus="expand:demo-seat-changed"]');
    await until(evaluate, 'document.querySelectorAll(".rb-tl").length >= 2 && document.body.innerText.includes("图集校对")', "group event and timelines");
    const handedOff = scene.locale === "en" ? "was already handed off to Codex / Cedar Lite" : "已经转交给 Codex / Cedar Lite";
    assert(await evaluate(`document.body.innerText.includes(${JSON.stringify(handedOff)})`), "the already-handed-off event");
    // G2: a relay that took over a group chat seat (people icon, the group's title, the seat taken after the handoff) and
    // the two kinds of group member that were only reminded.
    const seat = '[data-run-id="demo-group-seat"]';
    assert.equal(await evaluate(`document.querySelector('${seat} .rb-title').textContent`), "群聊「图集校对」的成员「校对」");
    assert.match(await evaluate(`document.querySelector('${seat} .rb-rec-h .rb-st path').getAttribute("d")`), /^M16 21v-2a4 4 0 0 0-4-4H6/u);
    assert.match(await evaluate(`document.querySelector('${seat} .rb-tl').innerText`), /接手[\s\S]*换上了群座位/u);
    const text = await evaluate("document.body.innerText");
    for (const expected of ["设置为只提醒", "没找到这个成员在群里的座位，只提醒你", "群聊「发布准备」的成员「排版」额度用完了"]) {
      assert(text.includes(expected), `the group event text: ${expected}`);
    }
    // G2: yesterday's relay stopped because the member had been replaced in the group. The new session never took the seat,
    // so its timeline has a start attempt, no handoff and no seat row, and ends with the reason.
    const changed = '[data-run-id="demo-seat-changed"]';
    assert.equal(await evaluate(`document.querySelector('${changed} .rb-title').textContent`), "群聊「样例评审」的成员「采样」");
    assert.match(await evaluate(`document.querySelector('${changed} .rb-rec-h .rb-st path').getAttribute("d")`), /^M16 21v-2a4 4 0 0 0-4-4H6/u);
    assert.equal(await evaluate(`document.querySelector('${changed} .rb-rec-h .rb-st').classList.contains("muted")`), true);
    assert.equal(await evaluate(`document.querySelector('${changed} .rb-tl').lastElementChild.querySelector(".rb-run-reason").textContent`),
      "群里已经换掉了这个成员，接力停下了");
    const rows = await evaluate(`Array.from(document.querySelectorAll('${changed} .rb-tl > li'), li => li.innerText)`);
    // Each row is its time, then its event. Without the time, no row is the handoff or the seat.
    const events = rows.map((row) => row.replace(/^\S+\s+/u, ""));
    assert(events.some((event) => event.startsWith("起跑尝试 #1")), "the stopped relay has its start attempt");
    assert(!events.some((event) => event.startsWith("接手") || event.startsWith("换上了群座位")), "the stopped relay has no handoff and no seat row");
  }
  if (scene.ask === "custom") {
    // W22 (D27): the question that asks where to relay. The steps of the chain are all choices, the one whose pool is out with the reminder,
    // and "Custom…" opens an agent, a model and a thinking level, with the icon of the agent in its box.
    const en = scene.locale === "en";
    const ask = '[data-asking-panel="demo-ask"]';
    assert.match(await evaluate(`document.querySelector('${ask} .rb-ask-summary').textContent`), /Claude Code · lark-mid 限流，约 \d{2}:\d{2} 恢复/u);
    await click(evaluate, '[data-focus="ask-choose:demo-ask"]');
    await until(evaluate, `document.querySelector('${ask} [data-focus="ask-custom:demo-ask"]') !== null`, "the picker");
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('${ask} [data-focus^="ask-step:"]'), el => el.disabled).some(Boolean)`), false, "no step is disabled");
    assert.match(await evaluate(`document.querySelector('${ask} [data-focus="ask-step:demo-ask:step-lark"]').textContent`), /lark-mid 限流，约 \d{2}:\d{2} 恢复/u);
    await click(evaluate, '[data-focus="ask-custom:demo-ask"]');
    await until(evaluate, `document.querySelector('${ask} [data-custom-step]') !== null`, "the custom form");
    await evaluate(`(() => { const box = document.querySelector('${ask} [data-custom-field="agent"]'); box.value = "claude-code"; box.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('${ask} [data-custom-step] label'), el => el.textContent)`),
      en ? ["Agent", "Model", "Thinking"] : ["智能体", "模型", "推理档"]);
    assert.equal(await evaluate(`document.querySelector('${ask} [data-custom-step] .rb-cs-agent .rb-agent-icon').dataset.agentIcon`), "claude-code");
    assert.match(await evaluate(`document.querySelector('${ask} [data-custom-reminder]').textContent`), /lark-mid 限流，约 \d{2}:\d{2} 恢复。仍可以选用。/u);
    assert.equal(await evaluate(`document.querySelector('${ask} [data-custom-submit]').disabled`), false, "the reminder does not bar the choice");
    // The boxes are drawn in the scheme of the page: the select is not a white native box on a dark page.
    const [back, color] = await evaluate(`(() => { const style = getComputedStyle(document.querySelector('${ask} [data-custom-field="model"]')); return [style.backgroundColor, style.color]; })()`);
    assert.notEqual(back, color, "the box and its text are told apart");
    assert.equal(await evaluate(`document.querySelector('${ask}').scrollWidth <= document.querySelector('${ask}').clientWidth + 1`), true, "the form fits its card");
  }
  if (scene.modelPool) {
    // W22 (D27): the pool of one model is written by the agent and the model, with the time it comes back (2h13m42s after 16:39).
    const row = 'document.querySelector(\'[data-focus="clear-pool:claude-code:lark-mid"]\').closest(".rb-row")';
    assert.equal(await evaluate(`${row}.querySelector(".rb-label").textContent`), "Claude Code · lark-mid");
    assert.equal(await evaluate(`${row}.querySelector(".rb-row-main .rb-desc").textContent`), scene.locale === "en" ? "Wait until 18:53" : "等到 18:53");
  }
  if (scene.solid) {
    const paint = 'getComputedStyle(document.querySelector(".rb-card"))';
    const translucent = await evaluate(`${paint}.backgroundColor`);
    await click(evaluate, '[data-focus="glass"]');
    await until(evaluate, 'document.querySelector(".relay-baton-page").dataset.glass === "off"', "glass switch");
    assert.notEqual(await evaluate(`${paint}.backgroundColor`), translucent);
    assert.equal(await evaluate(`${paint}.backdropFilter`), "none");
  }
  if (scene.confirmation) {
    await focus(evaluate, enable);
    await press(send, "Enter");
    await until(evaluate, 'document.querySelector("dialog:modal")?.contains(document.activeElement)', "native modal focus");
    assert.equal(await evaluate('document.activeElement.dataset.focus'), "cancel-enable");
  } else {
    await evaluate("document.activeElement?.blur()");
  }
  // W17: every icon image decoded in the browser, which also shows that the scene's content security policy lets a data URL image through.
  await until(evaluate, 'Array.from(document.querySelectorAll("img.rb-agent-icon")).every(img => img.complete && img.naturalWidth > 0)', "decoded agent icons");
  assert(await evaluate('document.querySelectorAll(".rb-agent-icon").length > 0'), "the page shows agent icons");
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".rb-switch"), "::after").transitionDuration'), "0s");
  assert.equal(await evaluate('getComputedStyle(document.body).getPropertyValue("--rb-accent")'), "");
  assert.doesNotMatch(await evaluate('document.querySelector(".relay-baton-page").innerText'), /demo-(?:atlas|guide|index)|codex:\/\/threads\//);
}

/** W22 (D27): the floating confirmation card, which the host draws at the top right of its window (not the plugin page). */
async function prepareCard(scene, send, evaluate) {
  const en = scene.locale === "en";
  await until(evaluate, 'document.querySelector(".rb-ask-card") !== null', "the confirmation card");
  const row = '[data-ask-run="demo-ask"]';
  const meta = () => evaluate(`document.querySelector('${row} .rb-ask-meta').textContent`);
  if (scene.card === "simulated") {
    assert.equal(await evaluate(`document.querySelector('${row} [data-ask-simulated]').textContent`), en ? "Simulated" : "模拟");
    assert.equal(await meta(), en ? "Claude Code · Simulated quota failure" : "Claude Code · 模拟的额度失败");
    // The simulation says so beside the title, and does not push the title out of the card.
    assert.equal(await evaluate(`(() => { const tag = document.querySelector('${row} [data-ask-simulated]').getBoundingClientRect();
      const card = document.querySelector(".rb-ask-card").getBoundingClientRect(); return tag.right <= card.right && tag.left >= card.left; })()`), true);
  } else {
    assert.equal(await evaluate(`document.querySelector('${row} [data-ask-simulated]') === null`), true);
    assert.match(await meta(), en ? /Claude Code · lark-mid rate limited, resets ~\d{2}:\d{2}/u : /Claude Code · lark-mid 限流，约 \d{2}:\d{2} 恢复/u);
    await click(evaluate, '[data-ask-choose="demo-ask"]');
  }
  if (scene.card === "choices") {
    // W27: the answer that carries on in the original conversation stands above the list. The card is shown from its top.
    assert.match(await evaluate(`document.querySelector('[data-ask-resume="demo-ask"]').textContent`),
      en ? /Continue here once quota is back\s*~\d{2}:\d{2}/u : /恢复后在原对话继续\s*约 \d{2}:\d{2}/u);
    await evaluate('for (const el of document.querySelectorAll(".rb-ask-card, .rb-ask-card *")) el.scrollTop = 0');
  } else if (scene.card === "custom") {
    await click(evaluate, '[data-ask-custom="demo-ask"]');
    await until(evaluate, 'document.querySelector("[data-custom-step]") !== null', "the custom form");
    await evaluate(`(() => { const box = document.querySelector('[data-custom-field="agent"]'); box.value = "claude-code"; box.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    // The icons are read after the card first draws (a second call to the backend), and then the card is drawn again.
    await until(evaluate, 'document.querySelector("[data-custom-step] .rb-cs-agent .rb-agent-icon") !== null', "the icon of the agent in the form");
    assert.equal(await evaluate('document.querySelector("[data-custom-step] .rb-cs-agent .rb-agent-icon").dataset.agentIcon'), "claude-code");
    assert.match(await evaluate('document.querySelector("[data-custom-reminder]").textContent'),
      en ? /lark-mid rate limited, resets ~\d{2}:\d{2}\. You can still use it\./u : /lark-mid 限流，约 \d{2}:\d{2} 恢复。仍可以选用。/u);
    assert.equal(await evaluate('Array.from(document.querySelectorAll("[data-ask-step]"), el => el.disabled).some(Boolean)'), false, "no step is disabled");
  }
  await until(evaluate, 'Array.from(document.querySelectorAll("img.rb-agent-icon")).every(img => img.complete && img.naturalWidth > 0)', "decoded agent icons");
  assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true, "the card fits the window");
}

async function keyboardCheck(scene, send, evaluate) {
  if (scene.dirty) {
    const keys = "Array.from(document.querySelectorAll('[data-step-id]'), row => row.dataset.stepId)";
    const before = await evaluate(keys);
    await focus(evaluate, `[data-focus="move-${before[0]}"]`);
    await press(send, "ArrowDown");
    assert.deepEqual(await evaluate(keys), [before[1], before[0], ...before.slice(2)]);
    assert.equal(await evaluate("document.activeElement.dataset.focus"), `move-${before[0]}`);
  } else if (scene.confirmation) {
    await press(send, "Tab");
    assert.equal(await evaluate("document.activeElement.dataset.focus"), "confirm-enable");
    await press(send, "Enter");
    await until(evaluate, `document.querySelector(${JSON.stringify(enable)}).getAttribute("aria-checked") === "true"`, "confirmed enable");
    assert.equal(await evaluate("document.activeElement.dataset.focus"), "enable-relay");
  } else if (scene.tab === "records") {
    const release = '[data-focus="release:demo-held"]';
    await focus(evaluate, release);
    await press(send, "Enter");
    assert.equal(await evaluate("document.activeElement.dataset.focus"), "release:demo-held");
    await press(send, "Enter");
    await until(evaluate, `!document.querySelector(${JSON.stringify(release)})`, "confirmed release");
  }
}

const temp = await mkdtemp(join(tmpdir(), "relay-baton-screenshots-"));
let chrome;
let browser;
try {
  chrome = spawn(executable, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(temp, "profile")}`,
    "--disable-extensions", "--no-first-run", "--no-default-browser-check", "--hide-scrollbars",
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-pings",
    "--host-resolver-rules=MAP * ~NOTFOUND", "--force-color-profile=srgb", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  browser = await connect(await debugUrl(chrome));
  await mkdir(output, { recursive: true });
  for (const scene of selected) {
    // Drafts survive a navigation; give each independent scene its own storage.
    const { browserContextId } = await browser.send("Target.createBrowserContext");
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    const send = (method, params) => browser.send(method, params, sessionId);
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    await send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Shanghai" });
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Emulation.setDeviceMetricsOverride", { width: scene.width, height: scene.dirty ? 1040 : 900, deviceScaleFactor: 1, mobile: false });
    await send("Emulation.setEmulatedMedia", { features: [
      { name: "prefers-reduced-motion", value: "reduce" },
      { name: "prefers-color-scheme", value: scene.scheme },
    ] });
    const file = join(temp, `${scene.name}.html`);
    const url = pathToFileURL(file).href;
    await writeFile(file, scenePage(scene));
    await send("Page.navigate", { url });
    const anchor = scene.card ? ".rb-ask-card" : shell;
    await until(evaluate, `location.href === ${JSON.stringify(url)} && !!document.querySelector("${anchor}")`, "page mount");
    await (scene.card ? prepareCard : prepare)(scene, send, evaluate);
    await evaluate("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))");
    // The card is drawn where the host puts it; the picture is the card with a margin of the backdrop around it.
    const rect = await evaluate(scene.card ? `{
      const r = document.querySelector("${anchor}").getBoundingClientRect(); const pad = 14;
      ({ x: Math.max(0, r.left - pad) + scrollX, y: Math.max(0, r.top - pad) + scrollY, width: r.width + 2 * pad, height: r.height + 2 * pad, contentWidth: r.width + 2 * pad })
    }` : `{
      const page = document.querySelector("${anchor}"); const r = page.getBoundingClientRect();
      ({ x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height, contentWidth: page.scrollWidth })
    }`);
    if (!scene.card) assert.equal(rect.width, scene.width);
    assert(rect.contentWidth <= rect.width, `${scene.name}: horizontal overflow`);
    const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
      clip: { x: rect.x, y: rect.y, width: rect.width, height: Math.ceil(rect.height), scale: 1 } });
    const target = join(output, `${scene.name}.png`);
    await writeFile(target, Buffer.from(data, "base64"));
    console.log(`${relative(root, target)} (${rect.width} × ${Math.ceil(rect.height)})`);
    await keyboardCheck(scene, send, evaluate);
    await browser.send("Target.disposeBrowserContext", { browserContextId });
  }
  console.log(`${selected.length} root-only screenshots verified`);
} finally {
  browser?.close();
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const ended = once(chrome, "exit");
    chrome.kill();
    await ended;
  }
  await rm(temp, { recursive: true, force: true });
}
