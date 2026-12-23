import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { until } from './rig';

const source = `
import { wrapD1Handler } from './env';
import { cacheD1Read } from './read';
import { wrapD1ReadSessionHandler } from './session';
import { createDurableObjectStore } from '../cloudflare/store';
import { CacheCoordinator as Coordinator } from '../cloudflare/coordinator';
const id = '00000000-0000-0000-0000-000000000001';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export class CacheCoordinator extends Coordinator {
  replyDelay = 0;
  delayReplies(ms) { this.replyDelay = ms; }
  async beginWrite(request) {
    super.beginWrite(request);
    if (this.replyDelay) await sleep(this.replyDelay);
  }
  async read(request) {
    const response = super.read(request);
    if (this.replyDelay) await sleep(this.replyDelay);
    return response;
  }
}
const profile = { envPrefix:'TEST_CACHE', bindingNames:['DB'], bindingPrefixes:[], coordinatorNamePrefix:'test:', coordinatorClass:'CacheCoordinator', readModels:[], unfencedWriteTables:[] };
const state = { sources:[], released:true };
const stub = (env) => env.TEST_CACHE_COORDINATOR.get(env.TEST_CACHE_COORDINATOR.idFromName('test:' + id));
async function read(url, env) {
  const label = url.searchParams.get('label');
  const row = await cacheD1Read(env.DB, { key:url.searchParams.get('key'), scope:'fill', dependencies:[env.DB] }, async () => {
    const value = await env.DB.prepare('SELECT value FROM item WHERE id = 1').first();
    state.sources.push(label);
    while (!state.released) await sleep(10);
    return value;
  });
  return Response.json(row);
}
async function cancel(url, env) {
  const caller = new AbortController();
  const target = env.SELF.fetch('http://fill/' + (url.searchParams.get('path') ?? 'read') + url.search, { method:url.searchParams.has('path') ? 'POST' : 'GET', signal:caller.signal }).then(() => 'answered', () => 'cancelled');
  const after = Number(url.searchParams.get('after'));
  if (after) await sleep(after);
  else while (!state.sources.includes(url.searchParams.get('label'))) await sleep(5);
  caller.abort();
  return Response.json(await target);
}
async function write(url, env) {
  if (url.searchParams.has('key')) await read(url, env);
  await env.DB.prepare('UPDATE item SET value = ? WHERE id = 1').bind(url.searchParams.get('value')).run();
  return Response.json('written');
}
async function detach(url, env, context) {
  if (url.searchParams.has('started')) {
    context.waitUntil(read(url, env));
    while (!state.sources.includes(url.searchParams.get('label'))) await sleep(5);
  } else context.waitUntil(sleep(100).then(() => read(url, env)));
  return Response.json('left');
}
async function control(url, env) {
  const store = createDurableObjectStore(env.TEST_CACHE_COORDINATOR, { name:'test:' + id });
  const lease = { fences:['g'], generation:'1', leaseMs:60_000, token:'open-write' };
  switch (url.pathname) {
    case '/hold': state.sources = []; state.released = false; break;
    case '/release': state.released = true; break;
    case '/begin-write': await store.beginWrite(lease); break;
    case '/end-write': await store.endWrite(lease); break;
    case '/delay': await stub(env).delayReplies(Number(url.searchParams.get('ms'))); break;
    case '/update': await env.DB.prepare('UPDATE item SET value = ? WHERE id = 1').bind(url.searchParams.get('value')).run(); break;
    case '/fence': return Response.json((await store.inspectFences({ fences:['g'], generation:'1' })).pending);
  }
  return Response.json(state.sources);
}
const cached = wrapD1Handler(async (request, env, context) => {
  const url = new URL(request.url);
  try {
    if (url.pathname === '/read' || url.pathname === '/sessionless') return await read(url, env);
    if (url.pathname === '/write') return await write(url, env);
    if (url.pathname === '/detach') return await detach(url, env, context);
    if (url.pathname === '/cancel') return await cancel(url, env);
    return await control(url, env);
  } catch (error) { return Response.json(error.name, { status:error.status ?? 500 }); }
}, profile);
const handler = wrapD1ReadSessionHandler(cached, { bindingNames:['DB'], bindingPrefixes:[], databaseIdsEnv:'TEST_CACHE_DATABASE_IDS' });
export default { fetch:(request, env, context) => (request.url.includes('/sessionless') ? cached : handler)(request, { ...env, TEST_CACHE_ENABLED:'true', TEST_CACHE_GENERATION:'1', TEST_CACHE_DATABASE_IDS:JSON.stringify({ DB:id }) }, context) };
`;

type Isolate = 'fill-a' | 'fill-b';
let mf: Miniflare;
let run = 0;
let key = '';

beforeAll(async () => {
  const bundle = await build({ stdin:{ contents:source, resolveDir:resolve(import.meta.dirname, '../../src/d1'), loader:'ts' }, bundle:true, format:'esm', platform:'neutral', target:'es2022', external:['cloudflare:workers', 'node:async_hooks'], write:false });
  const script = bundle.outputFiles[0]?.text;
  if (!script) throw new Error('missing worker bundle');
  const worker = (name: Isolate) => ({
    name, script, modules:true, compatibilityDate:'2026-01-01', compatibilityFlags:['nodejs_compat'], d1Databases:{ DB:'fill-db' }, serviceBindings:{ SELF:name },
    durableObjects:{ TEST_CACHE_COORDINATOR:{ className:'CacheCoordinator', scriptName:'fill-a', useSQLite:true } },
  });
  mf = new Miniflare({ workers:[worker('fill-a'), worker('fill-b')] });
  const db = await mf.getD1Database('DB', 'fill-a');
  await db.batch([db.prepare('CREATE TABLE item (id INTEGER PRIMARY KEY, value TEXT)'), db.prepare("INSERT INTO item VALUES (1, 'old')")]);
});
afterAll(async () => { await mf.dispose(); });
beforeEach(async () => {
  key = `key-${run++}`;
  await call('/hold');
});

async function call(path: string, isolate: Isolate = 'fill-a'): Promise<{ status:number; body:unknown; ms:number }> {
  const started = Date.now();
  const worker = await mf.getWorker(isolate);
  const response = await worker.fetch(`http://fill${path}`);
  return { status:response.status, body:await response.json(), ms:Date.now() - started };
}
const read = (label: string, isolate?: Isolate) => call(`/read?key=${key}&label=${label}`, isolate);
const cancel = async (after = 0) => expect((await call(`/cancel?key=${key}&label=cancelled&after=${after}`)).body).toBe('cancelled');
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

it.each(['fill-a', 'fill-b'] as const)('serves a read from %s promptly after the request filling its key was cancelled', async (isolate) => {
  await cancel();
  await call('/release');
  const next = await read('next', isolate);
  expect(next).toMatchObject({ status:200, body:{ value:'old' } });
  expect(next.ms).toBeLessThan(5_000);
});

it('serves the next read promptly after a request was cancelled while its fill lock was on the way', async () => {
  await call('/release');
  await call('/delay?ms=600');
  await cancel(300);
  await call('/delay?ms=0');
  const next = await read('next');
  expect(next).toMatchObject({ status:200, body:{ value:'old' } });
  expect(next.ms).toBeLessThan(5_000);
});

it('serves the next read promptly after a cancelled read held the uncached turn during a write', async () => {
  await call('/begin-write');
  try {
    await cancel();
    await call('/release');
    const next = await read('next');
    expect(next).toMatchObject({ status:200, body:{ value:'old' } });
    expect(next.ms).toBeLessThan(5_000);
  } finally { await call('/end-write'); }
});

it('answers every read that joined a fill whose request was then cancelled', async () => {
  const cancelled = cancel();
  const joined = Promise.all(['one', 'two', 'three', 'four'].map((label) => read(label)));
  await cancelled;
  await call('/release');
  for (const answer of await joined) {
    expect(answer).toMatchObject({ status:200, body:{ value:'old' } });
    expect(answer.ms).toBeLessThan(5_000);
  }
});

it('keeps one fill while a slow live request leads it and other readers are cancelled', async () => {
  const leader = read('leader');
  await until(() => call('/status'), ({ body }) => Array.isArray(body) && body.includes('leader'), 'leader reading its source');
  await cancel(200);
  const waiting = [read('same-isolate'), read('other-isolate', 'fill-b')];
  await pause(6_000);
  expect((await call('/status')).body).toEqual(['leader']);
  await call('/release');
  for (const answer of await Promise.all([leader, ...waiting])) expect(answer).toMatchObject({ status:200, body:{ value:'old' } });
  expect((await call('/status')).body).toEqual(['leader']);
  expect((await call('/status', 'fill-b')).body).not.toContain('other-isolate');
});

it('never serves the value a cancelled fill read before a write', async () => {
  await cancel();
  await call('/update?value=new');
  await call('/release');
  expect(await read('next')).toMatchObject({ status:200, body:{ value:'new' } });
  await pause(200);
  expect(await read('later', 'fill-b')).toMatchObject({ status:200, body:{ value:'new' } });
  await call('/update?value=old');
});

it('gives a reader without a session the real value of a read that began after its response', async () => {
  await call('/release');
  await call(`/detach?key=${key}&label=detached`);
  await until(() => call('/status'), ({ body }) => Array.isArray(body) && body.includes('detached'), 'detached read');
  await pause(200);
  expect(await call(`/sessionless?key=${key}&label=sessionless`)).toMatchObject({ status:200, body:{ value:'old' } });
  expect((await call('/status')).body).toEqual(['detached']);
});

it('refills for a session reader when the response ended before the fill did', async () => {
  await call(`/detach?key=${key}&label=detached&started=1`);
  await call('/release');
  await pause(200);
  expect(await read('session')).toMatchObject({ status:200, body:{ value:'old' } });
  expect(await read('again')).toMatchObject({ status:200, body:{ value:'old' } });
  expect((await call('/status')).body).toEqual(['detached', 'session']);
});

const expectClosedFence = async (value: string) => {
  await pause(1_500);
  expect((await call('/fence')).body).toBe(false);
  await call('/release');
  for (const label of ['first', 'second']) expect(await read(label)).toMatchObject({ status:200, body:{ value } });
  expect((await call('/status')).body).not.toContain('second');
};

it('closes the fence of a write that follows the read during which its request was cancelled', async () => {
  await call('/delay?ms=300');
  expect((await call(`/cancel?path=write&key=${key}&label=cancelled&value=resumed`)).body).toBe('cancelled');
  await call('/release');
  await pause(1_000);
  await call('/delay?ms=0');
  await expectClosedFence('resumed');
});

it('closes the fence of a write whose request was cancelled in the middle', async () => {
  await call('/delay?ms=600');
  expect((await call('/cancel?path=write&value=middle&after=300')).body).toBe('cancelled');
  await call('/delay?ms=0');
  await expectClosedFence('middle');
});
