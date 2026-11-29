import { readTtlPolicy, validReadTtl, remainingFillWait } from '../core/read-policy';
import { CacheFillTimeoutError, waitForFill, localFillOwner, trackLocalFill } from '../core/wait';
import type { CacheStore } from '../core/types';
import { boundedValue } from '../core/bounded-value';
import { decode, encode, sha256Hex, stableStringify } from '../core/codec';

type YandexReadOptions<T> = { key: unknown; scope: unknown; ttlMs?: number; maxTtlMs?: number; ttlJitterRatio?: number; cacheable?: (value: T) => boolean };

function validReadIdentity(options: { scope: unknown; key: unknown }): boolean {
  return !(options.scope === null || options.scope === undefined || !boundedValue(options.scope, 32768, true) || !boundedValue(options.key, 32768, true));
}
function cachedReadValue(response: Extract<Awaited<ReturnType<typeof waitForFill>>, { kind:'hit' }>, identity: string): { value:unknown } | null {
  try {
    const envelope: unknown = JSON.parse(response.value);
    if (Array.isArray(envelope) && envelope.length === 2 && envelope[0] === identity) {
      const value = decode(envelope[1]);
      if (boundedValue(value, 1500000, false)) return { value };
    }
  } catch { /* Invalid cache entries fall back to the source. */ }
  return null;
}

export function yandexCacheRead<T>(store: CacheStore, options: YandexReadOptions<T>, load: () => Promise<T>): Promise<T> {
  return yandexCacheReadInternal(store, options, load, false);
}

async function yandexCacheReadInternal<T>(store: CacheStore, options: YandexReadOptions<T>, load: () => Promise<T>, fallbackOwner: boolean, waitDeadline?: number, pendingOwner = false): Promise<T> {
  const policy = readTtlPolicy(options);
  const { ttlPolicy, ttl } = policy;
  if (!validReadTtl(policy) || !validReadIdentity(options)) return load();
  let identity: string;
  let key: string;
  try { identity = stableStringify([options.scope, options.key, ...ttlPolicy]); key = `read:${await sha256Hex(identity)}`; } catch { return load(); }
  const localIdentity = store.coordinationIdentity ?? store;
  const localKey = JSON.stringify(['', key]);
  const deadline = waitDeadline ?? Date.now() + 30000;
  const unavailable = (): Promise<T> => {
    const remaining = remainingFillWait(deadline);
    if (fallbackOwner || pendingOwner) return load();
    return localFillOwner(localIdentity, `${localKey}:fresh`, remaining, () => yandexCacheReadInternal(store, options, load, true, deadline));
  };
  const pendingRead = (): Promise<T> => {
    if (pendingOwner || fallbackOwner) return load();
    const remaining = remainingFillWait(deadline);
    return localFillOwner(localIdentity, `${localKey}:fresh`, remaining, () => yandexCacheReadInternal(store, options, load, false, deadline, true));
  };
  let result;
  try { result = await waitForFill(store, { key, fences: ['g'], lockMs: 30000, refresh: false }, deadline); } catch (error) { if (error instanceof CacheFillTimeoutError) throw error; return unavailable(); }
  if (result.kind === 'hit') {
    const cached = cachedReadValue(result, identity);
    return cached ? cached.value as T : load();
  }
  if (result.pending) return pendingRead();
  if (!result.lockToken) return load();
  const token = result.lockToken;
  return trackLocalFill(localIdentity, localKey, 30000, async () => {
  try {
    const value = await load();
    try {
      if (value !== null && value !== undefined && boundedValue(value, 1500000, false) && (options.cacheable?.(value) ?? true)) {
        const text = JSON.stringify([identity, encode(value)]);
        if (new TextEncoder().encode(text).byteLength <= 1500000) await store.write({ key, lockToken: token, snapshot: result.epochs, ttlMs: ttl, softTtlMs: ttl, value: text });
      }
    } catch { /* The source value remains authoritative. */ }
    return value;
  } finally {
    try { await store.release({ key, lockToken: token }); } catch { /* The lock expires. */ }
  }
  });
}
