import { readTtlPolicy, validReadTtl, remainingFillWait } from '../core/read-policy';
import { CacheFillTimeoutError, waitForFill, localFillOwner, trackLocalFill } from '../core/wait';
import { boundedValue } from '../core/bounded-value';
import type { D1Database } from '@cloudflare/workers-types';
import { decode, encode, sha256Hex, stableStringify } from '../core/codec';
import { MAX_VALUE_BYTES } from '../core/limits';
import { d1CacheRuntime, type D1CacheRuntime } from './runtime';
import { regionalKey, regionalRead, regionalWrite } from './regional';
import { limitRegionalDataUntil } from './regional-deadline';
import { finishDespiteCancel } from './request-lifetime';
import { wrapD1SessionCacheValue, unwrapD1SessionCacheValue, advanceD1SessionBookmarks, d1SessionBookmarkFloor, trackD1SessionSource, runPrimaryD1SessionSource } from './session';
import type { ReadRequest, ReadResponse } from '../core/types';

const FENCES = ['g'];
const MAX_IDENTITY_BYTES = 32_768;
const MAX_VALUE_SIZE = Math.min(1_500_000, MAX_VALUE_BYTES);

export interface D1ReadOptions<T> {
  key: unknown;
  scope: unknown;
  dependencies?: readonly D1Database[];
  ttlMs?: number;
  maxTtlMs?: number;
  ttlJitterRatio?: number;
  regionalTtlMs?: number;
  cacheable?: (value: T) => boolean;
}

export { boundedValue } from '../core/bounded-value';

export interface Snapshot { runtime: D1CacheRuntime; epoch: number }
export function sameD1CacheDatabase(left: object, right: object): boolean {
  const a = d1CacheRuntime(left);
  const b = d1CacheRuntime(right);
  return !!a && !!b && a.databaseId === b.databaseId && a.generation === b.generation && a.coordinatorIdentity === b.coordinatorIdentity && a.coordinatorName === b.coordinatorName;
}
export async function d1CacheEpoch(database: object): Promise<string | null> {
  const runtime = d1CacheRuntime(database);
  if (!runtime || !runtime.readsEnabled) return null;
  const snapshot = await inspect([runtime]);
  if (!snapshot?.[0]) return null;
  return stableStringify([runtime.databaseId, runtime.generation, snapshot[0].epoch]);
}
export async function clearD1Cache(database: object): Promise<boolean> {
  const runtime = d1CacheRuntime(database);
  if (!runtime) return false;
  await runtime.store.invalidate(FENCES);
  return true;
}
export async function inspect(runtimes: readonly D1CacheRuntime[]): Promise<Snapshot[] | null> {
  if (runtimes.length === 0) return [];
  try {
    const states = await Promise.all(runtimes.map(async (runtime) => {
      if (!runtime.store.inspectFences) return null;
      const state = await runtime.store.inspectFences({ fences: FENCES, generation: runtime.generation });
      const epoch = state.epochs.g;
      if (state.pending !== false || typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return null;
      return { runtime, epoch };
    }));
    return states.some((state) => state === null) ? null : states.filter((state): state is Snapshot => state !== null);
  } catch { return null; }
}

export const sameSnapshots = (a: readonly Snapshot[], b: readonly Snapshot[] | null): boolean =>
  b !== null && a.length === b.length && a.every((item, index) => item.runtime.databaseId === b[index]?.runtime.databaseId && item.runtime.generation === b[index]?.runtime.generation && item.epoch === b[index]?.epoch);

function admitDependency(byId: Map<string, D1CacheRuntime>, primary: D1CacheRuntime, runtime: D1CacheRuntime): boolean {
  const prior = runtime.databaseId === primary.databaseId ? primary : byId.get(runtime.databaseId);
  if (prior && (prior.generation !== runtime.generation || prior.coordinatorIdentity !== runtime.coordinatorIdentity || prior.coordinatorName !== runtime.coordinatorName)) return false;
  if (runtime.databaseId === primary.databaseId) return true;
  if (!runtime.store.inspectFences) return false;
  byId.set(runtime.databaseId, prior ?? runtime);
  return true;
}

export function dependencyRuntimes(database: object, dependencies: readonly object[]): D1CacheRuntime[] | null {
  if (dependencies.length > 32) return null;
  const primary = d1CacheRuntime(database);
  if (!primary || !primary.readsEnabled) return null;
  const byId = new Map<string, D1CacheRuntime>();
  for (const dependency of dependencies) {
    const runtime = d1CacheRuntime(dependency);
    if (!runtime || !runtime.readsEnabled) return null;
    if (!admitDependency(byId, primary, runtime)) return null;
  }
  return [...byId.values()].sort((a, b) => a.databaseId.localeCompare(b.databaseId));
}

function validReadIdentity(options: { scope: unknown; key: unknown }): boolean {
  return !(options.scope === undefined || options.scope === null || !boundedValue(options.scope, MAX_IDENTITY_BYTES, true) || !boundedValue(options.key, MAX_IDENTITY_BYTES, true));
}

export function admitD1RegionalHit(hit: Awaited<ReturnType<typeof regionalRead>>, primary: D1CacheRuntime, dependencies: readonly D1CacheRuntime[]) {
  if (!hit) return null;
  const cached = unwrapD1SessionCacheValue(hit.value, [primary, ...dependencies].map((item) => item.databaseId));
  if (!cached) return null;
  if (cached.bookmarks) advanceD1SessionBookmarks(cached.bookmarks);
  limitRegionalDataUntil(hit.expires);
  return cached;
}

export function cacheD1Read<T>(database: D1Database, options: D1ReadOptions<T>, load: () => Promise<T>): Promise<T> {
  return finishDespiteCancel(cacheD1ReadInternal(database, options, load, false));
}

type FillHit = Extract<ReadResponse, { kind:'hit' }>;
type FillMiss = Extract<ReadResponse, { kind:'miss' }>;

interface ReadRun<T> {
  database: D1Database;
  options: D1ReadOptions<T>;
  load: () => Promise<T>;
  primary: D1CacheRuntime;
  runtimes: D1CacheRuntime[];
  regionalIdentities: unknown[][];
  ttlPolicy: ReturnType<typeof readTtlPolicy>['ttlPolicy'];
  ttl: number;
  source: () => Promise<T>;
  regional: string | null;
  started: number;
  fallbackOwner: boolean;
  pendingOwner: boolean;
  waitDeadline?: number;
}

interface Coordination<T> {
  run: ReadRun<T>;
  snapshot: Snapshot[];
  key: string;
  request: ReadRequest;
  deadline: number;
  localIdentity: object;
  localKey: string;
}

function readableRuntime(primary: D1CacheRuntime | undefined, policy: ReturnType<typeof readTtlPolicy>, options: { scope: unknown; key: unknown }): primary is D1CacheRuntime {
  return !!primary && primary.readsEnabled && validReadTtl(policy) && validReadIdentity(options);
}

function regionalReadKey<T>(options: D1ReadOptions<T>, ttlPolicy: ReadRun<T>['ttlPolicy'], regionalIdentities: unknown[][]): Promise<string | null> | null {
  if (!regionalIdentities.every((identity) => identity[3])) return null;
  return regionalKey(options.regionalTtlMs, ['d1-read', d1SessionBookmarkFloor() ? 'session-v1' : null, options.regionalTtlMs, regionalIdentities, options.scope, options.key, ...ttlPolicy]);
}

function d1ReadIdentity<T>(primary: D1CacheRuntime, snapshot: readonly Snapshot[], options: D1ReadOptions<T>, ttlPolicy: ReadRun<T>['ttlPolicy']): string | null {
  try {
    const identity = stableStringify(['d1-read-v1', d1SessionBookmarkFloor() ? 'session-v1' : null, primary.databaseId, primary.generation, options.scope, options.key, snapshot.map(({ runtime, epoch }) => [runtime.databaseId, runtime.generation, epoch]), ...ttlPolicy]);
    return new TextEncoder().encode(identity).byteLength > MAX_IDENTITY_BYTES ? null : identity;
  } catch { return null; }
}

async function d1ReadKey(identity: string): Promise<string | null> {
  try { return `d1:${await sha256Hex(identity)}`; } catch { return null; }
}

const retryRead = <T>(run: ReadRun<T>, fallbackOwner: boolean, deadline: number, pendingOwner = false): Promise<T> =>
  cacheD1ReadInternal(run.database, run.options, run.load, fallbackOwner, deadline, pendingOwner);

const isFillOwner = <T>(run: ReadRun<T>): boolean => run.fallbackOwner || run.pendingOwner;

async function unavailableRead<T>(run: ReadRun<T>): Promise<T> {
  const { primary, options, ttlPolicy, regionalIdentities, waitDeadline } = run;
  if (isFillOwner(run)) {
    if (waitDeadline !== undefined && Date.now() >= waitDeadline) throw new CacheFillTimeoutError();
    return run.source();
  }
  let fallbackKey: string;
  try { fallbackKey = `dependency:${await sha256Hex(stableStringify([primary.databaseId, primary.generation, regionalIdentities, options.scope, options.key, ...ttlPolicy]))}`; }
  catch { return run.source(); }
  const deadline = waitDeadline ?? Date.now() + 30_000;
  const remaining = remainingFillWait(deadline);
  return localFillOwner(primary.store.coordinationIdentity ?? primary.store, fallbackKey, remaining, () => retryRead(run, true, deadline));
}

function fallbackFresh<T>(c: Coordination<T>): Promise<T> {
  const remaining = remainingFillWait(c.deadline);
  if (isFillOwner(c.run)) return c.run.source();
  return localFillOwner(c.localIdentity, `${c.localKey}:fresh`, remaining, () => retryRead(c.run, true, c.deadline));
}

function pendingFresh<T>(c: Coordination<T>): Promise<T> {
  if (isFillOwner(c.run)) return c.run.source();
  const remaining = remainingFillWait(c.deadline);
  return localFillOwner(c.localIdentity, `${c.localKey}:fresh`, remaining, () => retryRead(c.run, false, c.deadline, true));
}

async function waitForFillOrNull<T>(c: Coordination<T>, request: ReadRequest): Promise<ReadResponse | null> {
  try { return await waitForFill(c.run.primary.store, request, c.deadline); }
  catch (error) { if (error instanceof CacheFillTimeoutError) throw error; return null; }
}

async function promoteHit<T>(c: Coordination<T>, response: FillHit): Promise<{ hit:true; value:unknown } | { hit:false }> {
  const { run, snapshot } = c;
  try {
    const raw: unknown = decode(JSON.parse(response.value));
    const cached = unwrapD1SessionCacheValue(raw, [run.primary, ...run.runtimes].map((runtime) => runtime.databaseId));
    const value = cached?.value;
    if (cached && boundedValue(value, MAX_VALUE_SIZE, false) && sameSnapshots(snapshot, await inspect(run.runtimes))) {
      if (cached.bookmarks) advanceD1SessionBookmarks(cached.bookmarks);
      await regionalWrite(run.regional, run.options.regionalTtlMs, run.started, raw);
      return { hit:true, value };
    }
  } catch { /* Invalid cached values are read from the source. */ }
  return { hit:false };
}

function nextRejectedValue(value: string, rejected: string | undefined, deadline: number): string {
  if (value === rejected || Date.now() >= deadline) throw new CacheFillTimeoutError();
  return value;
}

const cacheableSource = <T>(run: ReadRun<T>, value: T): boolean =>
  value !== null && value !== undefined && boundedValue(value, MAX_VALUE_SIZE, false) && (run.options.cacheable?.(value) ?? true);

const sessionCacheRejected = (cachedValue: unknown): boolean =>
  !!cachedValue && typeof cachedValue === 'object' && Reflect.get(cachedValue, 'd1SessionCache') === 0;

async function storeEncodedValue<T>(c: Coordination<T>, lockToken: string, epochs: Record<string, number>, cachedValue: unknown): Promise<void> {
  const { run, snapshot } = c;
  const text = JSON.stringify(encode(cachedValue));
  if (new TextEncoder().encode(text).byteLength > MAX_VALUE_SIZE || !sameSnapshots(snapshot, await inspect(run.runtimes))) return;
  const written = await run.primary.store.write({ key: c.key, lockToken, snapshot: epochs, ttlMs: run.ttl, softTtlMs: run.ttl, value: text });
  if (run.regional && written.ok && sameSnapshots(snapshot, await inspect(run.runtimes))) await regionalWrite(run.regional, run.options.regionalTtlMs, run.started, cachedValue);
}

async function persistSourceValue<T>(c: Coordination<T>, lockToken: string, epochs: Record<string, number>, value: T, bookmarks: Parameters<typeof wrapD1SessionCacheValue>[1]): Promise<void> {
  if (!cacheableSource(c.run, value)) return;
  const cachedValue = wrapD1SessionCacheValue(value, bookmarks);
  if (sessionCacheRejected(cachedValue)) return;
  await storeEncodedValue(c, lockToken, epochs, cachedValue);
}

async function fillAndStore<T>(c: Coordination<T>, lockToken: string, epochs: Record<string, number>): Promise<T> {
  const { primary, source } = c.run;
  try {
    const tracked = await trackD1SessionSource(source);
    const value = tracked.value;
    try { await persistSourceValue(c, lockToken, epochs, value, tracked.bookmarks); } catch { /* The source result remains authoritative when caching fails. */ }
    return value;
  } finally {
    try { await primary.store.release({ key: c.key, lockToken }); } catch { /* The lock expires if the coordinator cannot be reached. */ }
  }
}

function settleMiss<T>(c: Coordination<T>, result: FillMiss): Promise<T> {
  if (result.pending) return pendingFresh(c);
  const { lockToken, epochs } = result;
  if (!lockToken) return c.run.source();
  return trackLocalFill(c.localIdentity, c.localKey, c.request.lockMs, () => fillAndStore(c, lockToken, epochs));
}

async function readThroughFill<T>(c: Coordination<T>): Promise<T> {
  let result = await waitForFillOrNull(c, c.request);
  let rejected: string | undefined;
  while (result?.kind === 'hit') {
    const cached = await promoteHit(c, result);
    if (cached.hit) return cached.value as T;
    rejected = nextRejectedValue(result.value, rejected, c.deadline);
    result = await waitForFillOrNull(c, { ...c.request, rejectValue:result.value });
  }
  if (!result) return fallbackFresh(c);
  return settleMiss(c, result);
}

function coordinatedRead<T>(run: ReadRun<T>, snapshot: Snapshot[], key: string): Promise<T> {
  const request: ReadRequest = { key, fences:FENCES, generation:run.primary.generation, lockMs:30_000, refresh:false };
  return readThroughFill({ run, snapshot, key, request, deadline: run.waitDeadline ?? Date.now() + request.lockMs, localIdentity: run.primary.store.coordinationIdentity ?? run.primary.store, localKey: JSON.stringify([request.generation, key]) });
}

async function cacheD1ReadInternal<T>(database: D1Database, options: D1ReadOptions<T>, load: () => Promise<T>, fallbackOwner: boolean, waitDeadline?: number, pendingOwner = false): Promise<T> {
  const primary = d1CacheRuntime(database);
  const policy = readTtlPolicy(options);
  if (!readableRuntime(primary, policy, options)) return load();
  const source = () => runPrimaryD1SessionSource(load);
  const runtimes = dependencyRuntimes(database, options.dependencies ?? []);
  if (!runtimes) return source();
  const regionalIdentities = [primary, ...runtimes].map((runtime) => [runtime.databaseId, runtime.generation, runtime.coordinatorName, runtime.regionalIdentity]);
  const pendingRegional = regionalReadKey(options, policy.ttlPolicy, regionalIdentities);
  const regional = pendingRegional ? await pendingRegional : null;
  const hit = await regionalRead(regional, options.regionalTtlMs);
  const regionalHit = admitD1RegionalHit(hit, primary, runtimes);
  if (regionalHit) return regionalHit.value as T;
  const run: ReadRun<T> = { database, options, load, primary, runtimes, regionalIdentities, ttlPolicy: policy.ttlPolicy, ttl: policy.ttl, source, regional, started: Date.now(), fallbackOwner, pendingOwner, waitDeadline };
  const snapshot = await inspect(runtimes);
  if (!snapshot) return unavailableRead(run);
  const identity = d1ReadIdentity(primary, snapshot, options, policy.ttlPolicy);
  if (identity === null) return load();
  const key = await d1ReadKey(identity);
  if (key === null) return load();
  return coordinatedRead(run, snapshot, key);
}
