# Changelog

Mostly in English, with a Chinese version of 0.3.0. 以英文为主，0.3.0 附中文。

Versions before 0.3.0 were used on the author's own computer and were not published. 0.3.0 is the first public release. Dates are in 2026.

## 0.4.0 (2026-12-27)

- **Continue in the original conversation once its quota is back.** The question of **Ask before relaying** has a fourth answer, **Continue here once quota is back**. Relay Baton opens no new session. It waits until the quota of the conversation's agent is back, checks that nobody has continued the conversation, and sends it one message asking it to carry on where it stopped, in Chinese or English after what you write in that conversation. If it runs out again, it waits again without asking. The Records tab shows the wait and the continuation, and a system notification says when the message was sent and when the work was finished. It is offered only for the conversation that ran out itself: not for a session that had taken over and ran out too, and not for a turn that a group chat delivered.
- **A rate-limited Claude model keeps its reset time.** When another conversation ran into the limit of the same model, the question and the Records tab could drop the time it comes back. They now keep naming the model and the time.
- **What Relay Baton writes follows the language of the interface.** System notifications, context packs, the titles of new sessions, messages to conversations and group chats, and error messages are now in Chinese or English, as CodexHost is. Before, they went by the environment of the background process, which CodexHost started from the desktop leaves at `C.UTF-8`, so they were always in English. The message that asks a conversation to carry on still follows what you write there.

## 0.3.2 (2026-12-22)

- **Relayed conversations stay linked across updates and restarts.** Relay Baton tells the page which conversation continues which, and Sidebar Thread Tree uses this to show a relay as one chain. Each update or restart of Relay Baton used to clear these links for a minute or two, so the original conversation and the one that took over showed as two rows. Now the links are saved in the plugin's data folder (`links.json`) and restored at start-up, a new relay is linked as soon as it starts, and when the plugin restarts while a page is open, the page gets the last links again at once. The update from 0.3.1 or earlier can still split a chain once, because older versions saved no links.

## 0.3.1 (2026-12-22)

- **No false "monitoring has stopped" notice.** The notice at the bottom right of the CodexHost window and the plugin page could not always fetch a new status reading. When that happened, they compared the old reading with the current time. After more than 90 seconds in the background, for example on a phone, CodexHost could then show "Relay Baton monitoring has stopped." while monitoring was running. Now the age of a reading is measured at the moment it was requested. A failed request does not change the notice. Three failed requests in a row still show that the backend is not responding.

## 0.3.0 (2026-12-20)

- **The question says why it asks.** The confirmation card, the Records tab and the system notification tell a simulated failure, a rate limit and an exhausted quota apart. A simulated failure carries a "Simulated" label on the card. The notification that precedes the grace period says why as well, and so does the first message to a parent conversation.
- **One rate-limited Claude model no longer blocks the others.** When the Claude Code error names the model and when it resets, only that model is marked as used up. Other Claude Code steps on the chain stay available.
- **Choose another, or Custom….** You can pick any agent, any of its models and any thinking level. A step whose quota pool is exhausted, or whose start was refused earlier, can now be chosen too, with a note, where it used to be disabled. A choice made with Custom… is used once. "Default · model" is sent by name.
- **DeepSeek balance.** Quota failures of DeepSeek are recognised from the balance that CodexHost reports. It is read every 10 minutes and when a DeepSeek turn fails, and the chain page shows it. When it is used up, DeepSeek steps are skipped until you top up.
- **Roles for ordinary conversations.** A new session gets the role of the conversation it replaces, not only for group seats (CodexHost 0.49 or newer).
- **A new plugin icon.** It is an original design and carries no mark of another product.
- **Listing.** Author, repository, category, description and four screenshots for the CodexHost extension market, a README in two languages, and a list of every program the plugin starts.

中文：

- **询问时写明为什么问。** 确认卡片、「记录」页和系统通知分得清模拟的失败、限流和额度用完。模拟的失败在卡片上有「模拟」标签。宽限前的通知和发给父对话的第一条消息也写明原因。
- **Claude 单个模型被限流时，不再挡住别的模型。** 报错写明是哪个模型、几点恢复时，只把这个模型标成用完，链上别的 Claude Code 步骤照常可用。
- **「换一个」和「自选…」。** 可以选任何智能体、它的任何模型和任何思考档。额度池用完的步骤，或者之前起跑被拒的步骤，现在也能选，旁边有说明，以前是禁用的。用「自选…」选的组合只用一次。「默认 · 模型」会按名字发出。
- **DeepSeek 余额。** 按 CodexHost 报告的余额认出 DeepSeek 的额度失败。余额每 10 分钟读一次，DeepSeek 的一轮失败时也读一次，接力链页会显示。用完后，DeepSeek 的步骤先被跳过，充值后恢复。
- **普通会话也带上角色。** 新会话带上它所接替的会话的角色，不再只限群座位（CodexHost 0.49 或更新）。
- **新的插件图标。** 原创设计，不含第三方标志。
- **上架准备。** 为 CodexHost 插件市场补上作者、仓库、分类、说明和四张截图，两种语言的 README，以及插件启动的全部程序的清单。

## 0.2.3 (2026-12-16)

- **Ask before relaying** (off by default). When on, every relay waits for your answer: follow the plan, choose another step, or don't relay. A card at the top right of the CodexHost window and the Records tab show the question. It waits for you and reminds you every 10 minutes.
- **Agent icons** on the pages and on the card, as in the CodexHost agent list. The chain page has the **Ask before relaying** switch too.
- **Group seats follow the relay.** Whenever a conversation that holds a group chat seat runs out of quota, the seat moves to each new session in turn, with a system line in the group, and the new session gets the seat's role.
- **One chain, a simpler page.** With only one chain, the chain picker, "Chains by agent" and the chain names are hidden. Pins that no longer do anything are cleared.
- **When CodexHost does not answer,** an agent keeps its last known status and models instead of showing "Unavailable" or "Model missing". An agent that was never read shows "Not read yet".
- **Renumbered turns.** When CodexHost gives a new number to the failed turn of the conversation that ran out, or to the first turn of the new session, Relay Baton follows the new number. It used to stop the relay, or mark the new session as lost after 10 minutes.
- **Hand back.** Each handoff is registered with CodexHost, so CodexHost's own "hand back" works on a conversation that Relay Baton handed over to. A relay stops when the task was already handed back elsewhere. A conversation that was handed back can relay again.
- The context pack is wrapped in the history markers of CodexHost.

## 0.2.2 (2026-12-06)

- New icon in the extension center.

## 0.2.1 (2026-12-05)

- Settings → Recent conversations shows the title of a conversation that is set to not relay, even when the master switch is off.
- When the list is cut at 200 rows, rows that are set to not relay are kept.

## 0.2.0 (2026-12-05)

- The relay continues with the step after the step of the agent that failed, and wraps from the last step to step 1.
- The deadline setting is gone.
- Settings → Recent conversations lists the conversations that are running, were updated in the last 12 hours or are set to not relay. A conversation set to not relay is dimmed and can be relayed again.
- Conversations with child conversations: the context pack of the new session lists the child conversations, and the parent conversation stays the same. The session that handed over the task gets one line saying who took over, and a conversation that was handed over is not relayed again for 24 hours. The new session is subscribed to the completion notices of the child conversations that still run.
- Group chat members: when a member runs out of quota, the next agent on the chain takes its seat, with the same name and role, and the group gets a system line (CodexHost 0.34 or newer). The setting **Group members** can be changed to "Only remind me".
- A relay of a group chat member has a people icon, and its timeline shows when the new session took the seat. A quota pool that has passed its recovery time says "Recovered".

## 0.1.0

First version: watching running conversations, recognising quota failures, the relay chain, the context pack, starting and confirming the new session, the Records and Settings pages, relays of child conversations, and reminders for group chat members.
