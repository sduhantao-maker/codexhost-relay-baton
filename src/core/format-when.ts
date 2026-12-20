function sameCalendarDay(left: number, right: number): boolean {
  const a = new Date(left);
  const b = new Date(right);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatHM(value: number, lang: "zh" | "en"): string {
  return new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(value);
}

/**
 * D27 (§14, §15). A moment as the words give it, the same in the question on the screen and in the system notice: the time of day when it
 * is the same day as `now` ("14:19"), and else the date and the time ("12月17日 02:05", "Dec 17 02:05"). It is read on the clock of this
 * machine, as the person reads their own.
 */
export function formatWhen(value: number, now: number, lang: "zh" | "en"): string {
  const hm = formatHM(value, lang);
  if (sameCalendarDay(value, now)) return hm;
  const date = new Date(value);
  if (lang === "zh") return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
  const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(date);
  return `${day} ${hm}`;
}
