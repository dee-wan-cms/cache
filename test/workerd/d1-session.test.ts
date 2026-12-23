import { afterAll, beforeAll, expect, it } from 'vitest';
import { startRig, until, type Rig } from './rig';

let rig: Rig;
beforeAll(async () => { rig = await startRig(); });
afterAll(async () => { await rig.dispose(); });

it('reuses a Prisma WASM client across mutation, anchored read and a physical alias', async () => {
  await rig.reset();
  const write = await rig.session('session-user', { method:'POST' });
  expect(write.status, await write.clone().text()).toBe(200);
  const bookmark = write.headers.get('X-Dee-Wan-D1-Bookmarks');
  expect(bookmark).toBeTruthy();
  const read = await rig.session('session-user', { headers:{ 'X-Dee-Wan-D1-Bookmarks':bookmark ?? '' } });
  expect(read.status, await read.clone().text()).toBe(200);
  const result = await read.json() as { rows:Array<{ name:string }>; alias:{ total:number }; clientCount:number; cacheHits:number };
  expect(result.rows.map((row) => row.name)).toEqual(['session-user']);
  expect(result.alias.total).toBe(1);
  expect(result.clientCount).toBe(1);
  expect(result.cacheHits).toBeGreaterThan(0);
  expect(read.headers.get('X-Dee-Wan-D1-Bookmarks')).toBeTruthy();
});

it('keeps concurrent tenant-filtered Prisma operations isolated', async () => {
  await rig.reset();
  const responses = await Promise.all(['tenant-a', 'tenant-b'].map((name) => rig.session(name, { method:'POST' })));
  for (let i = 0; i < responses.length; i++) {
    const response = responses[i];
    expect(response?.status).toBe(200);
    const result = await response?.json() as { rows:Array<{ name:string }>; alias:{ total:number }; clientCount:number; cacheHits:number };
    expect(result.rows.map((row) => row.name)).toEqual([['tenant-a', 'tenant-b'][i]]);
    expect(result.alias.total).toBe(1);
    expect(result.clientCount).toBe(1);
  }
});

it('completes scoped reads and writes while a coordinator write fence is pending', async () => {
  await rig.reset();
  expect((await rig.session('race-reader', { method:'POST' })).status).toBe(200);
  const response = await rig.sessionPendingWriteRace();
  expect(response.status, await response.clone().text()).toBe(200);
  const result = await response.json() as { read:{ rows:Array<{ name:string }> }; write:{ written:boolean }; readBookmark:string; writeBookmark:string };
  expect(result.read.rows.map((row) => row.name)).toEqual(['race-reader']);
  expect(result.write.written).toBe(true);
  expect(result.readBookmark).toBeTruthy();
  expect(result.writeBookmark).toBeTruthy();
  const check = await rig.session('race-writer');
  const body = await check.json() as { rows:Array<{ name:string }> };
  expect(body.rows.map((row) => row.name)).toEqual(['race-writer']);
});

it('isolates concurrent cached unique and first reads on one Prisma client', async () => {
  await rig.reset();
  for (const name of ['unique-a', 'unique-b']) expect((await rig.session(name, { method:'POST' })).status).toBe(200);
  for (const name of ['unique-a', 'unique-b']) expect((await rig.sessionUnique(name, true)).status).toBe(200);
  const before = await (await rig.sessionUnique('unique-a', true)).json() as { cacheHits:number };
  let highestHits = before.cacheHits;
  for (let wave = 0; wave < 2; wave++) {
    const names = ['unique-a', 'unique-b', 'unique-a', 'unique-b'];
    const responses = await Promise.all(names.map((name) => rig.sessionUnique(name)));
    for (const [index, response] of responses.entries()) {
      expect(response.status, await response.clone().text()).toBe(200);
      const result = await response.json() as { unique:{ name:string }; first:{ name:string }; clientCount:number; cacheHits:number };
      expect(result.unique.name).toBe(names[index]);
      expect(result.first.name).toBe(names[index]);
      expect(result.clientCount).toBe(1);
      highestHits = Math.max(highestHits, result.cacheHits);
      expect(response.headers.get('X-Dee-Wan-D1-Bookmarks')).toBeTruthy();
    }
  }
  expect(highestHits).toBeGreaterThan(before.cacheHits);
});

it('completes a mutation while same-isolate response warming holds a Prisma read', async () => {
  await rig.reset();
  expect((await rig.session('race-reader', { method:'POST' })).status).toBe(200);
  const response = await rig.sessionWarmWriteRace();
  expect(response.status, await response.clone().text()).toBe(200);
  const result = await response.json() as { status:number; body:{ written:boolean }; bookmark:string };
  expect(result.status).toBe(200);
  expect(result.body.written).toBe(true);
  expect(result.bookmark).toBeTruthy();
  const check = await rig.session('warm-writer');
  const body = await check.json() as { rows:Array<{ name:string }> };
  expect(body.rows.map((row) => row.name)).toEqual(['warm-writer']);
});

it('keeps an aborted warm source alive until its Prisma admission is released', async () => {
  await rig.reset();
  expect((await rig.session('race-reader', { method:'POST' })).status).toBe(200);
  expect((await rig.warmAbort('trigger')).status).toBe(200);
  const status = async () => await (await rig.warmAbort('status')).json() as { entered:boolean; batchDone:boolean };
  try {
    await until(status, (value) => value.entered, 'warm Prisma read admitted');
    expect((await rig.warmAbort('cancel', 'POST')).status).toBe(200);
    await until(status, (value) => value.batchDone, 'aborted warm batch finished');
  } finally {
    await rig.warmAbort('release', 'POST');
  }
  const write = await rig.warmAbort('write', 'POST');
  expect(write.status, await write.clone().text()).toBe(200);
  expect(await write.json()).toEqual({ written:true });
  expect(write.headers.get('X-Dee-Wan-D1-Bookmarks')).toBeTruthy();
});

it('runs a Prisma array transaction through one admission group', async () => {
  await rig.reset();
  await rig.session('batch-user', { method:'POST' });
  const response = await rig.sessionBatch('batch-user');
  expect(response.status, await response.clone().text()).toBe(200);
  const result = await response.json() as { batch:[Array<{ name:string }>, number] };
  expect(result.batch[0].map((row) => row.name)).toEqual(['batch-user']);
  expect(result.batch[1]).toBe(1);
});

it('preserves WebSocket upgrades without opening a D1 session', async () => {
  const { build } = await import('esbuild');
  const { Miniflare } = await import('miniflare');
  const { resolve } = await import('node:path');
  const source = `
import { wrapD1ReadSessionHandler } from './session';
const handler = wrapD1ReadSessionHandler(async () => {
  const pair = new WebSocketPair();
  pair[1].accept();
  return new Response(null, { status:101, webSocket:pair[0] });
}, { bindingNames:['DB'], bindingPrefixes:[], databaseIdsEnv:'IDS' });
export default { fetch:handler };
`;
  const bundle = await build({ stdin:{ contents:source, resolveDir:resolve(__dirname, '../../src/d1'), loader:'ts' }, bundle:true, format:'esm', platform:'neutral', target:'es2022', external:['node:async_hooks'], write:false });
  const output = bundle.outputFiles[0];
  if (!output) throw new Error('missing worker bundle');
  const worker = new Miniflare({ modules:true, script:output.text, compatibilityDate:'2026-01-01', compatibilityFlags:['nodejs_compat'], bindings:{ IDS:'invalid' } });
  try {
    const response = await worker.dispatchFetch('http://cache.test/socket', { headers:{ upgrade:'websocket' } });
    expect(response.status).toBe(101);
    expect(response.webSocket).toBeTruthy();
    response.webSocket?.accept();
    response.webSocket?.close();
  } finally { await worker.dispose(); }
});

it.each([false, true])('reuses both rows and count after a concurrent cold page read (hook %s)', async (hook) => {
  await rig.reset();
  expect((await rig.session('page-user', { method:'POST' })).status).toBe(200);
  const cold = await rig.sessionPage('page-user', hook);
  expect(cold.status, await cold.clone().text()).toBe(200);
  const first = await cold.json() as { rows:Array<{ name:string }>; count:number; sourceReads:number };
  expect(first.rows.map((row) => row.name)).toEqual(['page-user']);
  expect(first.count).toBe(1);
  const warm = await rig.sessionPage('page-user', hook);
  expect(warm.status, await warm.clone().text()).toBe(200);
  const second = await warm.json() as typeof first;
  expect(second.rows).toEqual(first.rows);
  expect(second.count).toBe(1);
  expect(second, JSON.stringify({ first, second })).toMatchObject({ sourceReads:first.sourceReads });
});

it.each([false, true])('repairs a cached page for a newer session bookmark (hook %s)', async (hook) => {
  await rig.reset();
  expect((await rig.session('bookmark-user', { method:'POST' })).status).toBe(200);
  expect((await rig.sessionPage('bookmark-user', hook)).status).toBe(200);
  const bookmark = await rig.advanceSession('bookmark-user');
  const repaired = await rig.sessionPage('bookmark-user', hook, bookmark);
  expect(repaired.status, await repaired.clone().text()).toBe(200);
  const first = await repaired.json() as { rows:Array<{ email:string }>; sourceReads:number };
  expect(first.rows[0]?.email).toBe('bookmark-user-new@example.test');
  const repeated = await rig.sessionPage('bookmark-user', hook, bookmark);
  const second = await repeated.json() as typeof first;
  expect(second.rows).toEqual(first.rows);
  expect(second.sourceReads).toBe(first.sourceReads);
});


it('uses the built strict-primary API for native D1 mutation, Prisma cache reads and a physical alias', async () => {
  await rig.reset();
  const physicalId = '00000000-0000-0000-0000-000000000001';
  const headers = { 'x-cache-test-primary-only':'1' };
  const summarize = async (response: Awaited<ReturnType<Rig['session']>>) => {
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object') throw new Error('Expected session response object');
    const rows: unknown = Reflect.get(body, 'rows');
    const alias: unknown = Reflect.get(body, 'alias');
    const cacheHits: unknown = Reflect.get(body, 'cacheHits');
    if (!Array.isArray(rows) || !alias || typeof alias !== 'object' || typeof cacheHits !== 'number')
      throw new Error('Expected native session rows, alias result and existing cache-hit count');
    const names = rows.map((row: unknown) => {
      if (!row || typeof row !== 'object' || typeof Reflect.get(row, 'name') !== 'string') throw new Error('Expected native User name');
      return Reflect.get(row, 'name');
    });
    return { names, aliasTotal:Reflect.get(alias, 'total'), cacheHits };
  };
  const bookmarkOf = (response: Awaited<ReturnType<Rig['session']>>) => {
    const encoded = response.headers.get('X-Dee-Wan-D1-Bookmarks');
    if (!encoded) throw new Error('Expected real D1 session bookmark');
    const bookmarks: unknown = JSON.parse(encoded);
    if (!bookmarks || typeof bookmarks !== 'object' || Array.isArray(bookmarks)) throw new Error('Expected physical bookmark map');
    expect(Object.keys(bookmarks)).toEqual([physicalId]);
    expect(Reflect.get(bookmarks, physicalId)).toBeTypeOf('string');
    expect(Reflect.get(bookmarks, physicalId)).not.toBe('');
    return encoded;
  };
  const write = await rig.session('strict-session-user', { method:'POST', headers });
  expect(write.status, await write.clone().text()).toBe(200);
  const floor = bookmarkOf(write);
  const written = await summarize(write);
  expect(written.names).toEqual(['strict-session-user']);
  expect(written.aliasTotal).toBe(1);
  const read = await rig.session('strict-session-user', { headers:{ ...headers, 'X-Dee-Wan-D1-Bookmarks':floor } });
  expect(read.status, await read.clone().text()).toBe(200);
  bookmarkOf(read);
  const result = await summarize(read);
  expect(result.names).toEqual(['strict-session-user']);
  expect(result.aliasTotal).toBe(1);
  expect(result.cacheHits).toBeGreaterThan(written.cacheHits);
});

it('admits the next request promptly after a queued request ended without its admission', async () => {
  await rig.admission('reset');
  const holder = rig.admission('hold?label=holder');
  await until(async () => (await (await rig.admission('status')).json()) as { entered:number }, (value) => value.entered === 1, 'holder admitted');
  expect((await rig.admission('detach?label=detached')).status).toBe(200);
  const waiting = rig.admission('wait?label=next');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const released = Date.now();
  await rig.admission('release');
  const next = await waiting;
  expect(next.status, await next.clone().text()).toBe(200);
  expect(Date.now() - released).toBeLessThan(1000);
  expect((await holder).status).toBe(200);
  const status = await (await rig.admission('status')).json() as { ran:string[] };
  expect(status.ran).not.toContain('detached');
});

const admissionStatus = async () => (await (await rig.admission('status')).json()) as { entered:number; ran:string[] };
const expectAdmitted = async (path: string) => {
  const started = Date.now();
  const response = await rig.admission(path);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(Date.now() - started).toBeLessThan(10_000);
};
const cancelHolder = async (path: string, label = 'cancelled') => {
  await rig.admission('reset');
  const cancelled = await rig.admission(`cancel?holder=${path}&label=${label}`);
  expect(await cancelled.json()).toEqual({ holder:'cancelled' });
  await rig.admission('release');
};

it('admits the next requests after the request holding the admission was cancelled', async () => {
  await cancelHolder('hold');
  await expectAdmitted('wait?label=next');
  await expectAdmitted('wait?label=after');
  expect((await admissionStatus()).ran).toEqual(['next', 'after']);
});

const giveUp = async (after: number) => (await rig.admission(`give-up?label=dead&after=${after}`)).json();

it('frees a dead holder although each earlier waiter gave up within a second', async () => {
  await cancelHolder('hold');
  for (let count = 0; count < 4; count++) expect(await giveUp(1_000)).toEqual({ waiter:count < 3 ? 'gave up' : expect.any(String) });
  const started = Date.now();
  await expectAdmitted('wait?label=next');
  expect(Date.now() - started).toBeLessThan(1_500);
});

it('serves every live waiter queued among dead ones behind a dead holder', async () => {
  await cancelHolder('hold');
  const waiters: Promise<unknown>[] = [];
  for (const label of ['first', 'second', 'third']) {
    waiters.push(giveUp(500).then((result) => expect(result).toEqual({ waiter:'gave up' })), expectAdmitted(`wait?label=${label}`));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await Promise.all(waiters);
  expect((await admissionStatus()).ran).toEqual(['first', 'second', 'third']);
});

it('keeps many waiters out while a slow live holder runs', async () => {
  await rig.admission('reset');
  const holder = rig.admission('hold?label=holder');
  await until(admissionStatus, (value) => value.entered === 1, 'holder admitted');
  const waiting = Array.from({ length:12 }, (_, index) => rig.admission(`wait?label=waiter-${index}`));
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  expect((await admissionStatus()).ran).toEqual([]);
  await rig.admission('release');
  for (const response of await Promise.all([holder, ...waiting])) expect(response.status).toBe(200);
  expect((await admissionStatus()).ran[0]).toBe('holder');
});

it('serves Prisma reads after a request was cancelled inside a Prisma query', async () => {
  await rig.reset();
  await cancelHolder('prisma');
  await expectAdmitted('prisma?label=next');
  await expectAdmitted('prisma?label=after');
  expect((await admissionStatus()).ran).toEqual(['cancelled', 'next', 'after']);
});

it('serves the same Prisma read after the request filling it was cancelled', async () => {
  await rig.reset();
  await cancelHolder('prisma', 'shared-key');
  await expectAdmitted('prisma?label=shared-key');
  expect((await admissionStatus()).entered).toBe(1);
});

it('closes the fence of a Prisma write whose request was cancelled in the middle', async () => {
  await rig.reset();
  await cancelHolder('prisma-write', 'cancelled-write');
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(await (await rig.admission('fence')).json()).toBe(false);
  const written = await (await rig.session('cancelled-write')).json() as { rows:unknown[] };
  expect(written.rows).toHaveLength(1);
});

it('admits the next request after a response ended the request that still held the admission', async () => {
  await rig.admission('reset');
  expect((await rig.admission('hold-detached?label=detached')).status).toBe(200);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await rig.admission('release');
  await expectAdmitted('wait?label=next');
});

it.each(['hold', 'hold-after-response'])('keeps waiters out while a slow live holder runs (%s)', async (path) => {
  await rig.admission('reset');
  const holder = rig.admission(`${path}?label=holder`);
  await until(admissionStatus, (value) => value.entered === 1, 'holder admitted');
  const waiting = rig.admission('wait?label=next');
  await new Promise((resolve) => setTimeout(resolve, 8_000));
  expect((await admissionStatus()).ran).toEqual([]);
  await rig.admission('release');
  expect((await waiting).status).toBe(200);
  expect((await holder).status).toBe(200);
  expect((await admissionStatus()).ran).toEqual(['holder', 'next']);
});

it('keeps waiters out while a live holder is silent on one long wait', async () => {
  await rig.admission('reset');
  const holder = rig.admission('hold-one-wait?label=holder');
  await until(admissionStatus, (value) => value.entered === 1, 'holder admitted');
  expect((await rig.admission('wait?label=next')).status).toBe(200);
  const held = await holder;
  expect(held.status, await held.clone().text()).toBe(200);
  expect((await admissionStatus()).ran).toEqual(['holder', 'next']);
});
