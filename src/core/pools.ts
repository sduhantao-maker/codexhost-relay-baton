import { MAX_PERSISTED_ID_CHARS, POOL_RETRY_BACKOFF_MS } from "./limits.js";
import type { Baton, Classification, PersistedState, PoolState, Step } from "./model.js";

export type PoolTable = Pick<PersistedState, "pools" | "poolCounter">;

export function poolName(step: Pick<Step, "pool" | "harnessId">): string {
  return step.pool ?? step.harnessId;
}

export function getPool(pools: Readonly<PoolTable["pools"]>, name: string): PoolState | undefined {
  return Object.hasOwn(pools, name) ? pools[name] : undefined;
}

/**
 * D27 (§12.2). The name of the pool of one model of a pool: the pool, a colon, the model. A pool name is any stored id (the store checks
 * only its length), so the colon needs no new rule. `undefined` when the name would be longer than a stored id.
 */
export function modelPoolName(pool: string, modelId: string): string | undefined {
  const name = `${pool}:${modelId}`;
  return name.length <= MAX_PERSISTED_ID_CHARS ? name : undefined;
}

/** D27. The pool a failure marks: the pool of the model it names, or the baton's own pool when it names none (or the name cannot be kept). */
export function failurePool(pool: string, failure: Pick<Classification, "modelId">): string {
  return (failure.modelId !== undefined && modelPoolName(pool, failure.modelId)) || pool;
}

/** D27. The pools a baton used: the step's pool and the pool of the model it ran on. */
export function ownPoolNames(pool: string, modelId?: string): string[] {
  const model = modelId === undefined ? undefined : modelPoolName(pool, modelId);
  return model === undefined ? [pool] : [pool, model];
}

/** D27. The highest version among the pools a start will use, the version a later mark is told from; 0 when there is no mark on them. */
export function ownPoolVersion(pools: Readonly<PoolTable["pools"]>, pool: string, modelId?: string): number {
  return Math.max(0, ...ownPoolNames(pool, modelId).map((name) => getPool(pools, name)?.version ?? 0));
}

/**
 * D27 (§12.2). The model whose pool the failure of this baton marked, and when it comes back: the pool named by the baton's pool and a
 * colon, marked at the very time the baton ended (the time the failure was seen, which is what a mark is dated with), and not recovered
 * yet. W27: another failure on the same model dates that mark anew, so the model that the baton names then finds it by name, for a quota
 * failure that left the agent's own pool alone (one that names no model marks that pool instead). The question on the screen and the
 * system notice that the relay goes ahead both ask this, so they say the same.
 */
export function modelLimitOf(
  baton: { harnessId: string; pool?: string; endedAt?: number; modelId?: string; outcome?: Baton["outcome"] },
  pools: Readonly<PoolTable["pools"]>, now: number,
): { modelId: string; retryAt: number } | undefined {
  if (baton.endedAt === undefined) return undefined;
  const own = baton.pool ?? baton.harnessId;
  const comesBack = (pool: PoolState) => pool.retryAt > now && !pool.noAutoRecovery;
  const prefix = `${own}:`;
  for (const [key, pool] of Object.entries(pools)) {
    if (key.length > prefix.length && key.startsWith(prefix) && pool.exhaustedAt === baton.endedAt && comesBack(pool)) {
      return { modelId: key.slice(prefix.length), retryAt: pool.retryAt };
    }
  }
  if (baton.modelId === undefined || baton.outcome !== "quota" || getPool(pools, own)?.exhaustedAt === baton.endedAt) return undefined;
  const name = modelPoolName(own, baton.modelId);
  const pool = name === undefined ? undefined : getPool(pools, name);
  return pool && comesBack(pool) ? { modelId: baton.modelId, retryAt: pool.retryAt } : undefined;
}

export function isPoolAvailable(pool: PoolState | undefined, now: number): boolean {
  return pool === undefined || (!pool.noAutoRecovery && pool.retryAt <= now);
}

/**
 * W27 (D30, §6.4). What holds the conversation that started a run back from carrying on in itself: the pool of its agent
 * (`batons[0].pool`) and, when its failure named a model (`batons[0].modelId`), the pool of that model. Both are taken by name, so a mark
 * that another run puts on the same model's pool holds it too. Both have to be free, so the time is the later of the two, and a mark
 * that does not recover by itself holds it for good. `undefined` when it is free now.
 */
export function originHold(
  baton: { pool: string; modelId?: string }, pools: Readonly<PoolTable["pools"]>, now: number,
): { retryAt?: number; noAutoRecovery?: true } | undefined {
  const held = ownPoolNames(baton.pool, baton.modelId).flatMap((name) => {
    const pool = getPool(pools, name);
    return pool && !isPoolAvailable(pool, now) ? [pool] : [];
  });
  if (held.some((pool) => pool.noAutoRecovery)) return { noAutoRecovery: true };
  return held.length === 0 ? undefined : { retryAt: Math.max(...held.map((pool) => pool.retryAt)) };
}

export function markPool(
  state: PoolTable,
  name: string,
  failure: Partial<Classification>,
  failedAt: number,
  now: number,
): PoolTable {
  const previous = getPool(state.pools, name);
  if (previous && failedAt < previous.exhaustedAt) return state;

  const version = state.poolCounter + 1;
  const tries = (previous?.tries ?? 0) + 1;
  const backoff = POOL_RETRY_BACKOFF_MS[tries - 1] ?? POOL_RETRY_BACKOFF_MS[3];
  const pool: PoolState = {
    version,
    exhaustedAt: failedAt,
    retryAt: failure.resetsAt ?? Math.max(previous?.retryAt ?? -Infinity, now + backoff),
    tries,
    ...(previous?.noAutoRecovery || failure.noAutoRecovery ? { noAutoRecovery: true } : {}),
  };
  return { pools: { ...state.pools, [name]: pool }, poolCounter: version };
}

function removePool(state: PoolTable, name: string): PoolTable {
  const pools = { ...state.pools };
  delete pools[name];
  return { pools, poolCounter: state.poolCounter + 1 };
}

/** The caller has already confirmed that the baton ran for the stability window. */
export function clearPoolAfterSuccess(state: PoolTable, name: string, versionSeen: number): PoolTable {
  const pool = getPool(state.pools, name);
  return pool && pool.version === versionSeen && !pool.noAutoRecovery ? removePool(state, name) : state;
}

export function clearPoolManually(
  state: PoolTable,
  name: string,
  expectVersion: number,
): { status: "cleared" | "stale"; state: PoolTable } {
  return getPool(state.pools, name)?.version === expectVersion
    ? { status: "cleared", state: removePool(state, name) }
    : { status: "stale", state };
}
