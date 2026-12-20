/**
 * D27 (§14). The words for the rule that judged a failure (§7), and for `simulated`, which is no rule of §7 but is recorded in the
 * same place. The one table: the records page writes a rule by it, and the confirmation card writes why it asks by it.
 */
const RULE_LABELS: ReadonlyMap<string, readonly [zh: string, en: string]> = new Map([
  ["antigravity-quota", ["Antigravity 回复额度用完（429）", "Antigravity reply: quota exhausted (429)"]],
  ["codex-usage", ["Codex 用量到上限", "Codex usage limit reached"]],
  ["claude-usage", ["Claude 用量到上限", "Claude usage limit reached"]],
  ["claude-billing", ["Claude 账单或余额问题", "Claude billing issue"]],
  ["claude-rate", ["请求太频繁", "Rate limited"]],
  // W22 (D27): the original text of a Claude Code rate limit, which names the model. The line that says why (the card, the question) names
  // the model and the time when the pool of that model is on record; these are the words when it is not.
  ["claude-cooling-down", ["请求太频繁", "Rate limited"]],
  ["external-log-rate", ["请求太频繁", "Rate limited"]],
  ["external-log-quota", ["宿主日志：额度用完", "Host log: quota exhausted"]],
  ["external-log-auth", ["需要登录", "Sign-in required"]],
  ["external-auth", ["需要登录", "Sign-in required"]],
  ["external-log-other", ["宿主日志里的其他错误", "Other error in the host log"]],
  ["codex-message", ["Codex 报错，不是额度问题", "Codex error, not quota"]],
  ["codex-no-message", ["Codex 失败，没有说明", "Codex failed without a message"]],
  ["antigravity-refused", ["Antigravity 拒绝了这条提示", "Antigravity refused the prompt"]],
  ["deepseek-invalid-outcome", ["DeepSeek 返回了无效结果", "DeepSeek returned an invalid outcome"]],
  ["deepseek-balance", ["DeepSeek 余额用完", "DeepSeek balance used up"]],
  ["not-failed", ["这一轮没有失败", "The turn did not fail"]],
  ["unrecognized", ["原因不明", "Unrecognized"]],
  ["simulated", ["模拟的额度失败", "Simulated quota failure"]],
  ["invalidMetadata", ["会话信息不完整", "Incomplete conversation details"]],
  ["parentsUnverified", ["父子关系没查清", "Parent link not verified"]],
  ["runCapacity", ["同时进行的接力太多", "Too many relays at once"]],
]);

/** The Chinese and English words for a rule name, or `undefined` for a name this page does not know. */
export function ruleLabel(rule: string): readonly [zh: string, en: string] | undefined {
  return RULE_LABELS.get(rule);
}
