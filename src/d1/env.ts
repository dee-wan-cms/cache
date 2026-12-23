import { extendPrismaClient } from '../core/prisma-client';
import { CacheFillTimeoutError, localFillOwner } from '../core/wait';
import { D1_BOOKMARK_HEADER, serializeD1Bookmarks } from './bookmarks';
import { createDurableObjectStore } from '../cloudflare/store';
import type { CoordinatorLocationHint } from '../cloudflare/store-options';
import type { CacheCoordinator } from '../cloudflare/coordinator';
import { fenceD1Writes } from './adapter';
import { isD1BindingName, type D1CacheProfile } from './profile';
import { createCacheExtension } from '../core/extension';
import type { CacheStore, DecimalConstructor, GeneratedCacheConfig } from '../core/types';
import { sha256Hex, stableStringify } from '../core/codec';
import { boundedValue, dependencyRuntimes, inspect, sameSnapshots, admitD1RegionalHit, type Snapshot } from './read';
import { d1CacheRuntime, registerD1CacheRuntime, type D1CacheRuntime } from './runtime';
import { boundedD1Store } from './bounded-store';
import { regionalKey, regionalRead, regionalWrite } from './regional';
import { finishDespiteCancel } from './request-lifetime';
import { readTargets } from '../core/targets';
import { registerD1SessionAlias, d1SessionBookmarkFloor, wrapD1SessionCacheValue, unwrapD1SessionCacheValue, advanceD1SessionBookmarks, trackD1SessionSource, d1SessionResponseBookmarks, runIsolatedD1Session, withD1SessionAnchor } from './session';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hints = new Set(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me']);
const wrapped = new WeakMap<object, WeakMap<D1Database, Map<string, D1Database>>>();
export function createD1CacheRuntime(database: D1Database, options: { store: CacheStore; databaseId: string; generation: string; readsEnabled?: boolean; profile: D1CacheProfile; coordinatorIdentity?: object; coordinatorName?: string; regionalIdentity?: string }): D1Database {
  const { generation, databaseId, profile, readsEnabled = true } = options;
  const store = boundedD1Store(options.store);
  const fenced = fenceD1Writes(database, { store, generation, policy: profile });
  registerD1SessionAlias(fenced, database);
  registerD1CacheRuntime(fenced, { store, generation, databaseId, readsEnabled, readModels: profile.readModels, coordinatorIdentity: options.coordinatorIdentity ?? options.store, coordinatorName: options.coordinatorName ?? '', regionalIdentity: options.regionalIdentity });
  return fenced;
}

function databaseIdentities(rawIds: string, profile: D1CacheProfile): [string, unknown][] {
  let ids: unknown;
  try { ids = JSON.parse(rawIds); } catch { throw new Error(`Invalid ${profile.envPrefix}_DATABASE_IDS`); }
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)) throw new Error(`Invalid ${profile.envPrefix}_DATABASE_IDS`);
  const map = Object.entries(ids);
  if (map.some(([key, id]) => !isD1BindingName(key, profile) || typeof id !== 'string' || !uuid.test(id))) throw new Error('Invalid cache database identity');
  return map;
}
function requiredCacheInputs(value: (suffix: string) => unknown, profile: D1CacheProfile) {
  const namespace = value('COORDINATOR');
  const rawIds = value('DATABASE_IDS');
  const generation = value('GENERATION');
  if (!namespace || typeof namespace !== 'object' || typeof Reflect.get(namespace, 'idFromName') !== 'function' || typeof Reflect.get(namespace, 'get') !== 'function' || typeof rawIds !== 'string' || typeof generation !== 'string' || !generation.trim())
    throw new Error(`${profile.envPrefix} requires coordinator, database identities and generation`);
  if (generation.length > 256) throw new Error(`Invalid ${profile.envPrefix}_GENERATION`);
  return { namespace, rawIds, generation };
}
function enabledFlag(enabled: unknown, profile: D1CacheProfile): boolean {
  if (enabled === undefined || enabled === 'false') return false;
  if (enabled !== 'true') throw new Error(`Invalid ${profile.envPrefix}_ENABLED`);
  return true;
}
function readsEnabledFlag(reads: unknown, profile: D1CacheProfile): boolean {
  if (reads !== undefined && reads !== 'true' && reads !== 'false') throw new Error(`Invalid ${profile.envPrefix}_READS_ENABLED`);
  return reads !== 'false';
}
function locationHintOf(raw: unknown, profile: D1CacheProfile): string {
  const locationHint = raw ?? 'weur';
  if (typeof locationHint !== 'string' || !hints.has(locationHint)) throw new Error(`Invalid ${profile.envPrefix}_LOCATION_HINT`);
  return locationHint;
}
function cacheEnvironmentSettings(env: object, profile: D1CacheProfile) {
  const value = (suffix: string): unknown => Reflect.get(env, `${profile.envPrefix}_${suffix}`);
  if (!enabledFlag(value('ENABLED'), profile)) return null;
  const readsEnabled = readsEnabledFlag(value('READS_ENABLED'), profile);
  const { namespace, rawIds, generation } = requiredCacheInputs(value, profile);
  const map = databaseIdentities(rawIds, profile);
  const locationHint = locationHintOf(value('LOCATION_HINT'), profile);
  const identities = new Map(map);
  return { namespace, generation, readsEnabled, locationHint, identities };
}
type EnvironmentSettings = NonNullable<ReturnType<typeof cacheEnvironmentSettings>>;
function installedDatabase(namespace: object, database: D1Database, databaseId: string, settings: EnvironmentSettings, profile: D1CacheProfile): D1Database {
  const { generation, locationHint, readsEnabled } = settings;
  const cacheKey = JSON.stringify([databaseId, generation, locationHint, readsEnabled, profile]);
  let databases = wrapped.get(namespace);
  if (!databases) { databases = new WeakMap(); wrapped.set(namespace, databases); }
  let versions = databases.get(database);
  if (!versions) { versions = new Map(); databases.set(database, versions); }
  let cached = versions.get(cacheKey);
  if (!cached) {
    const coordinatorName = `${profile.coordinatorNamePrefix}${databaseId}`;
    const store = createDurableObjectStore(namespace as DurableObjectNamespace<CacheCoordinator>, { name: coordinatorName, locationHint: locationHint as CoordinatorLocationHint });
    cached = createD1CacheRuntime(database, { store, generation, databaseId, readsEnabled, profile, coordinatorIdentity: namespace, coordinatorName, regionalIdentity: (namespace as DurableObjectNamespace<CacheCoordinator>).idFromName(coordinatorName).toString() });
    versions.set(cacheKey, cached);
  }
  return cached;
}
function cacheBinding(key: string, database: D1Database, settings: EnvironmentSettings, profile: D1CacheProfile): D1Database | undefined {
  if (profile.bindingPrefixes.some((prefix) => key.startsWith(prefix)) && !isD1BindingName(key, profile)) throw new Error(`Invalid cache binding: ${key}`);
  if (!isD1BindingName(key, profile)) return undefined;
  const id = settings.identities.get(key);
  if (typeof id !== 'string' || !database || typeof database.prepare !== 'function') throw new Error(`Cache missing D1 identity or binding: ${key}`);
  const databaseId = id.toLowerCase();
  return installedDatabase(settings.namespace, database, databaseId, settings, profile);
}

export function cacheD1Env<T extends object>(env: T, profile: D1CacheProfile): T {
  const settings = cacheEnvironmentSettings(env, profile);
  if (!settings) return env;
  const scoped = { ...env };
  for (const name of profile.bindingNames) if (!Reflect.has(env, name)) throw new Error(`Cache missing D1 binding: ${name}`);
  for (const [key, database] of Object.entries(env)) {
    const cached = cacheBinding(key, database, settings, profile);
    if (cached) Reflect.set(scoped, key, cached);
  }
  return scoped;
}

export function wrapD1Handler<Event, Env extends object, Context, Result>(handler: (event: Event, env: Env, context: Context) => Result, profile: D1CacheProfile): (event: Event, env: Env, context: Context) => Result {
  return (event, env, context) => handler(event, cacheD1Env(env, profile), context);
}

export interface D1PrismaCacheOptions {
  scope: unknown;
  dependencies?: readonly D1Database[];
  keyArgs?: (args: unknown) => unknown;
  validateQuery?: (model: string, operation: string, args: unknown) => void;
  regionalTtlMs?: number;
  regionalModels?: readonly string[];
  waitUntil?: (promise: Promise<unknown>) => void;
}

type PrismaCacheEvidence = {
  verifiedHit: boolean;
  hitBookmarks?: Record<string, string>;
  verifiedWrite: boolean;
  sourceBookmarks?: Record<string, string>;
};
function prismaScopedStore(runtime: D1CacheRuntime, dependencies: readonly D1CacheRuntime[], snapshot: readonly Snapshot[], evidence: PrismaCacheEvidence): CacheStore {
  const store: CacheStore = { ...runtime.store, coordinationIdentity: runtime.store.coordinationIdentity ?? runtime.store,
    async write(request) {
      const wrapped = d1SessionBookmarkFloor() ? (evidence.sourceBookmarks ? { d1SessionCache:1, bookmarks:evidence.sourceBookmarks, value:request.value } : { d1SessionCache:0 }) : request.value;
      if (wrapped && typeof wrapped === 'object' && Reflect.get(wrapped, 'd1SessionCache') === 0) {
        await runtime.store.release({ key: request.key, lockToken: request.lockToken });
        return { ok:false, reason:'invalid' };
      }
      const value = typeof wrapped === 'string' ? wrapped : JSON.stringify(wrapped);
      const result = await runtime.store.write({ ...request, value });
      evidence.verifiedWrite = result.ok;
      return result;
    },
    async read(request) {
      const result = await runtime.store.read(request);
      if (result.kind !== 'hit') return result;
      if (!sameSnapshots(snapshot, await inspect(dependencies))) return { kind: 'miss', epochs: result.epochs, lockHeldForMs: null, lockToken: null, pending: true };
      if (!d1SessionBookmarkFloor()) { evidence.verifiedHit = true; return result; }
      let cached;
      try { cached = unwrapD1SessionCacheValue(JSON.parse(result.value), [runtime, ...dependencies].map((item) => item.databaseId)); } catch { cached = null; }
      if (!cached || typeof cached.value !== 'string') {
        if (result.refreshToken) await runtime.store.release({ key:request.key, lockToken:result.refreshToken });
        const replacement = await runtime.store.read({ ...request, refresh:false, rejectValue:result.value });
        return replacement.kind === 'hit' ? { kind:'miss', epochs:replacement.epochs, lockHeldForMs:null, lockToken:null, pending:false } : replacement;
      }
      evidence.hitBookmarks = cached.bookmarks;
      evidence.verifiedHit = true;
      return { ...result, value:cached.value };
    },
  };
  return store;
}

export function d1PrismaCacheExtension(database: object, config: GeneratedCacheConfig, optionsOrDecimal?: D1PrismaCacheOptions | DecimalConstructor, decimalArg?: DecimalConstructor): ReturnType<typeof createCacheExtension> | undefined {
  const runtime = d1CacheRuntime(database);
  if (!runtime || !runtime.readsEnabled) return undefined;
  const options = typeof optionsOrDecimal === 'function' ? undefined : optionsOrDecimal;
  const decimal = typeof optionsOrDecimal === 'function' ? optionsOrDecimal : decimalArg;
  const allowed = new Set(runtime.readModels);
  const scopedConfig = { ...config, cacheableByModel: Object.fromEntries(Object.entries(config.cacheableByModel).map(([model, enabled]) => [model, enabled && allowed.has(model)])) };
  const common = { config: scopedConfig, store: runtime.store, generation: runtime.generation, coordinationGeneration: runtime.generation, ...(decimal ? { decimal } : {}), ...(options?.keyArgs ? { keyArgs: options.keyArgs } : {}), ...(options?.waitUntil ? { waitUntil: options.waitUntil, backgroundRefresh: (operation: () => Promise<void>) => {
    const bookmarks = d1SessionResponseBookmarks();
    if (!bookmarks) return operation();
    const encoded = serializeD1Bookmarks(bookmarks);
    return runIsolatedD1Session(new Request('https://d1-session.invalid/', { headers:encoded ? { [D1_BOOKMARK_HEADER]:encoded } : {} }), operation);
  } } : {}) };
  const base = createCacheExtension({ ...common, scope: runtime.databaseId });
  const operation = base.query.$allModels.$allOperations;
  if (!options) return { ...base, query: { $allModels: { $allOperations(params: Parameters<typeof operation>[0]) {
    return d1SessionBookmarkFloor() ? params.query(params.args) : operation(params);
  } } } };
  const scopedOptions = options;
  type QueryParams = Parameters<typeof operation>[0];
  const queryPath = (params: QueryParams) => {
    const internal = params.__internalParams;
    const dataPath = internal && typeof internal === 'object' && Array.isArray(Reflect.get(internal, 'dataPath')) ? Reflect.get(internal, 'dataPath') : [];
    const transaction: unknown = internal && typeof internal === 'object' ? Reflect.get(internal, 'transaction') : undefined;
    const inBatch = !!transaction && typeof transaction === 'object' && Reflect.get(transaction, 'kind') === 'batch';
    return { dataPath, inBatch };
  };
  const validScope = () => scopedOptions.scope !== null && scopedOptions.scope !== undefined && boundedValue(scopedOptions.scope, 32_768, true) && (scopedOptions.dependencies?.length ?? 0) <= 32;
  type ModelQueryParams = QueryParams & { model: string };
  const isScopedRead = (params: QueryParams): params is ModelQueryParams => !!params.model && allowed.has(params.model) && ['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy'].includes(params.operation);
  const regionalTargetsAllowed = (params: ModelQueryParams) => {
    const targets = scopedOptions.regionalModels ? readTargets(config.relationGraph, params.model, params.args) : undefined;
    return !scopedOptions.regionalModels || (!!targets && [...targets.models].every((model) => scopedOptions.regionalModels?.includes(model)));
  };
  const regionalEligible = (inBatch: boolean, allowedTargets: boolean, identities: unknown[][]) => scopedOptions.regionalTtlMs && scopedOptions.regionalTtlMs > 0 && scopedOptions.regionalTtlMs <= 5000 && !inBatch && allowedTargets && identities.every((item) => item[3]);
  const prepareRegional = async (params: ModelQueryParams, dependencies: readonly D1CacheRuntime[], dataPath: unknown, inBatch: boolean) => {
    let regional: string | null = null;
    let normalizedArgs: unknown;
    let normalized = false;
    try {
      const identities = [runtime, ...dependencies].map((item) => [item.databaseId, item.generation, item.coordinatorName, item.regionalIdentity]);
      const allowedTargets = regionalTargetsAllowed(params);
      if (regionalEligible(inBatch, allowedTargets, identities)) {
        normalizedArgs = scopedOptions.keyArgs ? scopedOptions.keyArgs(params.args) : params.args;
        normalized = true;
        const configDigest = await sha256Hex(stableStringify(config));
        regional = await regionalKey(scopedOptions.regionalTtlMs, ['prisma', d1SessionBookmarkFloor() ? 'session-v1' : null, scopedOptions.regionalTtlMs, identities, configDigest, scopedOptions.scope, params.model, params.operation, dataPath, normalizedArgs ?? null]);
      }
    } catch { /* Key callbacks use the strict path on failure. */ }
    return { regional, normalizedArgs, normalized };
  };
  const fallbackIdentity = (params: QueryParams, dependencies: readonly D1CacheRuntime[], dataPath: unknown, prepared: { normalized: boolean; normalizedArgs: unknown }): string | null => {
    try {
      const args = prepared.normalized ? prepared.normalizedArgs : scopedOptions.keyArgs ? scopedOptions.keyArgs(params.args) : params.args;
      return stableStringify([runtime.databaseId, runtime.generation, dependencies.map((item) => [item.databaseId, item.generation, item.coordinatorName]), scopedOptions.scope, params.model, params.operation, dataPath, args]);
    } catch { return null; }
  };
  const fallbackKeyOf = async (identity: string): Promise<string | null> => {
    try { return `dependency-prisma:${await sha256Hex(identity)}`; } catch { return null; }
  };
  const ownedFallback = (params: QueryParams, waitDeadline?: number): Promise<unknown> => {
    if (waitDeadline !== undefined && Date.now() >= waitDeadline) throw new CacheFillTimeoutError();
    return params.query(params.args);
  };
  const unavailableDependencies = async (params: QueryParams, dependencies: readonly D1CacheRuntime[], dataPath: unknown, inBatch: boolean, prepared: { normalized: boolean; normalizedArgs: unknown }, fallbackOwner: boolean, waitDeadline?: number): Promise<unknown> => {
    if (inBatch) return params.query(params.args);
    if (fallbackOwner) return ownedFallback(params, waitDeadline);
    const identity = fallbackIdentity(params, dependencies, dataPath, prepared);
    if (identity === null || new TextEncoder().encode(identity).byteLength > 32_768) return params.query(params.args);
    const fallbackKey = await fallbackKeyOf(identity);
    if (fallbackKey === null) return params.query(params.args);
    const deadline = waitDeadline ?? Date.now() + 30_000;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new CacheFillTimeoutError();
    return localFillOwner(runtime.store.coordinationIdentity ?? runtime.store, fallbackKey, remaining, () => scopedOperation(params, true, deadline));
  };
  const dependencyScope = (snapshot: readonly Snapshot[]) => {
    let scope: string;
    try {
      scope = stableStringify([d1SessionBookmarkFloor() ? 'session-v1' : null, runtime.databaseId, runtime.generation, scopedOptions.scope, snapshot.map(({ runtime: dependency, epoch }) => [dependency.databaseId, dependency.generation, epoch])]);
      if (new TextEncoder().encode(scope).byteLength > 32_768) return null;
    } catch { return null; }
    return scope;
  };
  const completeScoped = async (regional: string | null, evidence: PrismaCacheEvidence, queried: boolean, snapshot: readonly Snapshot[], dependencies: readonly D1CacheRuntime[], started: number, tracked: { value: unknown; bookmarks?: Record<string, string> }) => {
    if (regional && ((!queried && evidence.verifiedHit) || evidence.verifiedWrite) && sameSnapshots(snapshot, await inspect(dependencies))) await regionalWrite(regional, scopedOptions.regionalTtlMs, started, queried && evidence.sourceBookmarks ? { d1SessionCache:1, bookmarks:evidence.sourceBookmarks, value:tracked.value } : wrapD1SessionCacheValue(tracked.value, tracked.bookmarks));
    return tracked.value;
  };
  const fillWaitOption = (waitDeadline?: number): { fillWaitMs?: number } => {
    if (waitDeadline === undefined) return {};
    const remaining = waitDeadline - Date.now();
    if (remaining <= 0) throw new CacheFillTimeoutError();
    return { fillWaitMs:remaining };
  };
  const trackedScopedQuery = (params: QueryParams, scoped: typeof base, evidence: PrismaCacheEvidence, state: { queried: boolean; started: number }) => trackD1SessionSource(async () => {
    const value = await scoped.query.$allModels.$allOperations({ ...params, query: async (args) => {
      state.queried = true;
      state.started = Date.now();
      const result = await withD1SessionAnchor([database, ...(scopedOptions.dependencies ?? [])], () => params.query(args));
      evidence.sourceBookmarks = result.bookmarks;
      return result.value;
    } });
    if (!state.queried && evidence.verifiedHit && evidence.hitBookmarks) advanceD1SessionBookmarks(evidence.hitBookmarks);
    return value;
  });
  const strictScopedRead = async (params: QueryParams, dependencies: readonly D1CacheRuntime[], prepared: { regional: string | null; normalized: boolean; normalizedArgs: unknown }, dataPath: unknown, inBatch: boolean, fallbackOwner: boolean, waitDeadline?: number): Promise<unknown> => {
    const { regional, normalized, normalizedArgs } = prepared;
    const state = { queried: false, started: Date.now() };
    const snapshot = await inspect(dependencies);
    if (!snapshot) return unavailableDependencies(params, dependencies, dataPath, inBatch, { normalized, normalizedArgs }, fallbackOwner, waitDeadline);
    const scope = dependencyScope(snapshot);
    if (scope === null) return params.query(params.args);
    const evidence: PrismaCacheEvidence = { verifiedHit:false, verifiedWrite:false };
    const store = prismaScopedStore(runtime, dependencies, snapshot, evidence);
    const fillWait = fillWaitOption(waitDeadline);
    const scoped = createCacheExtension({ ...common, store, scope, ...fillWait, ...(normalized ? { keyArgs: () => normalizedArgs } : {}) });
    const tracked = await trackedScopedQuery(params, scoped, evidence, state);
    return completeScoped(regional, evidence, state.queried, snapshot, dependencies, state.started, tracked);
  };
  const scopedOperation = async (params: Parameters<typeof operation>[0], fallbackOwner = false, waitDeadline?: number): Promise<unknown> => {
    if (params.model) scopedOptions.validateQuery?.(params.model, params.operation, params.args);
    if (!isScopedRead(params)) return finishDespiteCancel(operation(params));
    if (!validScope()) return params.query(params.args);
    const dependencies = dependencyRuntimes(database, scopedOptions.dependencies ?? []);
    if (!dependencies) return params.query(params.args);
    const { dataPath, inBatch } = queryPath(params);
    const prepared = await prepareRegional(params, dependencies, dataPath, inBatch);
    const hit = await regionalRead(prepared.regional, scopedOptions.regionalTtlMs, decimal);
    const cached = admitD1RegionalHit(hit, runtime, dependencies);
    if (cached) return cached.value;
    return finishDespiteCancel(strictScopedRead(params, dependencies, prepared, dataPath, inBatch, fallbackOwner, waitDeadline));
  };
  return { ...base, query:{ $allModels:{ $allOperations:(params) => scopedOperation(params) } } };
}

export function withD1PrismaCache<Client extends object>(client: Client, database: object, config: GeneratedCacheConfig, optionsOrDecimal?: D1PrismaCacheOptions | DecimalConstructor, decimalArg?: DecimalConstructor): Client {
  const extension = d1PrismaCacheExtension(database, config, optionsOrDecimal, decimalArg);
  if (!extension) return client;
  return extendPrismaClient(client, extension, ['$on']);
}
