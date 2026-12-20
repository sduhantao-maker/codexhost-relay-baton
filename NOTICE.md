# Third-party notices / 第三方说明

Relay Baton is a community plugin for [CodexHost](https://github.com/BytePioneer-AI/codex-host). It is not an official product of CodexHost, or of any agent whose name or icon appears in it (Codex, Claude Code, Antigravity, Qwen Code, DeepSeek, WorkBuddy, pi and others). Its own code is licensed under [LGPL-3.0-only](LICENSE). The GPL-3.0 text that the LGPL refers to is in [COPYING.txt](COPYING.txt).

Relay Baton 是 CodexHost 的社区插件，不是 CodexHost 的官方产品，也不是出现在它里面的任何智能体（Codex、Claude Code、Antigravity、Qwen Code、DeepSeek、WorkBuddy、pi 等）的官方产品。它自己的代码使用 [LGPL-3.0-only](LICENSE)，LGPL 所引用的 GPL-3.0 全文在 [COPYING.txt](COPYING.txt)。

## Icons and marks of other products / 其他产品的图标和标志

- **`assets/agents/codex.png`**: the Codex icon, copied from the CodexHost installation package. The Codex name and mark belong to OpenAI. The plugin draws it only to mark Codex in its own pages. It is bundled into the backend script as a data URL, because CodexHost 0.48 describes no icon for Codex. When the host gives one, the plugin draws the host's.
  Codex 图标，复制自 CodexHost 安装包。Codex 的名称和标志归 OpenAI 所有。插件只在自己的页面里用它标出 Codex。宿主 0.48 没有给 Codex 的图标，所以把它以数据地址的形式打进了后台脚本；宿主以后给了，就画宿主的。
- **The icons of the other agents** are not in the package. At run time CodexHost describes each agent, icon included, and the plugin draws what the host gives, after checking it again.
  其他智能体的图标不在包里。运行时由 CodexHost 描述每个智能体（含图标），插件把宿主给的再校验一遍后画出来。
- **`assets/screenshots/`**: pictures of the plugin's pages with made-up data. They show the icons of Claude Code, Antigravity, pi, Codex, DeepSeek Harness and WorkBuddy, as the interface shows them, to say which agent a row is about.
  插件页面的截图，数据是虚构的。图里有 Claude Code、Antigravity、pi、Codex、DeepSeek Harness 和 WorkBuddy 的图标，和界面里显示的一样，用来标明每一行说的是哪个智能体。
- **`assets/icon.png`**: the icon of the plugin. It is an original work and contains no mark of another product.
  插件自己的图标，是原创的，不含第三方标志。

The agent icons in the interface and in the screenshots are provided by CodexHost. The Codex icon was copied from the CodexHost installation package (see above). The trademarks belong to their respective owners. They are used here only to say which agent is meant, and no permission from the owners is claimed.
界面和截图中的智能体图标由 CodexHost 提供，Codex 图标复制自 CodexHost 安装包（见上），商标归各自所有者。这里只用来说明指的是哪个智能体，不表示得到了所有者的许可。

## Code / 代码

The package holds this project's code, its own icon, the screenshots and the Codex icon (inside the backend script), and nothing else. It bundles no third-party library. `package.json` lists development tools only (TypeScript, esbuild, Vitest, jsdom and `@types/node`), and none of them is part of the package. The build lets the backend import Node.js built-in modules only, and requires every page script to be one self-contained file.
包里只有这个项目自己的代码、它自己的图标、截图和 Codex 图标（在后台脚本里），没有打包任何第三方库。`package.json` 里只有开发用的工具（TypeScript、esbuild、Vitest、jsdom 和 `@types/node`），都不在包里。构建时后台脚本只许引入 Node.js 的内置模块，每个页面脚本都必须是一个自包含的文件。

The design tokens in `src/ui/tokens.ts` follow the terminal style of the author's other CodexHost plugin. The line icons in `src/page/icons.ts` are drawn for this project.
`src/ui/tokens.ts` 里的视觉令牌沿用作者另一个 CodexHost 插件的终端风格；`src/page/icons.ts` 里的线条图标是为这个项目画的。
