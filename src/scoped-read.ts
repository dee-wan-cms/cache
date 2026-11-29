import { createRegionalCache, MAX_REGIONAL_VALUE_BYTES } from './d1/regional';
import { limitRegionalDataUntil } from './d1/regional-deadline';
import { createLocalFills, type LocalFill } from './core/local-fill';

export interface ScopedReadOptions<T> {
  namespace: string;
  key: unknown;
  validate: (value: unknown) => value is T;
  ttlMs?: number;
  maxTtlMs?: number;
  maxBytes?: number;
  cache?: Pick<Cache, 'match' | 'put'>;
  now?: () => number;
  refresh?: { aheadMs: number; waitUntil: (task: Promise<void>) => void; load: () => Promise<T> };
}

type PendingRefresh = { valid: boolean; put?: Promise<void> };
const localFills = createLocalFills();
const defaultPending = new Map<string, PendingRefresh>();
const cachePending = new WeakMap<object, Map<string, PendingRefresh>>();
let pendingCount = 0;

function safeIntegerWithin(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}
function validScopedLimits(namespace: string, ttlMs: number, maxTtlMs: number, maxBytes: number): boolean {
  if (!safeIntegerWithin(maxTtlMs, 1, 300_000) || !safeIntegerWithin(ttlMs, 1, maxTtlMs)) return false;
  return typeof namespace === 'string' && !!namespace.trim() && safeIntegerWithin(maxBytes, 1, MAX_REGIONAL_VALUE_BYTES);
}
type RegionalCache = ReturnType<typeof createRegionalCache>;
type RefreshOption<T> = NonNullable<ScopedReadOptions<T>['refresh']>;
type RefreshStart<T> = { pending: Map<string, PendingRefresh>; cacheKey: string; refresh: RefreshOption<T>; regional: RegionalCache; validate: ScopedReadOptions<T>['validate']; ttlMs: number; now: () => number };

function refreshWindowOpen(refresh: RefreshOption<unknown>, ttlMs: number, expires: number, now: () => number): boolean {
  return Number.isSafeInteger(refresh.aheadMs) && refresh.aheadMs > 0 && refresh.aheadMs <= ttlMs && expires - now() <= refresh.aheadMs;
}
function startRefresh<T>({ pending, cacheKey, refresh, regional, validate, ttlMs, now }: RefreshStart<T>): void {
  const owner: PendingRefresh = { valid:true };
  pending.set(cacheKey, owner);
  pendingCount++;
  let accepted = false;
  const task = Promise.resolve().then(async () => {
    if (!accepted) return;
    const started = now();
    const value = await refresh.load();
    if (owner.valid && validate(value)) {
      owner.put = regional.regionalWrite(cacheKey, ttlMs, started, value);
      await owner.put;
    }
  }).catch(() => {}).finally(() => {
    if (pending.get(cacheKey) === owner) pending.delete(cacheKey);
    pendingCount--;
  });
  try { refresh.waitUntil(task); accepted = true; } catch { /* A declined task never starts its loader. */ }
}
function fillInvalid(fill: LocalFill | undefined): boolean {
  return !!fill && !fill.valid;
}
async function olderPutTimedOut(put: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([put.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 1000); })]);
  if (timer !== undefined) clearTimeout(timer);
  return !settled;
}
function scopedRetryValue<T>(retry: { value:unknown; expires:number } | null, validate: (value: unknown) => value is T): { value:T } | null {
  try {
    if (retry && validate(retry.value)) { limitRegionalDataUntil(retry.expires); return { value:retry.value }; }
  } catch { /* Invalid cache values fall through to the source. */ }
  return null;
}

type ScopedSource<T> = { kind:'cached'; value:T } | { kind:'source'; value:T; fill:LocalFill | undefined; bypassWrite:boolean; older:PendingRefresh | undefined; started:number };

export async function cacheReadValue<T>(options: ScopedReadOptions<T>, load: () => Promise<T>): Promise<T> {
  const { namespace, key, validate, ttlMs = 5000, maxTtlMs = 5000, maxBytes = MAX_REGIONAL_VALUE_BYTES, cache, now = () => Date.now() } = options;
  if (!validScopedLimits(namespace, ttlMs, maxTtlMs, maxBytes)) return load();
  let selectedCache = cache;
  if (!selectedCache) { try { selectedCache = caches.default; } catch { /* Cache API is optional. */ } }
  const capturedCache = selectedCache;
  const regional = createRegionalCache(maxTtlMs, maxBytes, { cache: capturedCache ? () => capturedCache : undefined, now });
  const cacheKey = await regional.regionalKey(ttlMs, ['scoped-read-value-v1', namespace, key]);
  const cached = await regional.regionalRead(cacheKey, ttlMs);
  let pending = defaultPending;
  if (capturedCache) {
    const existing = cachePending.get(capturedCache);
    if (existing) pending = existing;
    else { pending = new Map(); cachePending.set(capturedCache, pending); }
  }
  const refreshCached = (entry: { value:unknown; expires:number }): void => {
    const refresh = options.refresh;
    if (!cacheKey || !refresh || !refreshWindowOpen(refresh, ttlMs, entry.expires, now) || pending.has(cacheKey) || localFills.has(capturedCache, cacheKey) || pendingCount >= 1024) return;
    startRefresh({ pending, cacheKey, refresh, regional, validate, ttlMs, now });
  };
  try {
    if (cached && validate(cached.value)) {
      limitRegionalDataUntil(cached.expires);
      refreshCached(cached);
      return cached.value;
    }
  } catch { /* Invalid cache values fall through to the source. */ }
  const loadSource = async (): Promise<ScopedSource<T>> => {
    let fill: LocalFill | undefined;
    let bypassWrite = false;
    if (cacheKey) {
      let result = await localFills.acquire(capturedCache, cacheKey);
      if (result.retry) {
        const retry = await regional.regionalRead(cacheKey, ttlMs);
        const cachedRetry = scopedRetryValue(retry, validate);
        if (cachedRetry) return { kind:'cached', value:cachedRetry.value };
        result = await localFills.acquire(capturedCache, cacheKey);
      }
      fill = result.fill;
      bypassWrite = !fill;
    }
    const older = cacheKey ? pending.get(cacheKey) : undefined;
    if (older) older.valid = false;
    const started = now();
    try {
      const value = await load();
      return { kind:'source', value, fill, bypassWrite, older, started };
    } catch (error) {
      if (fill && cacheKey) localFills.release(capturedCache, cacheKey, fill);
      throw error;
    }
  };
  const writeSource = async ({ value, fill, bypassWrite, older, started }: Extract<ScopedSource<T>, { kind:'source' }>): Promise<void> => {
    if (bypassWrite || fillInvalid(fill) || !validate(value)) return;
    if (older?.put && await olderPutTimedOut(older.put)) return;
    if (fillInvalid(fill)) return;
    if (fill) fill.putting = true;
    await regional.regionalWrite(cacheKey, ttlMs, started, value);
  };
  const fillValue = async (): Promise<T> => {
    const source = await loadSource();
    if (source.kind === 'cached') return source.value;
    try {
      await writeSource(source);
    } catch { /* Validation failure must not change the source result. */ }
    finally {
      if (source.fill && cacheKey) localFills.release(capturedCache, cacheKey, source.fill);
    }
    return source.value;
  };
  return fillValue();
}
