import codexPng from "../../assets/agents/codex.png";
import { parseAgentIcon } from "../core/agent-icon.js";
import type { AgentIcon } from "../core/agent-icon.js";

const codex = parseAgentIcon({ icon: codexPng });

/**
 * Icons the plugin carries for agents the host describes without one. The host (0.48) describes Codex with a name only, and
 * CodexHost's own page draws a PNG of its own for it. The file is bundled into the backend as a data URL (scripts/build.mjs), so
 * the package keeps its list of files. An icon the host does give for the same agent is used instead (design §13).
 */
export const packagedIcons: ReadonlyMap<string, AgentIcon> = new Map(codex ? [["codex", codex]] : []);
