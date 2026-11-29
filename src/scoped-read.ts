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

function validScopedLimits(namespace: string, ttlMs: number, maxTtlMs: number, maxBytes: number): boolean {
  if (!Number.isSafeInteger(maxTtlMs) || maxTtlMs < 1 || maxTtlMs > 300_000 || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > maxTtlMs) return false;
  if (typeof namespace !== 'string' || !namespace.trim() || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_REGIONAL_VALUE_BYTES) return false;
  return true;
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
    if (cacheKey && refresh && Number.isSafeInteger(refresh.aheadMs) && refresh.aheadMs > 0 && refresh.aheadMs <= ttlMs && entry.expires - now() <= refresh.aheadMs && !pending.has(cacheKey) && !localFills.has(capturedCache, cacheKey) && pendingCount < 1024) {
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
  const fillValue = async (): Promise<T> => {
    const source = await loadSource();
    if (source.kind === 'cached') return source.value;
    const { value, fill, bypassWrite, older, started } = source;
    try {
      if (bypassWrite || (fill && !fill.valid) || !validate(value)) return value;
      if (older?.put) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settled = await Promise.race([older.put.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 1000); })]);
        if (timer !== undefined) clearTimeout(timer);
        if (!settled) return value;
      }
      if (fill && !fill.valid) return value;
      if (fill) fill.putting = true;
      await regional.regionalWrite(cacheKey, ttlMs, started, value);
    } catch { /* Validation failure must not change the source result. */ }
    finally {
      if (fill && cacheKey) localFills.release(capturedCache, cacheKey, fill);
    }
    return value;
  };
  return fillValue();
}
