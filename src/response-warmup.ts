import { createRegionalCache } from './d1/regional';

export type ReadResponseWarmupTarget = string | { url: string; scope: string | null };

export interface ReadResponseWarmupContext { scope: string | null; popularScopes: readonly string[] }

export interface ReadResponseWarmupOptions {
  scopeHeader: string;
  seeds: readonly ReadResponseWarmupTarget[];
  catalogScope?: 'credential';
  discoveryPriority?: 'next';
  discoverScopeFrom?: string;
  isCurrent?: () => boolean;
  discover?: (url: URL, body: unknown, context: ReadResponseWarmupContext) => { scope?: string; targets: readonly ReadResponseWarmupTarget[] };
  portable?: (url: URL) => boolean;
  maxTargets?: number;
  maxEntries?: number;
  concurrency?: number;
  cooldownMs?: number;
  maxMilliseconds?: number;
  catalogTtlMs?: number;
}

type Entry = { url: string; count: number; time: number; scope?: string | null };
type WarmJob = { url: string; scope: string | null; override: boolean; priority: number };
const catalog = createRegionalCache(86_400_000, 128_000);
const validScope = (value: string | null | undefined): value is string => !!value && value.length <= 256 && ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);

type WarmupConfiguration = Pick<ReadResponseWarmupOptions, 'scopeHeader' | 'seeds' | 'catalogScope' | 'discoveryPriority' | 'discoverScopeFrom' | 'discover' | 'portable'>;
type WarmupLimits = { maxTargets: number; maxEntries: number; concurrency: number; cooldown: number; duration: number; ttl: number };
const warmupLimits = (options: ReadResponseWarmupOptions): WarmupLimits => ({
  maxTargets:options.maxTargets ?? 48, maxEntries:options.maxEntries ?? 32, concurrency:options.concurrency ?? 4,
  cooldown:options.cooldownMs ?? 30_000, duration:options.maxMilliseconds ?? 25_000, ttl:options.catalogTtlMs ?? 86_400_000,
});
const validTarget = (target: ReadResponseWarmupTarget) => typeof target === 'string' || (!!target && typeof target === 'object' && typeof target.url === 'string' && (target.scope === null || validScope(target.scope)));
const optionalFunction = (value: unknown) => value === undefined || typeof value === 'function';
const validDiscoverFrom = (discoverScopeFrom: unknown, discover: unknown) => discoverScopeFrom === undefined || (typeof discoverScopeFrom === 'string' && typeof discover === 'function');
const validDiscovery = ({ catalogScope, discoveryPriority, discoverScopeFrom, discover, portable }: WarmupConfiguration, credentialGroup?: string) =>
  (catalogScope === undefined || catalogScope === 'credential') && (discoveryPriority === undefined || discoveryPriority === 'next') &&
  (catalogScope !== 'credential' || !!credentialGroup) &&
  validDiscoverFrom(discoverScopeFrom, discover) && optionalFunction(discover) && optionalFunction(portable);
const inRange = (value: number, min: number, max: number) => value >= min && value <= max;
const validLimits = ({ maxTargets, maxEntries, concurrency, cooldown, duration, ttl }: WarmupLimits) =>
  [maxTargets, maxEntries, concurrency, cooldown, duration, ttl].every(Number.isSafeInteger) &&
  inRange(maxTargets, 1, 256) && inRange(maxEntries, 1, 128) && inRange(concurrency, 1, 16) &&
  inRange(cooldown, 0, 86_400_000) && inRange(duration, 1, 30_000) && inRange(ttl, 1, 86_400_000);
function validOptions(options: WarmupConfiguration, limits: WarmupLimits, credentialGroup?: string) {
  const { scopeHeader, seeds } = options;
  return typeof scopeHeader === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(scopeHeader) &&
    Array.isArray(seeds) && seeds.length <= 256 && seeds.every(validTarget) && validDiscovery(options, credentialGroup) && validLimits(limits);
}
const currentValue = (check?: () => boolean) => { try { return check === undefined || check() === true; } catch { return false; } };
type DiscoveryResult = { scope?: string; targets: readonly ReadResponseWarmupTarget[] };
const validFound = (found: DiscoveryResult | null | undefined): found is DiscoveryResult => !!found && Array.isArray(found.targets);
const wellFormedEntry = (entry: Entry): boolean => !!entry && typeof entry.url === 'string' && typeof entry.count === 'number' && Number.isFinite(entry.count) && typeof entry.time === 'number';
const freshCatalogEntry = (entry: Entry, ttl: number): boolean => !!entry && typeof entry === 'object' && typeof entry.url === 'string' && typeof entry.time === 'number' && !(Date.now() - entry.time >= ttl);
const scopeFromHeader = (request: Request, scopeHeader: string): string | null => {
  const scope = request.headers.get(scopeHeader);
  return validScope(scope) ? scope : null;
};
const bootstrapUnreachable = (discoverScopeFrom: string | undefined, bootstrap: URL | null, seeds: readonly ReadResponseWarmupTarget[], urlFor: (target: string) => URL | null): boolean =>
  discoverScopeFrom !== undefined && (!bootstrap || !seeds.some((seed) => typeof seed === 'string' && urlFor(seed)?.href === bootstrap.href));
function warmupLimitsFor(options: ReadResponseWarmupOptions | undefined, internalRequest: boolean, credentialGroup?: string): WarmupLimits | null {
  if (!options || internalRequest) return null;
  const { scopeHeader, seeds, discover, portable, discoverScopeFrom, isCurrent, catalogScope, discoveryPriority } = options;
  if ((isCurrent !== undefined && typeof isCurrent !== 'function') || !currentValue(isCurrent)) return null;
  const limits = warmupLimits(options);
  return validOptions({ scopeHeader, seeds, catalogScope, discoveryPriority, discoverScopeFrom, discover, portable }, limits, credentialGroup) ? limits : null;
}
function warmHeaders(request: Request, target: WarmJob, scopeHeader: string, freshnessHeader?: string) {
  const headers = new Headers(request.headers);
  for (const name of ['cache-control', 'pragma', 'range', 'if-match', 'if-unmodified-since', 'if-range', 'if-none-match', 'if-modified-since']) headers.delete(name);
  if (freshnessHeader) headers.delete(freshnessHeader);
  if (target.override) { if (target.scope === null) headers.delete(scopeHeader); else headers.set(scopeHeader, target.scope); }
  return headers;
}
function retainCompletion(context: unknown, completion: Promise<void>) {
  try {
    const wait = context && typeof context === 'object' ? Reflect.get(context, 'waitUntil') : undefined;
    if (typeof wait === 'function') Reflect.apply(wait, context, [completion]);
  } catch { /* Source cleanup remains best effort when the host declines it. */ }
}
function rankEntries(entries: Entry[], credential: boolean) {
  if (credential) {
    const totals = new Map<string | null, number>();
    for (const item of entries) totals.set(item.scope ?? null, (totals.get(item.scope ?? null) ?? 0) + item.count);
    entries.sort((a, b) => (totals.get(b.scope ?? null) ?? 0) - (totals.get(a.scope ?? null) ?? 0) || b.count - a.count || b.time - a.time);
  } else entries.sort((a, b) => b.count - a.count || b.time - a.time);
}

export function createResponseWarmup<Env, Context>(run: (request: Request, env: Env, context: Context) => Promise<Response>, canRun: () => boolean = () => true) {
  let generation = 0;
  const internal = new WeakMap<Request, { generation: number; isCurrent?: () => boolean }>();
  const active = new Map<string, { until: number }>();
  const pending = new Set<string>();
  const verified = new WeakSet<Request>();
  let running = 0, waiting = 0;
  const acquire = async (limit: number, current: number, end: number, check?: () => boolean): Promise<(() => void) | null> => {
    if (waiting >= 256) return null;
    waiting++;
    try {
      while (current === generation && currentValue(check) && Date.now() < end) {
        if (running < limit && canRun()) { running++; return () => { running--; }; }
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, Math.max(0, end - Date.now()))));
      }
      return null;
    } finally { waiting--; }
  };
  const invalidate = () => { generation++; active.clear(); };
  const allowed = (request: Request) => {
    const meta = internal.get(request);
    return !meta || (meta.generation === generation && currentValue(meta.isCurrent) && !request.signal.aborted);
  };
  const isInternal = (request: Request) => internal.has(request);
  const verify = (request: Request) => { if (allowed(request)) verified.add(request); };
  const admitGroup = (group: string, end: number) => {
    const prior = active.get(group);
    const cooling = prior !== undefined && prior.until > Date.now();
    const marker = { until: end };
    if (!cooling) active.set(group, marker);
    if (active.size > 1024) for (const [key, value] of active) { if (value.until <= Date.now()) active.delete(key); }
    if (active.size > 1024 && !cooling) { active.delete(group); return null; }
    return { cooling, marker };
  };
  async function start(options: ReadResponseWarmupOptions | undefined, request: Request, response: Response, identity: unknown[], group: string, eligible: (url: URL) => boolean, env: Env, context: Context, freshnessHeader?: string, credentialGroup?: string) {
    try {
    const limits = warmupLimitsFor(options, isInternal(request), credentialGroup);
    if (!options || !limits) return;
    const { scopeHeader, seeds, discover, portable, discoverScopeFrom, isCurrent, catalogScope, discoveryPriority } = options;
    const { maxTargets, maxEntries, concurrency, cooldown, duration, ttl } = limits;
    const current = generation, end = Date.now() + duration;
    const stillCurrent = () => current === generation && currentValue(isCurrent);
    const admitted = admitGroup(group, end);
    if (!admitted) return;
    const { cooling, marker } = admitted;
    const releaseMarker = () => { if (!cooling && active.get(group) === marker) active.delete(group); };
    const base = new URL(request.url);
    let scope = scopeFromHeader(request, scopeHeader);
    const rootScope = scope;
    const jobKey = (url: string, value: string | null) => JSON.stringify([url, value]);
    const queue: WarmJob[] = [], seen = new Set<string>([jobKey(base.href, scope)]);
    let abandoned = false;
    let completedBootstrap: string | undefined;
    const urlFor = (target: string): URL | null => {
      try {
        const url = new URL(target, base);
        if (url.origin !== base.origin || url.username || url.password || url.hash || url.href.length > 8192 || !eligible(url)) return null;
        return url;
      } catch { return null; }
    };
    const bootstrap = discoverScopeFrom === undefined ? null : urlFor(discoverScopeFrom);
    if (bootstrapUnreachable(discoverScopeFrom, bootstrap, seeds, urlFor)) {
      releaseMarker();
      return;
    }
    const insert = (job: WarmJob, priority: number, batch?: { index: number }) => {
      const index = batch?.index ?? queue.findIndex((item) => item.priority > priority);
      if (index === -1) queue.push(job); else queue.splice(index, 0, job);
      if (batch) batch.index++;
    };
    const promote = (url: URL, targetScope: string | null, priority: number, batch?: { index: number }) => {
      const existing = queue.findIndex((job) => job.url === url.href && job.scope === targetScope);
      const queued = existing >= 0 ? queue[existing] : undefined;
      if (queued && queued.priority > priority) {
        queue.splice(existing, 1); queued.priority = priority;
        insert(queued, priority, batch);
      }
    };
    const lastEvictableIndex = () => {
      let index = queue.length - 1;
      while (index >= 0 && (queue[index]?.priority ?? -1) < 2) index--;
      return index;
    };
    const evictQueued = (batch?: { index: number }) => {
      const index = lastEvictableIndex();
      if (index < (batch?.index ?? 0)) return;
      const removed = queue.splice(index, 1)[0];
      if (removed) seen.delete(jobKey(removed.url, removed.scope));
    };
    const reserveTarget = (priority: number, batch?: { index: number }) => {
      if (seen.size > maxTargets && priority < 2) evictQueued(batch);
      return seen.size <= maxTargets;
    };
    const resolveTarget = (target: ReadResponseWarmupTarget) => {
      if (!validTarget(target)) return null;
      const explicit = typeof target !== 'string';
      const url = urlFor(explicit ? target.url : target);
      if (!url) return null;
      const targetScope = explicit ? target.scope : scope;
      const key = jobKey(url.href, targetScope);
      return key === completedBootstrap ? null : { url, key, targetScope, explicit };
    };
    const enqueue = (target: ReadResponseWarmupTarget, priority = 2, batch?: { index: number }) => {
      const resolved = resolveTarget(target);
      if (!resolved) return;
      const { url, key, targetScope, explicit } = resolved;
      if (seen.has(key)) { promote(url, targetScope, priority, batch); return; }
      if (!reserveTarget(priority, batch)) return;
      seen.add(key);
      const job = { url:url.href, scope:targetScope, override:explicit || (!request.headers.has(scopeHeader) && targetScope !== null), priority };
      insert(job, priority, batch);
    };
    const keyFor = async (value: string | null) => catalog.regionalKey(ttl, catalogScope === 'credential' ? ['response-warmup-credential-v1', identity, credentialGroup] : ['response-warmup-v1', identity, value]);
    let loadedScope: string | null | undefined;
    const popularScopes: string[] = [];
    const loadEntry = (entry: Entry) => {
      if (!freshCatalogEntry(entry, ttl)) return;
      if (catalogScope !== 'credential') { enqueue(entry.url, 0); return; }
      if (entry.scope !== null && !validScope(entry.scope)) return;
      if (validScope(entry.scope) && !popularScopes.includes(entry.scope) && urlFor(entry.url)) popularScopes.push(entry.scope);
      enqueue({ url:entry.url, scope:entry.scope }, 0);
    };
    const load = async () => {
      if (catalogScope !== 'credential' && !scope) return;
      const lookup = catalogScope === 'credential' ? null : scope;
      if (loadedScope === lookup) return;
      loadedScope = lookup;
      const key = await keyFor(lookup);
      const result = await catalog.regionalRead(key, ttl);
      if (!Array.isArray(result?.value)) return;
      for (const entry of result.value) loadEntry(entry);
    };
    const catalogEntries = (value: unknown): Entry[] => {
      if (!Array.isArray(value)) return [];
      return value.filter((entry): entry is Entry => wellFormedEntry(entry) && Date.now() - entry.time < ttl && !!urlFor(entry.url) && (catalogScope !== 'credential' || entry.scope === null || validScope(entry.scope))).slice(0, maxEntries);
    };
    const recordable = (url: URL, effectiveScope: string | null) => (catalogScope === 'credential' || !!effectiveScope) && !!urlFor(url.href) && !!portable?.(url);
    const upsertEntry = (entries: Entry[], url: URL, effectiveScope: string | null) => {
      const credential = catalogScope === 'credential';
      const existing = entries.find((item) => item.url === url.href && (!credential || item.scope === effectiveScope));
      if (existing) { existing.count = Math.min(existing.count + 1, 1_000_000); existing.time = Date.now(); }
      else entries.push({ url:url.href, count:1, time:Date.now(), ...(credential ? { scope:effectiveScope } : {}) });
    };
    const record = async (url: URL) => {
      const effectiveScope = rootScope ?? scope;
      if (!recordable(url, effectiveScope)) return;
      const key = await keyFor(effectiveScope), result = await catalog.regionalRead(key, ttl);
      const entries = catalogEntries(result?.value);
      upsertEntry(entries, url, effectiveScope);
      rankEntries(entries, catalogScope === 'credential');
      if (stillCurrent()) await catalog.regionalWrite(key, ttl, Date.now(), entries.slice(0, maxEntries));
    };
    const readDiscovery = async (value: Response) => {
      let body: unknown;
      try {
        if (!discover) return { ready:false } as const;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          body = await Promise.race([value.json(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('warmup deadline')), Math.max(0, end - Date.now())); })]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (Date.now() >= end || !stillCurrent()) return { ready:false } as const;
      } catch { return { ready:false } as const; }
      finally { void value.body?.cancel().catch(() => undefined); }
      return { ready:true, body } as const;
    };
    const acceptTargets = (targets: readonly ReadResponseWarmupTarget[], deferred?: ReadResponseWarmupTarget[]) => {
      const batch = !deferred && discoveryPriority === 'next'
        ? { index: queue.findIndex((job) => job.priority > 1) }
        : undefined;
      if (batch && batch.index === -1) batch.index = queue.length;
      for (const target of targets.slice(0, maxTargets)) {
        if (!validTarget(target)) continue;
        if (deferred) deferred.push(target);
        else enqueue(target, discoveryPriority === 'next' ? 1 : 2, batch);
      }
    };
    const adoptScope = (found: { scope?: string }, url: URL, sourceScope: string | null) => {
      if (request.headers.has(scopeHeader) || scope || !validScope(found.scope)) return false;
      scope = found.scope;
      if (bootstrap?.href === url.href) completedBootstrap = jobKey(url.href, sourceScope);
      return true;
    };
    const callDiscover = (discoverFn: NonNullable<typeof discover>, url: URL, body: unknown): DiscoveryResult | null => {
      try { return discoverFn(url, body, { scope:rootScope ?? scope, popularScopes:[...popularScopes] }); }
      catch { return null; }
    };
    const applyDiscovery = async (url: URL, body: unknown, deferred: ReadResponseWarmupTarget[] | undefined, sourceScope: string | null) => {
      if (!discover || Date.now() >= end || !stillCurrent()) return;
      const found = callDiscover(discover, url, body);
      if (!validFound(found)) return;
      if (adoptScope(found, url, sourceScope) && !deferred) await load();
      acceptTargets(found.targets, deferred);
    };
    const inspect = async (url: URL, value: Response, deferred?: ReadResponseWarmupTarget[], preload = false, sourceScope = rootScope) => {
      const parsed = await readDiscovery(value);
      if (!parsed.ready) return;
      if (preload) await load();
      await applyDiscovery(url, parsed.body, deferred, sourceScope);
    };
    const consumeResult = async (warm: Request, result: Response, target: WarmJob) => {
      if (verified.has(warm) && result.status === 200 && stillCurrent() && Date.now() < end) await inspect(new URL(target.url), result, undefined, false, target.scope);
      void result.body?.cancel().catch(() => undefined);
    };
    const dispatchOne = async (target: WarmJob, pendingKey: string, releaseSlot: () => void) => {
      let controller: AbortController | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let started = false;
      try {
        const headers = warmHeaders(request, target, scopeHeader, freshnessHeader);
        controller = new AbortController();
        const abort = controller;
        const watch = () => {
          if (!stillCurrent() || Date.now() >= end) { abort.abort(); return; }
          timer = setTimeout(watch, Math.min(25, Math.max(0, end - Date.now())));
        };
        timer = setTimeout(watch, Math.min(25, Math.max(0, end - Date.now())));
        const warm = new Request(target.url, { method:'GET', headers, redirect:'manual', signal:abort.signal });
        internal.set(warm, { generation:current, isCurrent });
        const task = Promise.resolve().then(() => run(warm, env, context));
        started = true;
        const completion = task.then((response) => { if (abort.signal.aborted) void response.body?.cancel().catch(() => undefined); pending.delete(pendingKey); releaseSlot(); }, () => { pending.delete(pendingKey); releaseSlot(); });
        retainCompletion(context, completion);
        const result = await Promise.race([task, new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(Error('warmup deadline')), { once:true }))]);
        await consumeResult(warm, result, target);
      } catch { /* Background warming is best effort. */ }
      finally {
        if (controller?.signal.aborted) abandoned = true;
        if (timer !== undefined) clearTimeout(timer);
        if (!started) { pending.delete(pendingKey); releaseSlot(); }
      }
    };
    const acquireSlot = async (): Promise<(() => void) | null> => {
      let release: (() => void) | null = null;
      while (stillCurrent() && Date.now() < end) {
        release = await acquire(concurrency, current, end, isCurrent);
        if (!release) return null;
        if (canRun()) return release;
        release(); release = null;
      }
      return release;
    };
    const runOne = async (target: WarmJob) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (!stillCurrent() || Date.now() >= end) { abandoned = true; return; }
      const pendingKey = JSON.stringify([current, group, target.url, target.scope]);
      if (pending.has(pendingKey)) return;
      const releaseSlot = await acquireSlot();
      if (!releaseSlot) { abandoned = true; return; }
      if (!stillCurrent() || Date.now() >= end) { abandoned = true; releaseSlot(); return; }
      if (pending.has(pendingKey)) { releaseSlot(); return; }
      pending.add(pendingKey);
      await dispatchOne(target, pendingKey, releaseSlot);
    };
    const bootstrapScope = async (bootstrap: URL) => {
      enqueue(bootstrap.href);
      const index = queue.findIndex((job) => job.url === bootstrap.href && job.scope === scope);
      const job = index === -1 ? undefined : queue.splice(index, 1)[0];
      if (job && stillCurrent() && Date.now() < end) await runOne(job);
      return !!scope && stillCurrent() && Date.now() < end;
    };
    const seedQueue = (discovered: ReadResponseWarmupTarget[]) => {
      if (discoveryPriority === 'next') for (const target of discovered) enqueue(target, 1);
      for (const seed of seeds) if (typeof seed === 'string' || seed.scope !== null) enqueue(seed);
      if (discoveryPriority !== 'next') for (const target of discovered) enqueue(target);
    };
    const unscopedSeeds = () => {
      for (const seed of seeds) if (typeof seed !== 'string' && seed.scope === null) enqueue(seed, -1);
    };
    const worker = async () => {
      while (queue.length && stillCurrent() && Date.now() < end) {
        const target = queue.shift(); if (!target) return;
        await runOne(target);
      }
    };
    const settleMarker = () => {
      if (cooling || active.get(group) !== marker) return;
      if (abandoned || queue.length > 0) active.delete(group);
      else marker.until = Date.now() + cooldown;
    };
    const preloadCatalog = catalogScope === 'credential' && !bootstrap;
    const warmQueue = async () => {
      try {
        if (cooling) { void response.body?.cancel().catch(() => undefined); await record(base); return; }
        if (!bootstrap || scope) unscopedSeeds();
        const discovered: ReadResponseWarmupTarget[] = [];
        await inspect(base, response, discovered, preloadCatalog);
        if (bootstrap && !scope && !await bootstrapScope(bootstrap)) return;
        unscopedSeeds();
        await load();
        seedQueue(discovered);
        await record(base);
        await Promise.all(Array.from({ length:concurrency }, worker));
      } catch { /* Background warming is best effort. */ }
      finally { settleMarker(); }
    };
    await warmQueue();
    } finally { void response.body?.cancel().catch(() => undefined); }
  }
  return { start, invalidate, allowed, isInternal, verify, snapshot:() => generation, current:(value: number) => value === generation };
}
