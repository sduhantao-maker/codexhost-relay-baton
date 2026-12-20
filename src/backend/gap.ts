import { GAP_CHECK_INTERVAL_MS, GAP_THRESHOLD_MS } from "../core/limits.js";
import type { Clock } from "../core/ports.js";

export interface Gap {
  from: number;
  to: number;
}

/** §6.7. Callers guard any work triggered by the event independently of sampling. */
export function watchGaps(clock: Clock, onGap: (gap: Gap) => void): () => void {
  let previous = clock.now();
  let cancel = clock.setTimeout(tick, GAP_CHECK_INTERVAL_MS);

  function tick(): void {
    const from = previous;
    const to = clock.now();
    previous = to;
    cancel = clock.setTimeout(tick, GAP_CHECK_INTERVAL_MS);
    if (Math.abs(to - from) > GAP_THRESHOLD_MS) onGap({ from, to });
  }

  return () => cancel();
}
