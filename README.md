<img src="assets/icon.png" width="96" alt="Relay Baton icon">

# Relay Baton

[中文](README.zh-CN.md) · English

Continue a task in another conversation when an agent runs out of quota.

Relay Baton is a plugin for [CodexHost](https://github.com/BytePioneer-AI/codex-host). It watches your running conversations. When one stops because its agent ran out of quota, it opens a new session in the same folder with the next agent on your relay chain and hands over the context. The new session carries on with the same task.

![The relay chain page: one chain of six steps, each an agent with its model and thinking level. Chinese interface, dark theme.](assets/screenshots/chains-zh-dark.png)

*The screenshots use made-up data: the conversation titles, folders and model names are invented. The agent icons are drawn as CodexHost gives them. The page follows the language of CodexHost, Chinese or English. Two of the screenshots are in each language.*

## Install

- **From the extension market**: in the CodexHost extension center, search for Relay Baton or 接力棒, install it and enable it. This works once the listing has been approved.
- **From a release**: download `relay-baton-<version>.zip` from [Releases](https://github.com/sduhantao-maker/codexhost-relay-baton/releases) and import it as a local .zip in the extension center.

The extension ID is `relay-baton`.

Requirements:

- CodexHost 0.49 or newer is recommended.
- Carrying a role over to the new session relies on interfaces that exist from 0.49. On an older version the relay works as before, without roles.
- Taking over a group seat needs CodexHost 0.34 or newer.
- Reading a DeepSeek balance uses an interface that CodexHost provides from 0.48.

## First use

1. Open the Relay Baton page from its card in the extension center. It has three tabs: Chains, Records and Settings.
2. On Chains, put at least one agent on the relay chain. The master switch stays unavailable until the chain has an enabled step.
3. Turn on the master switch at the top right. It is off by default. A dialog lists what Relay Baton will do and asks you to confirm. Read it. New sessions can start without anyone confirming, and they run with full access (pi follows its own settings).
4. Optional: turn on **Ask before relaying**, so that you decide every handoff.
5. Optional: before you rely on it, open Settings → Advanced. **Dry run** shows the context that a successor would get for a conversation you name, and starts nothing. **Simulate a quota failure** starts a real relay for the conversation you name, so use it on a test conversation.

## How it works

1. About every 20 seconds it lists your running conversations and reads their latest turn.
2. When a turn has failed, it works out why. It recognises the quota failures of Codex, Claude Code, Antigravity and DeepSeek. Other failures are only recorded.
3. It picks the next step on the relay chain, after the step of the agent that failed. It skips a step whose quota pool is exhausted.
4. With **Ask before relaying** on, it asks you first. Otherwise it waits for a grace period (90 seconds by default), sends a system notification and lets you cancel.
5. It starts a new session in the same folder, next to the old one, and hands over a context pack: the original task, your latest request, the progress at the interruption, the conclusions of earlier turns, a snapshot of the working folder (branch, state and a summary of the changes) and links to the earlier sessions. Credentials that match common patterns are masked.
6. It checks that the new session received the task. If that session runs out of quota too, the relay goes on to the next step, up to the limit of handoffs (6 by default). When every step is used up, the chain waits for quota to recover, or stops.
7. Only one conversation per working folder relays at a time. The others queue.

## The relay chain

A chain is an ordered list of steps. A step is an agent, a model, a thinking level and, optionally, the name of a quota pool. The pool is the agent unless you name another one. Steps that share a pool share their exhaustion.

- Add, reorder, disable and remove steps on the Chains tab. A chain holds up to 12 steps. You can keep up to 20 chains.
- When a conversation runs out of quota, the relay continues with the step after the step of its agent, and wraps from the last step to step 1.
- With several chains you can pin a chain to an agent or to a single conversation. Everything else uses the default chain. With one chain these controls are hidden.
- **When all steps are used** is a setting of each chain: wait for quota to recover, or stop relaying.
- A step shows what Relay Baton knows about its agent: available or not, the permission mode that new sessions get, and a warning when it cannot recognise that agent's quota failures (pi and WorkBuddy).
- When a failure marks a quota pool as exhausted, Relay Baton keeps the time it recovers and skips the steps of that pool until then. Settings lists the pools. You can clear one by hand.
- **DeepSeek**: the DeepSeek Harness does not tell quota failures from other failures, so Relay Baton reads the DeepSeek balance through CodexHost, every 10 minutes and when a DeepSeek turn fails. The chain page shows the balance. When it is used up, steps on DeepSeek are skipped until the balance is above 0 again.
- **Claude Code**: when the error says which model is rate limited and when it resets, only that model is marked as used up. Other Claude Code models on the chain stay available.

## Ask before relaying

Off by default. When on, Relay Baton asks before every relay, the first handoff included, and also for child conversations and group chat members: **Confirm plan**, **Choose another** or **Don't relay**. The question appears in a card at the top right of the CodexHost window and in the Records tab. It waits until you answer. A system notification tells you when it starts waiting and reminds you every 10 minutes.

![The confirmation card with Choose another open: confirm the plan, choose another step, don't relay, or continue here once quota is back. English interface, light theme.](assets/screenshots/ask-en-light.png)

**Continue here once quota is back** is a fourth answer, on a row of its own. Relay Baton opens no new session. It waits until the quota of this conversation's agent is back (the card shows about when, or **now**), checks that nobody has continued the conversation since, and sends it one message asking it to carry on where it stopped, in Chinese or English after what you write in that conversation. If it runs out again, it waits again without asking, up to 24 rounds. The message says that it was sent automatically and is not your approval of anything, so the agent still asks you what it would have asked.

It is offered only when the conversation that ran out is the one you are answering about: not for a new session that had taken over and ran out too, not for a turn that a group chat delivered, and not when the quota does not come back by itself (a billing limit, a used-up DeepSeek balance).

**Choose another** lists every enabled step of the chain. A step whose quota pool is exhausted, or whose start was refused earlier, can still be chosen. It carries a note, for example the time its quota comes back. **Custom…** opens three boxes: an agent, one of its models and one of its thinking levels. A choice made with Custom… is used once.

The question says why it asks: a simulated failure, a rate limit (with the model and the time it resets, when the error names them) or an exhausted quota.

## Records

The Records tab lists every relay, and the failures that Relay Baton noticed but did not relay. A relay is a timeline: when it started, which conversation failed and by which rule, each start attempt and its result, who took over, and the state now. Filters: All, Relays and Not relayed.

- You can cancel a relay that has not started its next session yet: in the grace period, while it packs, while it queues or while it waits for quota to recover.
- When the result of a start is unclear, Relay Baton stops, keeps the folder held and shows **Needs review**. It never resends a start on its own. Check the folder and the session list, then choose **Checked, release**.
- A relay of a group chat member has a people icon, and its timeline shows when the new session took the seat.
- A relay that continues in the original conversation says so: **Waiting for quota, then continues in place**, with the time and a cancel button, or **Continuing in place**.

![The Records tab with four relays and their timelines. Chinese interface, light theme.](assets/screenshots/records-zh-light.png)

## Settings

![The Settings tab. English interface, dark theme.](assets/screenshots/settings-en-dark.png)

- **Recent conversations**: the conversations that are running, were updated in the last 12 hours or are set to not relay. For each one: its agent, the chain it uses and why, and the step it would go to. You can give a conversation its own chain, or stop relaying it.
- **Ask before relaying**, **Grace period** (90 seconds), **Max handoffs** (6).
- **Prevent sleep** (macOS): keep the computer awake while conversations run or relays are active, only during relays, or never.
- **Read host log**: use the error codes in the CodexHost log to recognise that Claude Code's quota is exhausted.
- **Relay child conversations**: a child conversation that runs out of quota continues as a sibling under the same parent, and the parent gets two short notices.
- **Group members**: take over the seat of a group chat member with the new session, with the same name and role, and say so in the group; or only remind you.
- **Excluded folders**: conversations in these folders are not relayed.
- **Quota pools**: the exhausted pools, with the time they recover and a way to clear them.
- **Appearance**: accent color and frosted glass.
- **Advanced**: dry run and failure simulation (see First use).

A new session also gets the role of the conversation it replaces, when that conversation has one (CodexHost 0.49 or newer).

## Privacy

Relay Baton collects nothing and uploads nothing. It has no server of its own.

- It runs a small Node backend on your computer, inside CodexHost.
- The backend talks only to CodexHost's local public interface, with the credentials of the local CLI (`~/.codexhost/cli-credentials.json`). It accepts only an address of the form `http://127.0.0.1:<port>/`.
- From the CodexHost log (`~/.codexhost/logs/`) it reads one kind of line, the failure of an external turn, and keeps four items from it: agent, session, turn and error code. You can switch this off with **Read host log**.
- It reads the DeepSeek balance through CodexHost. The amount stays in memory. It is not logged, saved or put in a notification.
- On macOS it sends system notifications by running `osascript` with a fixed script. A notice carries no conversation title and no conversation text.
- It runs read-only `git` commands in your working folder to put the branch, the state and the changes into the context pack.
- On macOS it runs `caffeinate -i` to keep the computer awake while it watches or relays.
- If you choose **Continue here once quota is back**, it sends that conversation one fixed message through CodexHost. The message holds nothing from any conversation. Just before sending, it reads what you wrote in the latest turns of that conversation, only to choose between Chinese and English. It keeps none of it and sends none of it anywhere.
- Settings, state and a short log stay on your computer, in the plugin's data folder and in CodexHost's own plugin settings. Unsaved chain drafts stay in the page's local storage. The log holds no titles and no conversation text.
- It remembers the language of the interface, Chinese or English, in `ui-language.json` in the plugin's data folder on your computer, and writes its notifications, context packs and other text in it.
- When a relay starts, the context pack goes to the next agent through CodexHost, and that agent sends it to its own model provider. Common credential patterns are masked first, and unusual ones can stay. The new session can also read the whole original conversation, and that read is not masked.

### Where it starts programs

The market's static scan stops `child_process`, so a plugin that uses it is reviewed by a person. These are all the places, and the package starts nothing through a shell. `test/child-process.test.ts` keeps this list true.

| Program | Source | What for | When |
| --- | --- | --- | --- |
| `osascript` | `src/node/notify.ts` | a system notification, with a fixed script and the text as arguments | macOS only. Skipped elsewhere. |
| `caffeinate -i -w <backend pid>` | `src/node/keep-awake.ts` | keep the computer from sleeping while it watches or relays. It ends with the backend. | macOS only, per the setting **Prevent sleep**. Skipped elsewhere. |
| `git` | `src/node/workspace.ts` | read-only: `rev-parse --show-toplevel`, `rev-parse --abbrev-ref HEAD`, `rev-parse HEAD`, `status --short`, `diff --stat` | when it builds a context pack. Without git, the folder is described by its recent files. |

The build and the tests start Node and `git`, and the screenshot script starts Chrome, on a developer's computer. None of that is in the package.

## Known limitations

- It does not catch every failure. It samples running conversations, so a turn that fails within seconds can be missed.
- It works only while CodexHost is running, the plugin is enabled and the computer is awake. Closing the window does not matter. **Prevent sleep** stops idle sleep only, so a closed lid or a manual sleep still interrupts it.
- **Continue here once quota is back** needs **Ask before relaying** on, because it is an answer to its question. It works only for the conversation that ran out itself: a session that had taken over and ran out too is not continued in place, and neither is a turn that a group chat delivered.
- When a start request has an unclear result, it stops and asks you to check. It never resends on its own. The new session may or may not have started.
- It cannot keep you or other sessions out of the working folder, and it cannot see background commands that the old session left running. The context pack asks the new session to check for them.
- New sessions do not stop to ask for approval. Codex, DeepSeek Harness and WorkBuddy run with full access, Claude Code in auto mode, Antigravity with permission checks skipped, and pi by its own settings. CodexHost's public interface cannot set a permission mode.
- It recognises the quota failures of Codex, Claude Code, Antigravity and DeepSeek. For Claude Code it relies on the CodexHost log, whose format is not a public contract. pi and WorkBuddy can take over from another agent, but when their own quota runs out it is not recognised. A failure it cannot recognise is only reported.
- When every step that is left is blocked by a quota pool that does not recover by itself (a used-up DeepSeek balance, a Claude Code billing limit), the relay stops and asks for you. It does not wait for the top-up.
- Used on macOS. On other systems, system notifications and sleep prevention are unavailable, and the rest has not been tried.
- Only the default data folder, `~/.codexhost`, is supported.
- Automated tests cover these cases, but they have not happened on a real host yet: a conversation that carries on after a real quota reset (tried there with simulated failures), a DeepSeek balance that really runs out, a single Claude model that is really rate limited, a relay that really starts after you pick Custom…, and a group seat that really carries its role to the new session.

## Build from source

Run these from the repository root with Node.js 22 or later.

```sh
npm ci
npm run check
npm run package
```

`npm run package` writes `dist/relay-baton.zip`, the file that goes into a release. The screenshots in `assets/screenshots/` were drawn by `scripts/screenshots/run.mjs` from the made-up data in `scripts/screenshots/backend.ts`. That script needs reference icons that this repository does not include, so it runs only in the author's checkout.

Comments in the source cite numbers such as W22, D27 and §6.4. They point to internal design records, which are not published.

## Third-party notices

The plugin icon in `assets/icon.png` is an original work and carries no mark of another product. The agent icons in the interface and in the screenshots are provided by CodexHost. The Codex icon in `assets/agents/codex.png` was copied from the CodexHost installation package, and the plugin draws it only to mark Codex in its own pages (until CodexHost gives one). The icons of the other agents are not in the package. The trademarks belong to their respective owners, and the Codex name and mark belong to OpenAI. See [NOTICE.md](NOTICE.md).

## License

[LGPL-3.0-only](LICENSE). The GPL-3.0 text that the LGPL refers to is in [COPYING.txt](COPYING.txt).
