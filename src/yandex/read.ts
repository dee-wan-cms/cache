import { readTtlPolicy, validReadTtl, remainingFillWait } from '../core/read-policy';
import { CacheFillTimeoutError, waitForFill, localFillOwner, trackLocalFill } from '../core/wait';
import type { CacheStore, ReadResponse } from '../core/types';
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

type FillResult = Awaited<ReturnType<typeof waitForFill>>;
type ReadPolicy = ReturnType<typeof readTtlPolicy>;
type StoredRead = { key: string; identity: string; token: string; epochs: ReadResponse['epochs']; ttl: number };

function readInputsValid(policy: ReadPolicy, options: { scope: unknown; key: unknown }): boolean {
  return validReadTtl(policy) && validReadIdentity(options);
}
async function readIdentityKey(options: { scope: unknown; key: unknown }, ttlPolicy: ReadPolicy['ttlPolicy']): Promise<{ identity: string; key: string } | null> {
  try {
    const identity = stableStringify([options.scope, options.key, ...ttlPolicy]);
    return { identity, key: `read:${await sha256Hex(identity)}` };
  } catch { return null; }
}
async function settleReadFill(store: CacheStore, key: string, deadline: number): Promise<FillResult | null> {
  try { return await waitForFill(store, { key, fences: ['g'], lockMs: 30000, refresh: false }, deadline); } catch (error) { if (error instanceof CacheFillTimeoutError) throw error; return null; }
}
function cacheableSourceValue<T>(value: T, options: Pick<YandexReadOptions<T>, 'cacheable'>): boolean {
  return value !== null && value !== undefined && boundedValue(value, 1500000, false) && (options.cacheable?.(value) ?? true);
}
async function storeReadValue<T>(store: CacheStore, stored: StoredRead, value: T, options: Pick<YandexReadOptions<T>, 'cacheable'>): Promise<void> {
  try {
    if (!cacheableSourceValue(value, options)) return;
    const text = JSON.stringify([stored.identity, encode(value)]);
    if (new TextEncoder().encode(text).byteLength <= 1500000) await store.write({ key: stored.key, lockToken: stored.token, snapshot: stored.epochs, ttlMs: stored.ttl, softTtlMs: stored.ttl, value: text });
  } catch { /* The source value remains authoritative. */ }
}
async function loadAndStoreRead<T>(store: CacheStore, stored: StoredRead, options: YandexReadOptions<T>, load: () => Promise<T>): Promise<T> {
  try {
    const value = await load();
    await storeReadValue(store, stored, value, options);
    return value;
  } finally {
    try { await store.release({ key: stored.key, lockToken: stored.token }); } catch { /* The lock expires. */ }
  }
}
function readHit<T>(result: Extract<FillResult, { kind:'hit' }>, identity: string, load: () => Promise<T>): Promise<T> | T {
  const cached = cachedReadValue(result, identity);
  return cached ? cached.value as T : load();
}

async function yandexCacheReadInternal<T>(store: CacheStore, options: YandexReadOptions<T>, load: () => Promise<T>, fallbackOwner: boolean, waitDeadline?: number, pendingOwner = false): Promise<T> {
  const policy = readTtlPolicy(options);
  const { ttlPolicy, ttl } = policy;
  if (!readInputsValid(policy, options)) return load();
  const derived = await readIdentityKey(options, ttlPolicy);
  if (!derived) return load();
  const { identity, key } = derived;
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
  const result = await settleReadFill(store, key, deadline);
  if (!result) return unavailable();
  if (result.kind === 'hit') return readHit(result, identity, load);
  if (result.pending) return pendingRead();
  if (!result.lockToken) return load();
  const stored: StoredRead = { key, identity, token: result.lockToken, epochs: result.epochs, ttl };
  return trackLocalFill(localIdentity, localKey, 30000, () => loadAndStoreRead(store, stored, options, load));
}
