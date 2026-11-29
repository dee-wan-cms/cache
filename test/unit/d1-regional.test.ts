import { afterEach, expect, it, vi } from 'vitest';
import { regionalKey, regionalRead, regionalWrite } from '../../src/d1/regional';

const entries = new Map<string, Response>();
const cache = {
  match: vi.fn(async (key: string) => entries.get(key)?.clone()),
  put: vi.fn(async (key: string, value: Response) => { entries.set(key, value.clone()); }),
};
vi.stubGlobal('caches', { default: cache });
afterEach(() => { entries.clear(); vi.clearAllMocks(); vi.useRealTimers(); });

it('bounds age from the start and isolates identities', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const key = await regionalKey(5000, ['database', 'actor']);
  const other = await regionalKey(5000, ['database', 'other']);
  expect(key).not.toEqual(other);
  await regionalWrite(key, 5000, Date.now(), { value: 1 });
  expect((await regionalRead(key))?.value).toEqual({ value: 1 });
  expect(await regionalRead(other)).toBeNull();
  vi.setSystemTime(105_000);
  expect(await regionalRead(key)).toBeNull();
  await regionalWrite(other, 5000, 100_000, { value: 2 });
  expect(await regionalRead(other)).toBeNull();
});

it('rejects bad limits, corrupt data and cache failures', async () => {
  expect(await regionalKey(0, 'x')).toBeNull();
  expect(await regionalKey(5001, 'x')).toBeNull();
  const key = await regionalKey(5000, 'x');
  if (!key) throw new Error('missing key');
  entries.set(key, new Response('invalid'));
  expect(await regionalRead(key)).toBeNull();
  cache.match.mockRejectedValueOnce(new Error('unavailable'));
  expect(await regionalRead(key)).toBeNull();
  cache.put.mockRejectedValueOnce(new Error('unavailable'));
  await expect(regionalWrite(key, 5000, Date.now(), 1)).resolves.toBeUndefined();
  await regionalWrite(key, 5000, Date.now(), 'x'.repeat(1_600_000));
  expect(cache.put).toHaveBeenCalledTimes(1);
});

it('bounds a stalled regional lookup and cancels a response that arrives late', async () => {
  vi.useFakeTimers();
  let finishMatch: (response: Response) => void = () => {};
  const late = new Promise<Response>((resolve) => { finishMatch = resolve; });
  const cancelled = vi.fn();
  cache.match.mockImplementationOnce(() => late);
  const reading = regionalRead('https://cache.test/stalled');
  await vi.advanceTimersByTimeAsync(100);
  expect(await reading).toBeNull();
  finishMatch(new Response(new ReadableStream({ cancel:cancelled })));
  await Promise.resolve();
  await Promise.resolve();
  expect(cancelled).toHaveBeenCalledOnce();
});

it('does not admit null, nonserializable, or an expired overtaken fill', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const key = await regionalKey(5000, 'race');
  await regionalWrite(key, 5000, 100_000, null);
  await regionalWrite(key, 5000, 100_000, () => 1);
  expect(cache.put).not.toHaveBeenCalled();
  vi.setSystemTime(104_000);
  await regionalWrite(key, 5000, 104_000, 'new');
  vi.setSystemTime(105_000);
  await regionalWrite(key, 5000, 100_000, 'old');
  expect((await regionalRead(key))?.value).toBe('new');
});

import type { D1Database } from '@cloudflare/workers-types';
import type { CacheStore, GeneratedCacheConfig, ReadResponse } from '../../src/core/types';
import { CONFIG_FORMAT } from '../../src/core/limits';
import { createD1CacheRuntime, d1PrismaCacheExtension, withD1PrismaCache } from '../../src/d1/env';
import { withYandexPrismaCache } from '../../src/yandex/prisma';
import { cacheD1Read } from '../../src/d1/read';

const profile = { envPrefix:'TEST', bindingNames:['DB'], bindingPrefixes:[], coordinatorNamePrefix:'test:', coordinatorClass:'CacheCoordinator', readModels:['Meta', 'Secret'], unfencedWriteTables:[] };
const config: GeneratedCacheConfig = {
  cacheVersion:'1', configFormat:CONFIG_FORMAT, hasDecimalFields:false,
  modelNames:['Meta', 'Secret'], cacheableByModel:{ Meta:true, Secret:true },
  primaryKeyFieldsByModel:{ Meta:['id'], Secret:['id'] }, primaryKeyNameByModel:{},
  relationGraph:{ Meta:[{ fieldName:'secret', targetModel:'Secret', relationName:'secret', foreignFields:[], localFields:[], isList:false, oneToOne:false }] },
};
const unused = (): never => { throw new Error('unused'); };
const binding: D1Database = { exec:unused, prepare:unused, batch:unused, withSession:unused, dump:unused };
const miss: ReadResponse = { kind:'miss', epochs:{ g:0 }, lockHeldForMs:null, lockToken:'lock', pending:false };
function fixture() {
  let state: 'ok' | 'pending' | 'down' = 'ok';
  let write: 'ok' | 'reject' | 'down' = 'ok';
  const read = vi.fn(async (): Promise<ReadResponse> => miss);
  const inspect = vi.fn(async () => { if (state === 'down') throw Error('down'); return { pending:state === 'pending', epochs:{ g:0 } }; });
  const store: CacheStore = {
    read, release:async () => {}, beginWrite:async () => {}, endWrite:async () => {}, invalidate:async () => {},
    inspectFences:inspect,
    write:async () => { if (write === 'down') throw Error('down'); return write === 'ok' ? { ok:true } : { ok:false, reason:'fence' }; },
  };
  const database = (id = 'db', generation = '1', regionalIdentity = 'coordinator') => createD1CacheRuntime(binding, { store, databaseId:id, generation, regionalIdentity, coordinatorName:`test:${id}`, profile });
  return { store, read, inspect, database, state:(value: typeof state) => { state = value; }, write:(value: typeof write) => { write = value; } };
}

it('uses warm regional values without coordination and isolates actor, database, generation and coordinator', async () => {
  const f = fixture();
  const db = f.database();
  let loads = 0;
  const run = (database: D1Database, scope: string) => cacheD1Read(database, { key:'row', scope, regionalTtlMs:5000 }, async () => ++loads);
  expect(await run(db, 'alice')).toBe(1);
  expect(await run(db, 'alice')).toBe(1);
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(await run(db, 'bob')).toBe(2);
  expect(await run(f.database('other'), 'alice')).toBe(3);
  expect(await run(f.database('db', '2'), 'alice')).toBe(4);
  expect(await run(f.database('db', '1', 'other'), 'alice')).toBe(5);
});

it('does not populate regional cache on pending, unavailable or rejected coordination', async () => {
  const f = fixture();
  const db = f.database();
  const dependency = f.database('other');
  let loads = 0;
  const run = (key: string) => cacheD1Read(db, { key, scope:'actor', dependencies:[dependency], regionalTtlMs:5000 }, async () => ++loads);
  f.state('pending');
  await run('pending');
  f.state('ok');
  expect(await run('pending')).toBe(2);
  f.state('down');
  await run('down');
  f.state('ok');
  expect(await run('down')).toBe(4);
  f.write('reject');
  await run('reject');
  f.write('ok');
  expect(await run('reject')).toBe(6);
  f.write('down');
  await run('write-down');
  f.write('ok');
  expect(await run('write-down')).toBe(8);
});

it('expires slow fills and preserves a newer fill when an old fill finishes after its deadline', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const f = fixture();
  const db = f.database();
  let release: (() => void) | undefined;
  let reached: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { reached = resolve; });
  const options = { key:'race', scope:'actor', regionalTtlMs:5000 };
  const old = cacheD1Read(db, options, async () => { reached?.(); await waiting; return 'old'; });
  await started;
  vi.setSystemTime(104_000);
  expect(await cacheD1Read(db, options, async () => 'new')).toBe('new');
  vi.setSystemTime(105_000);
  release?.();
  expect(await old).toBe('old');
  expect(await cacheD1Read(db, options, async () => 'unexpected')).toBe('new');
});

it('validates the Prisma query before returning a cached value', async () => {
  const f = fixture();
  const db = f.database();
  let denied = false;
  let queries = 0;
  const extension = d1PrismaCacheExtension(db, config, { scope:'alice', regionalTtlMs:5000, regionalModels:['Meta'], validateQuery: () => { if (denied) throw new Error('denied'); } });
  if (!extension) throw Error('extension missing');
  const run = () => extension.query.$allModels.$allOperations({ model:'Meta', operation:'findMany', args:{ where:{ id:1 } }, query:async () => ++queries });
  expect(await run()).toBe(1);
  expect(await run()).toBe(1);
  denied = true;
  await expect(run()).rejects.toThrow('denied');
  expect(queries).toBe(1);
});

it('uses normalized Prisma args and data path while excluding batches and unlisted relations', async () => {
  const f = fixture();
  const db = f.database();
  let queries = 0;
  const extension = d1PrismaCacheExtension(db, config, { scope:'alice', regionalTtlMs:5000, regionalModels:['Meta'], keyArgs: (args) => {
    if (!args || typeof args !== 'object') return args;
    return { where:Reflect.get(args, 'where'), include:Reflect.get(args, 'include') };
  } });
  if (!extension) throw Error('extension missing');
  const run = (args: object, internal: object = {}) => extension.query.$allModels.$allOperations({ model:'Meta', operation:'findMany', args, __internalParams:internal, query:async () => ++queries });
  expect(await run({ where:{ id:1 }, marker:'first' }, { dataPath:['a'] })).toBe(1);
  expect(await run({ where:{ id:1 }, marker:'second' }, { dataPath:['a'] })).toBe(1);
  expect(await run({ where:{ id:1 } }, { dataPath:['b'] })).toBe(2);
  expect(await run({ where:{ id:2 } }, { dataPath:['a'] })).toBe(3);
  expect(await run({ where:{ id:1 } }, { transaction:{ kind:'batch' } })).toBe(4);
  expect(await run({ where:{ id:1 } }, { transaction:{ kind:'batch' } })).toBe(5);
  expect(await run({ where:{ id:1 }, include:{ secret:true } })).toBe(6);
  expect(await run({ where:{ id:1 }, include:{ secret:true } })).toBe(7);
});

it('does not hide source errors or cache a failed source', async () => {
  const f = fixture();
  const db = f.database();
  const options = { key:'failure', scope:'actor', regionalTtlMs:5000 };
  await expect(cacheD1Read(db, options, async () => { throw Error('source'); })).rejects.toThrow('source');
  expect(await cacheD1Read(db, options, async () => 'recovered')).toBe('recovered');
  expect(f.read).toHaveBeenCalledTimes(2);
});


it('does not inspect dependency epochs on a regional hit', async () => {
  const f = fixture();
  const db = f.database();
  const dependency = f.database('other');
  const options = { key:'dependency', scope:'actor', dependencies:[dependency], regionalTtlMs:5000 };
  await cacheD1Read(db, options, async () => 1);
  const calls = f.inspect.mock.calls.length;
  expect(calls).toBeGreaterThan(0);
  expect(await cacheD1Read(db, options, async () => 2)).toBe(1);
  expect(f.inspect).toHaveBeenCalledTimes(calls);
});

it('only promotes a validated Prisma coordinator hit', async () => {
  const f = fixture();
  const db = f.database();
  const extension = d1PrismaCacheExtension(db, config, { scope:'alice', regionalTtlMs:5000 });
  if (!extension) throw Error('extension missing');
  let loads = 0;
  const run = (id: number) => extension.query.$allModels.$allOperations({ model:'Meta', operation:'findMany', args:{ where:{ id } }, query:async () => ++loads });
  f.read.mockResolvedValue({ kind:'hit', epochs:{ g:0 }, refreshToken:null, value:'{"answer":42}' });
  expect(await run(1)).toEqual({ answer:42 });
  f.read.mockRejectedValue(new Error('down'));
  expect(await run(1)).toEqual({ answer:42 });
  f.read.mockResolvedValue({ kind:'hit', epochs:{ g:0 }, refreshToken:null, value:'invalid' });
  expect(await run(2)).toBe(1);
  expect(await run(2)).toBe(2);
});

it('separates dependency identities and generations', async () => {
  const f = fixture();
  const db = f.database();
  let loads = 0;
  const run = (dependency: D1Database) => cacheD1Read(db, { key:'dependent', scope:'actor', dependencies:[dependency], regionalTtlMs:5000 }, async () => ++loads);
  expect(await run(f.database('one'))).toBe(1);
  expect(await run(f.database('one'))).toBe(1);
  expect(await run(f.database('one', '2'))).toBe(2);
  expect(await run(f.database('two'))).toBe(3);
  expect(await run(f.database('one', '1', 'other'))).toBe(4);
});

it('does not promote a primary pending read or an invalid regional envelope', async () => {
  const f = fixture();
  const db = f.database();
  const options = { key:'pending-primary', scope:'actor', regionalTtlMs:5000 };
  const pending = { kind:'miss' as const, epochs:{ g:0 }, lockHeldForMs:null, lockToken:null, pending:true };
  f.read.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending);
  expect(await cacheD1Read(db, options, async () => 1)).toBe(1);
  expect(await cacheD1Read(db, options, async () => 2)).toBe(2);
  expect(f.read).toHaveBeenCalledTimes(3);
  const key = await regionalKey(5000, 'bad-envelope');
  if (!key) throw Error('key missing');
  entries.set(key, new Response(JSON.stringify({ expires:Date.now() + 10_000, value:1 })));
  expect(await regionalRead(key)).toBeNull();
});

it('uses regional cache for large Prisma configs and separates policy changes with the same version', async () => {
  const f = fixture();
  const db = f.database();
  const dependency = f.database('dependency');
  const extraModels = Array.from({ length:800 }, (_, index) => `GeneratedModel${String(index).padStart(4, '0')}`);
  const largeConfig: GeneratedCacheConfig = {
    ...config,
    modelNames:[...config.modelNames, ...extraModels],
    cacheableByModel:{ ...config.cacheableByModel, ...Object.fromEntries(extraModels.map((model) => [model, false])) },
    primaryKeyFieldsByModel:{ ...config.primaryKeyFieldsByModel, ...Object.fromEntries(extraModels.map((model) => [model, ['id']])) },
    relationGraph:{ ...config.relationGraph, ...Object.fromEntries(extraModels.map((model) => [model, []])) },
  };
  expect(new TextEncoder().encode(JSON.stringify(largeConfig)).byteLength).toBeGreaterThan(32_768);
  let queries = 0;
  const makeRun = (generatedConfig: GeneratedCacheConfig) => {
    const extension = d1PrismaCacheExtension(db, generatedConfig, { scope:'actor', dependencies:[dependency], regionalTtlMs:5000, regionalModels:['Meta'] });
    if (!extension) throw Error('extension missing');
    return () => extension.query.$allModels.$allOperations({ model:'Meta', operation:'findMany', args:{ where:{ id:1 } }, query:async () => ++queries });
  };
  const run = makeRun(largeConfig);
  expect(await run()).toBe(1);
  const reads = f.read.mock.calls.length;
  const inspections = f.inspect.mock.calls.length;
  expect(reads).toBe(1);
  expect(inspections).toBeGreaterThan(0);
  expect(await run()).toBe(1);
  expect(queries).toBe(1);
  expect(f.read).toHaveBeenCalledTimes(reads);
  expect(f.inspect).toHaveBeenCalledTimes(inspections);
  const changedConfig: GeneratedCacheConfig = { ...largeConfig, cacheableByModel:{ ...largeConfig.cacheableByModel, [extraModels[0]!]:true } };
  expect(changedConfig.cacheVersion).toBe(largeConfig.cacheVersion);
  expect(await makeRun(changedConfig)()).toBe(2);
  expect(f.read).toHaveBeenCalledTimes(reads + 1);
});

it('accepts canonical encoded values and rejects noncanonical or lossy tags', async () => {
  const key = await regionalKey(5000, 'canonical-encoding');
  if (!key) throw Error('key missing');
  const fixtures: [unknown, boolean][] = [
    [{ z:2, a:[{ x:'ไทย' }, true, null] }, true],
    [{ $t:'n', v:'12345678901234567890' }, true],
    [{ $t:'d', v:'2026-01-01T00:00:00.000Z' }, true],
    [{ $t:'b', v:'AA==' }, true],
    [{ $t:'f', v:'NaN' }, true],
    [{ $t:'o', v:{ $t:'u' } }, true],
    [{ $t:'n', v:'001' }, false],
    [{ $t:'d', v:'2026-01-01' }, false],
    [{ $t:'b', v:'AA' }, false],
    [{ $t:'future', v:'unknown' }, false],
    [{ nested:{ $t:'u' } }, false],
    [{ $t:'u' }, false],
    [{ $t:'m', v:'1.25' }, false],
  ];
  for (const [value, accepted] of fixtures) {
    const started = Date.now();
    entries.set(key, new Response(JSON.stringify({ started, expires:started + 5000, value })));
    expect(await regionalRead(key), JSON.stringify(value)).toEqual(accepted ? expect.objectContaining({ value:expect.anything() }) : null);
  }
});

function cachedPrismaClient<Client extends object>(kind: 'd1' | 'yandex', client: Client): Client {
  const f = fixture();
  return kind === 'd1'
    ? withD1PrismaCache(client, f.database(), config)
    : withYandexPrismaCache(client, { store:f.store, config, scope:'actor', readModels:profile.readModels, inTransaction:() => false });
}

it.each(['d1', 'yandex'] as const)('preserves native Prisma member receivers and lazy transaction identity (%s)', (kind) => {
  const originalLazy = { then:vi.fn() };
  const extendedLazy = { then:vi.fn() };
  const marker = Symbol('client member');
  const extended = Object.assign(new Map<string, unknown>([['actor', 'extended'], ['lazy', extendedLazy]]), { $on:Map.prototype.get, $transaction:Map.prototype.get, [marker]:'extended' });
  const client = Object.assign(new Map<string, unknown>([['actor', 'original'], ['lazy', originalLazy], ['extra', true]]), { $on:Map.prototype.get, $transaction:Map.prototype.get, [marker]:'original' });
  const extend = vi.fn(function(this: typeof client, extension: object) {
    expect(this).toBe(client);
    expect(extension).toHaveProperty('query.$allModels.$allOperations');
    return extended;
  });
  const getter = vi.fn(function(this: typeof client) { expect(this).toBe(client); return extend; });
  Object.defineProperty(client, '$extends', { get:getter });
  const cached = cachedPrismaClient(kind, client);
  expect(cached).not.toBe(client);
  expect(cached.$on('actor')).toBe('original');
  expect(cached.get('actor')).toBe('extended');
  expect(cached.size).toBe(2);
  expect(cached[marker]).toBe('extended');
  expect(cached.$transaction('lazy')).toBe(kind === 'yandex' ? originalLazy : extendedLazy);
  expect(originalLazy.then).not.toHaveBeenCalled();
  expect(extendedLazy.then).not.toHaveBeenCalled();
  expect(getter).toHaveBeenCalledTimes(1);
  expect(extend).toHaveBeenCalledTimes(1);
});

it.each(['d1', 'yandex'] as const)('preserves Prisma extension refusal and thrown errors (%s)', (kind) => {
  expect(() => cachedPrismaClient(kind, {})).toThrow(new TypeError('Prisma client must support $extends'));
  expect(() => cachedPrismaClient(kind, { $extends:0 })).toThrow(new TypeError('Prisma client must support $extends'));
  expect(() => cachedPrismaClient(kind, { $extends:() => null })).toThrow(new TypeError('Prisma extension returned no client'));
  const failure = new Error('extension failure');
  expect(() => cachedPrismaClient(kind, { $extends:() => { throw failure; } })).toThrow(failure);
});

it('keeps disabled D1 and invalid Yandex scopes on the original Prisma client', () => {
  const client = { $extends:vi.fn() };
  expect(withD1PrismaCache(client, {}, config)).toBe(client);
  expect(withYandexPrismaCache(client, { store:fixture().store, config, scope:null, readModels:profile.readModels, inTransaction:() => false })).toBe(client);
  expect(client.$extends).not.toHaveBeenCalled();
});
