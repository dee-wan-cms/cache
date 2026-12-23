import { PrismaD1 } from "@prisma/adapter-d1";

import type { CacheCoordinator, CoordinatorLocationHint } from "../../../dist/cloudflare/index.js";
import type { CacheShape, CacheStore, CacheTestHooks, InvalidationTarget } from "../../../dist/index.js";

import { createDurableObjectStore } from "../../../dist/cloudflare/index.js";
import { createCacheExtension } from "../../../dist/index.js";
import { limitReadResponseLeaseUntil, wrapReadResponseLease } from "../../../dist/response-lease.js";
import { D1_PRIMARY_ONLY_BINDINGS_SUPPORTED, createD1CacheRuntime, fenceD1Writes, withD1PrismaCache, wrapD1ReadSessionHandler, prismaD1SessionDatabase, runD1SessionOperation, d1SessionCacheHooks } from "../../../dist/d1/index.js";
import { cacheConfig } from "../generated/cache/cache-config";
import { Prisma, PrismaClient } from "../generated/prisma";

export interface Env {
  COORDINATOR: DurableObjectNamespace<CacheCoordinator>;
  DB: D1Database;
  OTHER: D1Database;
  SELF: Fetcher;
  SMOKE_TOKEN?: string;
}

type Step =
  | { args?: unknown; model: string; op: string }
  | { seedMeasure: number; meta?: "DbNull" | "JsonNull" }
  | { fluentPosts: number }
  | { metaIs: "DbNull" | "JsonNull" }
  | { transaction: "batch" | "interactive"; steps: Array<{ args?: unknown; model: string; op: string }> }
  | { invalidate: InvalidationTarget }
  | { params?: Array<number | string>; raw: string; rawTarget?: InvalidationTarget }
  | { rawDependency: string };

interface RunRequest {
  locationHint?: CoordinatorLocationHint;
  fillPollDelaysMs?: number[];
  barrierAfterBegin?: string;
  barrierAfterFill?: string;
  coordinator?: "broken" | "ok";
  coordinatorName?: string;
  enabled?: boolean;
  generation?: string;
  coordinationGeneration?: string;
  fencedRaw?: boolean;
  rawBarrier?: string;
  dependencyScope?: string;
  primaryOnly?: boolean;
  barrierOnHit?: string;
  outageProbe?: string;
  outageInspect?: string;
  outageBarrier?: string;
  outageFail?: boolean;
  brokenDependency?: boolean;
  innerProbe?: "inside" | "outside";
  tenantName?: string;
  leaseMs?: number;
  lockMs?: number;
  disableWaitUntil?: boolean;
  maxValueBytes?: number;
  scope?: string;
  shape?: CacheShape;
  skipEndWrite?: boolean;
  steps: Step[];
}

let isolateId: string | undefined;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const brokenStore: CacheStore = {
  beginWrite: () => Promise.reject(new Error("coordinator down")),
  endWrite: () => Promise.reject(new Error("coordinator down")),
  invalidate: () => Promise.reject(new Error("coordinator down")),
  read: () => Promise.reject(new Error("coordinator down")),
  release: () => Promise.reject(new Error("coordinator down")),
  write: () => Promise.reject(new Error("coordinator down")),
};

async function waitAtBarrier(db: D1Database, name: string): Promise<void> {
  await db.prepare("INSERT OR REPLACE INTO Barrier (name, state) VALUES (?, 'waiting')").bind(name).run();
  for (let i = 0; i < 1000; i++) {
    const row = await db.prepare("SELECT state FROM Barrier WHERE name = ?").bind(name).first<{ state: string }>();
    if (row?.state === "released") return;
    await sleep(10);
  }
  throw new Error(`barrier ${name} was never released`);
}

function countingDb(db: D1Database, counter: { statements: number }): D1Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => {
          counter.statements++;
          return target.prepare(query);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type OperationStep = { args?: unknown; model: string; op: string };
type SeedStep = Extract<Step, { seedMeasure: number }>;
type MetaStep = Extract<Step, { metaIs: "DbNull" | "JsonNull" }>;
type TransactionStep = Extract<Step, { transaction: "batch" | "interactive" }>;
type RawStep = Extract<Step, { raw: string }>;
type ClientStep = Exclude<Step, SeedStep | MetaStep | TransactionStep>;
type RawOrOperationStep = Exclude<ClientStep, Extract<Step, { invalidate: InvalidationTarget }> | Extract<Step, { fluentPosts: number }>>;

function getMember(target: unknown, name: string): unknown {
  return target && typeof target === "object" ? Reflect.get(target, name) : undefined;
}

function callClientMethod(client: object, name: string, args: unknown[]): unknown {
  const method: unknown = Reflect.get(client, name);
  if (typeof method !== "function") throw new Error(`missing ${name}`);
  return Reflect.apply(method, client, args);
}

function seedMeasure(base: PrismaClient, step: SeedStep) {
  return base.measure.create({
    data: {
      amount: new Prisma.Decimal("10.25"),
      at: new Date("2026-09-17T01:02:03.004Z"),
      big: 1234567890123n,
      blob: new Uint8Array([0, 255, 7]),
      id: step.seedMeasure,
      meta: step.meta ? Prisma[step.meta] : { $t: "d", nested: [{ $t: "o", v: 1 }], v: "not a date" },
    },
  });
}

function runRaw(client: object, env: Env, step: RawStep): unknown {
  const statement = () => env.DB.prepare(step.raw).bind(...(step.params ?? [])).run().then(() => null);
  if (!step.rawTarget) return statement();
  return callClientMethod(client, "$cacheRawWrite", [step.rawTarget, statement]);
}

function runFluentPosts(client: object, id: number): unknown {
  const users: unknown = Reflect.get(client, "user");
  const findUnique = getMember(users, "findUnique");
  if (typeof findUnique !== "function") throw new Error("missing user.findUnique");
  const pending: unknown = Reflect.apply(findUnique, users, [{ where: { id } }]);
  const posts = getMember(pending, "posts");
  if (typeof posts !== "function") throw new Error("missing fluent posts()");
  return Reflect.apply(posts, pending, [{ orderBy: { id: "asc" } }]);
}

function runTransaction(client: object, step: TransactionStep): Promise<unknown> {
  const transaction: unknown = Reflect.get(client, "$transaction");
  if (typeof transaction !== "function") throw new Error("missing $transaction");
  const pending: unknown =
    step.transaction === "batch"
      ? Reflect.apply(transaction, client, [step.steps.map((inner) => callOperation(client, inner))])
      : Reflect.apply(transaction, client, [
          async (tx: object) => {
            const out: unknown[] = [];
            for (const inner of step.steps) out.push(await callOperation(tx, inner));
            return out;
          },
        ]);
  return Promise.race([
    pending,
    sleep(8000).then(() => {
      throw new Error("transaction did not settle within 8 s");
    }),
  ]);
}

function runRawOrOperationStep(client: object, env: Env, step: RawOrOperationStep): unknown {
  if ("rawDependency" in step) return env.OTHER.prepare(step.rawDependency).run();
  if ("raw" in step) return runRaw(client, env, step);
  return callOperation(client, step);
}

function runClientStep(client: object, env: Env, step: ClientStep): unknown {
  if ("invalidate" in step) return callClientMethod(client, "$cacheInvalidate", [step.invalidate]);
  if ("fluentPosts" in step) return runFluentPosts(client, step.fluentPosts);
  return runRawOrOperationStep(client, env, step);
}

async function runStep(client: object, base: PrismaClient, env: Env, step: Step): Promise<unknown> {
  if ("seedMeasure" in step) return seedMeasure(base, step);
  if ("transaction" in step) return runTransaction(client, step);
  if ("metaIs" in step) {
    return callOperation(client, { args: { orderBy: { id: "asc" }, select: { id: true }, where: { meta: { equals: Prisma[step.metaIs] } } }, model: "measure", op: "findMany" });
  }
  return runClientStep(client, env, step);
}

function callOperation(client: object, step: OperationStep): unknown {
  const delegate: unknown = Reflect.get(client, step.model);
  const method = getMember(delegate, step.op);
  if (typeof method !== "function") throw new Error(`unknown operation ${step.model}.${step.op}`);
  return Reflect.apply(method, delegate, [step.args]);
}

function hooksFor(request: RunRequest, db: D1Database): CacheTestHooks {
  const { barrierAfterBegin, barrierAfterFill, skipEndWrite } = request;
  return {
    ...(barrierAfterBegin ? { afterBeginWrite: () => waitAtBarrier(db, barrierAfterBegin) } : {}),
    ...(barrierAfterFill ? { afterFillQuery: () => waitAtBarrier(db, barrierAfterFill) } : {}),
    ...(skipEndWrite ? { skipEndWrite: () => true } : {}),
  };
}

const describeBigint = (value: unknown) => (typeof value === "bigint" ? `bigint:${value}` : undefined);
const describeDate = (value: unknown) => (value instanceof Date ? `date:${value.toISOString()}` : undefined);
const describeBytes = (value: unknown) => (value instanceof Uint8Array ? `bytes:${Array.from(value).join(",")}` : undefined);
const describeDecimal = (value: unknown) => (Prisma.Decimal.isDecimal(value) ? `decimal:${value.toFixed()}` : undefined);
const scalarDescribers = [describeBigint, describeDate, describeBytes, describeDecimal];

function describeScalar(value: unknown): string | undefined {
  for (const describeOne of scalarDescribers) {
    const described = describeOne(value);
    if (described !== undefined) return described;
  }
  return undefined;
}

function describeContainer(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(describe);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, describe(inner)]));
  return value;
}

function describe(value: unknown): unknown {
  const scalar = describeScalar(value);
  return scalar !== undefined ? scalar : describeContainer(value);
}

function innerProbe(counter: { inner: number }) {
  return {
    name: "inner-probe",
    query: {
      $allModels: {
        $allOperations({ args, query }: { args: unknown; query: (args: unknown) => Promise<unknown> }) {
          counter.inner++;
          return query(args);
        },
      },
    },
  };
}

const outageStates = new Map<string, { active:number; max:number; calls:number }>();
function outageDatabase(name: string, request: RunRequest, db: D1Database): D1Database {
  let state = outageStates.get(name);
  if (!state) { state = { active:0, max:0, calls:0 }; outageStates.set(name, state); }
  const current = state;
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(target, property) {
    if (property === 'bind') return (...values: unknown[]) => wrap(target.bind(...values));
    if (property === 'raw') return async (...args: unknown[]) => {
      current.active++; current.calls++; current.max = Math.max(current.max, current.active);
      try {
        if (request.outageBarrier) await waitAtBarrier(db, request.outageBarrier);
        if (request.outageFail) throw new Error('outage source failure');
        return await Reflect.apply(target.raw, target, args);
      } finally { current.active--; }
    };
    const member: unknown = Reflect.get(target, property, target);
    return typeof member === 'function' ? member.bind(target) : member;
  } });
  return new Proxy(db, { get(target, property) {
    if (property === 'prepare') return (sql:string) => wrap(target.prepare(sql));
    const member: unknown = Reflect.get(target, property, target);
    return typeof member === 'function' ? member.bind(target) : member;
  } });
}

function tenantFilter(name: string) {
  return {
    name: "tenant-filter",
    query: {
      user: {
        findMany({ args, query }: { args: { where?: object }; query: (args: unknown) => Promise<unknown> }) {
          return query({ ...args, where: { ...args.where, name } });
        },
      },
    },
  };
}

type RunCounter = { inner: number; statements: number; cacheReads: number; inspections: number };

const runProfile = () => ({ envPrefix:'TEST_CACHE', bindingNames:['DB'], bindingPrefixes:[], coordinatorNamePrefix:'test:', coordinatorClass:'CacheCoordinator', readModels:['User'], unfencedWriteTables:[] });

function underlyingStoreFor(request: RunRequest, env: Env): CacheStore {
  if (request.coordinator === "broken") return brokenStore;
  return createDurableObjectStore(env.COORDINATOR, {
    name: request.coordinatorName ?? "test",
    ...(request.locationHint ? { locationHint: request.locationHint } : {}),
  });
}

function runStoreFor(request: RunRequest, env: Env, counter: RunCounter): CacheStore {
  const underlyingStore = underlyingStoreFor(request, env);
  return {
    ...underlyingStore,
    coordinationIdentity: underlyingStore.coordinationIdentity ?? underlyingStore,
    read: async (input) => { counter.cacheReads++; const result = await underlyingStore.read(input); if (request.barrierOnHit && result.kind === 'hit') await waitAtBarrier(env.DB, request.barrierOnHit); return result; },
    inspectFences: async (input) => { counter.inspections++; if (!underlyingStore.inspectFences) throw new Error('inspection unavailable'); return underlyingStore.inspectFences(input); },
  };
}

function withRawBarrier(store: CacheStore, request: RunRequest, db: D1Database): CacheStore {
  const barrier = request.rawBarrier;
  if (!barrier) return store;
  return { ...store, beginWrite: async (input) => { await store.beginWrite(input); await waitAtBarrier(db, barrier); } };
}

function primaryDatabase(request: RunRequest, store: CacheStore, counted: D1Database) {
  const source = request.outageProbe ? outageDatabase(request.outageProbe, request, counted) : counted;
  return request.dependencyScope ? createD1CacheRuntime(source, { store, databaseId:'primary', generation:'1', profile:runProfile() }) : source;
}

function controlRuntimeFor(request: RunRequest, env: Env) {
  const healthyControlStore = createDurableObjectStore(env.COORDINATOR, { name: (request.coordinatorName ?? 'test') + ':control' });
  const controlStore: CacheStore = request.brokenDependency ? { ...healthyControlStore, inspectFences:async () => { throw new Error('dependency unavailable'); } } : healthyControlStore;
  return createD1CacheRuntime(env.OTHER, { store: withRawBarrier(controlStore, request, env.DB), databaseId:'control', generation:'1', profile:runProfile() });
}

type PrimaryDatabase = ReturnType<typeof primaryDatabase>;
type ControlRuntime = ReturnType<typeof controlRuntimeFor>;
type RunParts = { request: RunRequest; env: Env; ctx: ExecutionContext; store: CacheStore; errors: string[]; counter: RunCounter; base: PrismaClient; primary: PrimaryDatabase; control: ControlRuntime };

const pollAndGeneration = (request: RunRequest) => ({
  ...(request.fillPollDelaysMs ? { fillPollDelaysMs: request.fillPollDelaysMs } : {}),
  ...(request.generation ? { generation: request.generation } : {}),
  ...(request.coordinationGeneration ? { coordinationGeneration: request.coordinationGeneration } : {}),
});
const leaseLimits = (request: RunRequest) => ({
  ...(request.leaseMs ? { leaseMs: request.leaseMs } : {}),
  ...(request.lockMs ? { lockMs: request.lockMs } : {}),
  ...(request.maxValueBytes ? { maxValueBytes: request.maxValueBytes } : {}),
});
const shapeOption = (request: RunRequest) => (request.shape ? { shape: { default: request.shape } } : {});
const waitUntilOption = (request: RunRequest, ctx: ExecutionContext) => (!request.disableWaitUntil ? { waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise) } : {});

function cacheExtensionFor({ request, env, ctx, store, errors }: RunParts) {
  return createCacheExtension({
    config: cacheConfig,
    decimal: Prisma.Decimal,
    enabled: request.enabled ?? true,
    ...pollAndGeneration(request),
    ...leaseLimits(request),
    onError: (error, context) => errors.push(`${context}: ${error instanceof Error ? error.message : String(error)}`),
    scope: request.scope ?? "",
    ...shapeOption(request),
    store,
    unsafeTestHooks: hooksFor(request, env.DB),
    ...waitUntilOption(request, ctx),
  });
}

function innerClientFor({ request, base, counter }: RunParts) {
  const tenant = request.tenantName ? base.$extends(tenantFilter(request.tenantName)) : base;
  return request.innerProbe === "inside" ? tenant.$extends(innerProbe(counter)) : tenant;
}

function cachedClientFor(parts: RunParts, inside: ReturnType<typeof innerClientFor>) {
  const { request, primary, control } = parts;
  if (!request.dependencyScope) return inside.$extends(cacheExtensionFor(parts));
  return withD1PrismaCache(inside, primary, cacheConfig, { scope:{ actor:request.dependencyScope }, dependencies:request.primaryOnly ? [primary] : [control] }, Prisma.Decimal);
}

function clientFor(parts: RunParts) {
  const cached = cachedClientFor(parts, innerClientFor(parts));
  return parts.request.innerProbe === "outside" ? cached.$extends(innerProbe(parts.counter)) : cached;
}

function runEnvFor(request: RunRequest, env: Env, control: ControlRuntime, rawStore: CacheStore): Env {
  return { ...env, OTHER: control, ...(request.fencedRaw ? { DB: fenceD1Writes(env.DB, { store: rawStore, generation: request.coordinationGeneration ?? '1', policy: { unfencedWriteTables: [] } }) } : {}) };
}

async function executeStep(client: object, base: PrismaClient, env: Env, step: Step): Promise<{ error: string } | { value: unknown }> {
  try {
    return { value: describe(await runStep(client, base, env, step)) };
  } catch (error) {
    return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

const outageKey = (request: RunRequest) => request.outageInspect ?? request.outageProbe ?? '';

function outageSnapshot(request: RunRequest) {
  if (!(request.outageInspect || request.outageProbe)) return undefined;
  return outageStates.get(outageKey(request));
}

async function run(request: RunRequest, env: Env, ctx: ExecutionContext): Promise<Response> {
  const counter: RunCounter = { inner: 0, statements: 0, cacheReads: 0, inspections: 0 };
  const errors: string[] = [];
  const store = runStoreFor(request, env, counter);
  const primary = primaryDatabase(request, store, countingDb(env.DB, counter));
  const control = controlRuntimeFor(request, env);
  const base = new PrismaClient({ adapter: new PrismaD1(primary) });
  const client = clientFor({ request, env, ctx, store, errors, counter, base, primary, control });
  const runEnv = runEnvFor(request, env, control, withRawBarrier(store, request, env.DB));
  const results: Array<{ error: string } | { value: unknown }> = [];
  const started = Date.now();
  for (const step of request.steps) results.push(await executeStep(client, base, runEnv, step));
  const elapsedMs = Date.now() - started;
  return Response.json({ elapsedMs, errors, inner: counter.inner, results, statements: counter.statements, cacheReads: counter.cacheReads, inspections: counter.inspections, outage: outageSnapshot(request) }, { headers: { "cache-control": "no-store" } });
}

const sessionOptions = { bindingNames:['DB'], bindingPrefixes:['SITE_'], databaseIdsEnv:'SESSION_IDS' };
let sessionClientCount = 0;
let sessionCacheHits = 0;
let sessionSourceReads = 0;
let sessionCacheWrites = 0;
function admittedSessionClient(database: D1Database, env: Env, beforeRead?: () => Promise<void>, onAdmission?: (operation: string) => void, beforeSource?: () => Promise<void>) {
  const underlying = createDurableObjectStore(env.COORDINATOR, { name:'session-prisma-cache' });
  const store: CacheStore = { ...underlying, async beginWrite(input) {
    await underlying.beginWrite(input);
    if (admission.holdsWrites) {
      admission.entered++;
      await sleep(300);
    }
  }, async write(input) { sessionCacheWrites++; return underlying.write(input); }, async read(input) {
    if (beforeRead) await beforeRead();
    const result = await underlying.read(input);
    if (result.kind === 'hit') sessionCacheHits++;
    return result;
  } };
  const profile = { envPrefix:'SESSION', bindingNames:['DB'], bindingPrefixes:[], coordinatorNamePrefix:'session:', coordinatorClass:'CacheCoordinator', readModels:['User'], unfencedWriteTables:[] };
  const fenced = createD1CacheRuntime(database, { store, databaseId:'00000000-0000-0000-0000-000000000001', generation:'1', profile });
  const prismaDatabase = prismaD1SessionDatabase(fenced);
  const instrumentStatement = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(target, property) {
    if (property === 'bind') return (...values: unknown[]) => instrumentStatement(target.bind(...values));
    if (property === 'raw') return async (...args: unknown[]) => { sessionSourceReads++; await beforeSource?.(); return Reflect.apply(target.raw, target, args); };
    const member: unknown = Reflect.get(target, property, target);
    return typeof member === 'function' ? member.bind(target) : member;
  } });
  const countedDatabase = new Proxy(prismaDatabase, { get(target, property) {
    if (property === 'prepare') return (sql: string) => instrumentStatement(target.prepare(sql));
    const member: unknown = Reflect.get(target, property, target);
    return typeof member === 'function' ? member.bind(target) : member;
  } });
  const base = new PrismaClient({ adapter:new PrismaD1(countedDatabase) });
  const admitted = base.$extends({ query:{ $allOperations({ args, query, operation }) { onAdmission?.(operation); return runD1SessionOperation(fenced, async () => query(args)); } } });
  return { admitted, fenced, store };
}
function createSessionClient(database: D1Database, env: Env, beforeRead?: () => Promise<void>, onAdmission?: (operation: string) => void, hook = false, beforeSource?: () => Promise<void>) {
  const { admitted, fenced, store } = admittedSessionClient(database, env, beforeRead, onAdmission, beforeSource);
  return hook ? admitted.$extends(createCacheExtension({ config:cacheConfig, store, generation:'1', scope:'session-hook', decimal:Prisma.Decimal, sessionCache:d1SessionCacheHooks(fenced) })) : withD1PrismaCache(admitted, fenced, cacheConfig, { scope:'session-test' }, Prisma.Decimal);
}
const sessionClients = new WeakMap<D1Database, ReturnType<typeof createSessionClient>>();
const hookSessionClients = new WeakMap<D1Database, ReturnType<typeof createSessionClient>>();
type SessionClient = ReturnType<typeof createSessionClient>;
type SessionEnv = Env & { SITE_alias: D1Database; SESSION_IDS: string };

function sessionClientFor(env: SessionEnv, hook: boolean): SessionClient {
  const clients = hook ? hookSessionClients : sessionClients;
  const existing = clients.get(env.DB);
  if (existing) return existing;
  const client = createSessionClient(env.DB, env, undefined, undefined, hook);
  clients.set(env.DB, client);
  sessionClientCount++;
  return client;
}
const sessionName = (url: URL) => url.searchParams.get('name') ?? '';
async function sessionPage(client: SessionClient, name: string): Promise<Response> {
  const [rows, count] = await Promise.all([client.user.findMany({ where:{ name } }), client.user.count({ where:{ name } })]);
  return Response.json({ rows, count, sourceReads:sessionSourceReads, cacheHits:sessionCacheHits, cacheWrites:sessionCacheWrites });
}
async function sessionUnique(client: SessionClient, name: string, sequential: boolean): Promise<Response> {
  const getUnique = () => client.user.findUnique({ where:{ email:`${name}@example.test` } });
  const getFirst = () => client.user.findFirst({ where:{ name } });
  const [unique, first] = sequential
    ? [await getUnique(), await getFirst()]
    : await Promise.all([getUnique(), getFirst()]);
  return Response.json({ unique, first, clientCount:sessionClientCount, cacheHits:sessionCacheHits });
}
async function sessionRows(client: SessionClient, env: SessionEnv, name: string, withBatch: boolean): Promise<Response> {
  const rows = await client.user.findMany({ where:{ name } });
  const batch = withBatch ? await client.$transaction([client.user.findMany({ where:{ name } }), client.user.count({ where:{ name } })]) : null;
  const alias = await env.SITE_alias.prepare('SELECT COUNT(*) AS total FROM User WHERE name = ?').bind(name).first();
  return Response.json({ rows, batch, alias, clientCount:sessionClientCount, cacheHits:sessionCacheHits });
}
const sessionOperation = async (request: Request, env: SessionEnv) => {
  const url = new URL(request.url);
  const client = sessionClientFor(env, url.searchParams.has('hook'));
  const name = sessionName(url);
  if (request.method === 'POST') await client.user.create({ data:{ email:`${name}@example.test`, name } });
  if (url.searchParams.has('page')) return sessionPage(client, name);
  if (url.searchParams.has('unique')) return sessionUnique(client, name, url.searchParams.has('sequential'));
  return sessionRows(client, env, name, url.searchParams.has('batch'));
};
const sessionHandler = wrapD1ReadSessionHandler(sessionOperation, sessionOptions);
const primaryOnlySessionHandler = wrapD1ReadSessionHandler(sessionOperation, { ...sessionOptions, primaryOnlyBindings:['DB'] });

async function sessionPendingWriteRace(env: Env, ctx: ExecutionContext): Promise<Response> {
  let entered!: () => void;
  let release!: () => void;
  let writerStarted!: () => void;
  let fenceReady!: () => void;
  let startWriter!: () => void;
  const readEntered = new Promise<void>((resolve) => { entered = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const writerEntered = new Promise<void>((resolve) => { writerStarted = resolve; });
  const fenced = new Promise<void>((resolve) => { fenceReady = resolve; });
  const writerGo = new Promise<void>((resolve) => { startWriter = resolve; });
  const ids = JSON.stringify({ DB:'00000000-0000-0000-0000-000000000001' });
  const coordinator = createDurableObjectStore(env.COORDINATOR, { name:'session-prisma-cache' });
  let client: ReturnType<typeof createSessionClient> | undefined;
  let held = false;
  const handler = wrapD1ReadSessionHandler(async (request: Request, scoped: Env & { SESSION_IDS:string }) => {
    client ??= createSessionClient(scoped.DB, scoped, async () => {
      if (held) return;
      held = true;
      entered();
      await proceed;
    }, (operation) => { if (operation === 'create') writerStarted(); });
    if (request.method === 'POST') {
      await client.user.create({ data:{ email:'race-writer@example.test', name:'race-writer' } });
      return Response.json({ written:true });
    }
    const rows = await client.user.findMany({ where:{ name:'race-reader' } });
    return Response.json({ rows });
  }, sessionOptions);
  const scoped = { ...env, SESSION_IDS:ids };
  const write = (async () => {
    await coordinator.beginWrite({ fences:['g'], generation:'1', leaseMs:60_000, token:'session-race' });
    try {
      fenceReady();
      await writerGo;
      return await handler(new Request('https://fixture.test/write', { method:'POST' }), scoped, ctx);
    } finally { await coordinator.endWrite({ fences:['g'], token:'session-race' }); }
  })();
  try {
    await fenced;
    const read = handler(new Request('https://fixture.test/read'), scoped, ctx);
    await readEntered;
    startWriter();
    await writerEntered;
    release();
    const [readResponse, writeResponse] = await Promise.all([read, write]);
    return Response.json({ read:await readResponse.json(), write:await writeResponse.json(), readBookmark:readResponse.headers.get('X-Dee-Wan-D1-Bookmarks'), writeBookmark:writeResponse.headers.get('X-Dee-Wan-D1-Bookmarks') });
  } finally {
    release();
    startWriter();
  }
}

async function sessionWarmWriteRace(env: Env, ctx: ExecutionContext): Promise<Response> {
  let entered!: () => void;
  let release!: () => void;
  let writerStarted!: () => void;
  const warmEntered = new Promise<void>((resolve) => { entered = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const writerEntered = new Promise<void>((resolve) => { writerStarted = resolve; });
  const ids = JSON.stringify({ DB:'00000000-0000-0000-0000-000000000001' });
  let client: ReturnType<typeof createSessionClient> | undefined;
  let held = false;
  const origin = wrapD1ReadSessionHandler(async (request: Request, scoped: Env & { SESSION_IDS:string }) => {
    const path = new URL(request.url).pathname;
    if (path === '/trigger') { limitReadResponseLeaseUntil(Date.now() + 5000); return Response.json({ ok:true }); }
    client ??= createSessionClient(scoped.DB, scoped, async () => {
      if (held) return;
      held = true;
      entered();
      await proceed;
    }, (operation) => { if (operation === 'create') writerStarted(); });
    if (request.method === 'POST') {
      await client.user.create({ data:{ email:'warm-writer@example.test', name:'warm-writer' } });
      return Response.json({ written:true });
    }
    const rows = await client.user.findMany({ where:{ name:'race-reader' } });
    limitReadResponseLeaseUntil(Date.now() + 5000);
    return Response.json({ rows });
  }, sessionOptions);
  const wrapped = wrapReadResponseLease(origin, {
    namespace:'session-warm-race', deployment:'test', database:'db', seconds:5,
    paths:['/trigger', '/warm-a', '/warm-b'], credentialHeaders:['cookie'], varyHeaders:['x-site-id'], freshnessCookie:'fresh',
    warmup:{ scopeHeader:'x-site-id', seeds:['/warm-a', '/warm-b'], maxTargets:3, concurrency:2, maxMilliseconds:10_000 },
  });
  const gateway = wrapD1ReadSessionHandler(wrapped, sessionOptions);
  const tasks: Promise<unknown>[] = [];
  const execution = { waitUntil(task: Promise<unknown>) { tasks.push(task); }, passThroughOnException:() => ctx.passThroughOnException(), props:ctx.props };
  const scoped = { ...env, SESSION_IDS:ids };
  const headers = { cookie:'session=actor', 'x-site-id':'site-a' };
  try {
    const trigger = await gateway(new Request('https://fixture.test/trigger', { headers }), scoped, execution);
    await trigger.json();
    const drained = (async () => { while (tasks.length) await Promise.all(tasks.splice(0)); })();
    const warmStarted = await Promise.race([warmEntered.then(() => true), drained.then(() => false)]);
    if (!warmStarted) throw new Error('warmup completed before the Prisma read started');
    const write = gateway(new Request('https://fixture.test/write', { method:'POST', headers }), scoped, execution);
    const writerReachedAdmission = await Promise.race([writerEntered.then(() => true), write.then(() => false)]);
    if (!writerReachedAdmission) throw new Error('writer completed before Prisma admission');
    release();
    const result = await write;
    await drained;
    return Response.json({ status:result.status, body:await result.json(), bookmark:result.headers.get('X-Dee-Wan-D1-Bookmarks') });
  } finally { release(); }
}

type AbortedWarmFixture = {
  entered: boolean;
  settled: Set<number>;
  release: () => void;
  fetch: (request: Request, context: ExecutionContext) => Promise<Response>;
};
let abortedWarmFixture: AbortedWarmFixture | undefined;

const isWarmAbortControl = (path: string) => path === '/warm-abort/trigger' || path === '/warm-abort/cancel';

function createAbortedWarmFixture(env: Env): AbortedWarmFixture {
  let release!: () => void;
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const state: AbortedWarmFixture = { entered:false, settled:new Set(), release, fetch:async () => new Response(null, { status:500 }) };
  const scoped = { ...env, SESSION_IDS:JSON.stringify({ DB:'00000000-0000-0000-0000-000000000001' }) };
  let client: ReturnType<typeof createSessionClient> | undefined;
  let held = false;
  const origin = wrapD1ReadSessionHandler(async (request: Request, value: Env & { SESSION_IDS:string }) => {
    const path = new URL(request.url).pathname;
    if (isWarmAbortControl(path)) {
      limitReadResponseLeaseUntil(Date.now() + 5000);
      return Response.json({ ok:true });
    }
    client ??= createSessionClient(value.DB, value, async () => {
      if (held) return;
      held = true;
      state.entered = true;
      await proceed;
    });
    if (request.method === 'POST') {
      await client.user.create({ data:{ email:'abort-writer@example.test', name:'abort-writer' } });
      return Response.json({ written:true });
    }
    const rows = await client.user.findMany({ where:{ name:'race-reader' } });
    limitReadResponseLeaseUntil(Date.now() + 5000);
    return Response.json({ rows });
  }, sessionOptions);
  const lease = wrapReadResponseLease(origin, {
    namespace:'session-warm-abort', deployment:'test', database:'db', seconds:5,
    paths:['/warm-abort/*'], credentialHeaders:['cookie'], varyHeaders:['x-site-id'], freshnessCookie:'fresh',
    warmup:{ scopeHeader:'x-site-id', seeds:['/warm-abort/read'], maxTargets:2, concurrency:1, maxMilliseconds:10_000 },
  });
  const gateway = wrapD1ReadSessionHandler(lease, sessionOptions);
  let index = 0;
  state.fetch = (request, context) => {
    const execution = {
      waitUntil(task: Promise<unknown>) {
        const position = index++;
        context.waitUntil(task.finally(() => { state.settled.add(position); }));
      },
      passThroughOnException:() => context.passThroughOnException(), props:context.props,
    };
    return gateway(request, scoped, execution);
  };
  return state;
}

type RouteHandler = (request: Request, env: Env, ctx: ExecutionContext, url: URL) => Response | Promise<Response | undefined> | Promise<Response> | undefined;

const warmAbortStatus: RouteHandler = () => Response.json({ entered: warmAbortEntered(), batchDone: warmAbortBatchDone() });
const warmAbortEntered = () => abortedWarmFixture?.entered ?? false;
const warmAbortBatchDone = () => abortedWarmFixture?.settled.has(1) ?? false;
const warmAbortRelease: RouteHandler = () => { abortedWarmFixture?.release(); return Response.json({ ok:true }); };
const warmAbortTrigger: RouteHandler = (request, env, ctx) => {
  abortedWarmFixture = createAbortedWarmFixture(env);
  return abortedWarmFixture.fetch(request, ctx);
};
const warmAbortFetch: RouteHandler = (request, _env, ctx) => {
  if (!abortedWarmFixture) return new Response(null, { status:400 });
  return abortedWarmFixture.fetch(request, ctx);
};
const sessionRoute: RouteHandler = (request, env, ctx) => {
  const strict = request.headers.get('x-cache-test-primary-only') === '1';
  if (strict && D1_PRIMARY_ONLY_BINDINGS_SUPPORTED !== true) throw new Error('Built package lacks strict-primary session capability');
  const handler = strict ? primaryOnlySessionHandler : sessionHandler;
  return handler(request, { ...env, SITE_alias:env.DB, SESSION_IDS:JSON.stringify({ DB:'00000000-0000-0000-0000-000000000001', SITE_alias:'00000000-0000-0000-0000-000000000001' }) }, ctx);
};
const isolateRoute: RouteHandler = () => {
  isolateId ??= crypto.randomUUID();
  return Response.json({ isolateId });
};
async function barrierState(db: D1Database, name: string): Promise<string | null> {
  const row = await db.prepare("SELECT state FROM Barrier WHERE name = ?").bind(name).first<{ state: string }>();
  return row?.state ?? null;
}
const barrierRoute: RouteHandler = async (request, env, _ctx, url) => {
  const name = url.searchParams.get("name") ?? "";
  if (request.method === "POST") {
    await env.DB.prepare("INSERT OR REPLACE INTO Barrier (name, state) VALUES (?, 'released')").bind(name).run();
  }
  return Response.json({ state: await barrierState(env.DB, name) });
};
const runRoute: RouteHandler = async (request, env, ctx) => (request.method === "POST" ? run(await request.json<RunRequest>(), env, ctx) : undefined);

const admission = { entered:0, ran:[] as string[], released:false, holdsWrites:false };
const latentClients = new WeakMap<D1Database, ReturnType<typeof createSessionClient>>();
function latentClientFor(env: Env): ReturnType<typeof createSessionClient> {
  const existing = latentClients.get(env.DB);
  if (existing) return existing;
  const client = createSessionClient(env.DB, env, undefined, undefined, false, async () => {
    admission.entered++;
    while (!admission.released) await new Promise((resolve) => setTimeout(resolve, 10));
  });
  latentClients.set(env.DB, client);
  return client;
}
const admissionHandler = wrapD1ReadSessionHandler(async (request: Request, env: Env & { SESSION_IDS: string }, ctx: ExecutionContext) => {
  const url = new URL(request.url);
  const label = url.searchParams.get('label') ?? '';
  if (url.pathname === '/admission/reset') {
    admission.entered = 0;
    admission.ran = [];
    admission.released = false;
    admission.holdsWrites = false;
    return Response.json({ ok:true });
  }
  if (url.pathname === '/admission/release') { admission.released = true; return Response.json({ ok:true }); }
  if (url.pathname === '/admission/status') return Response.json({ entered:admission.entered, ran:admission.ran });
  if (url.pathname === '/admission/cancel') {
    const caller = new AbortController();
    const headers = { 'x-smoke-token':env.SMOKE_TOKEN ?? '' };
    const holder = env.SELF.fetch(`http://rig/admission/${url.searchParams.get('holder')}?label=${label}`, { signal:caller.signal, headers }).then(() => 'answered', () => 'cancelled');
    while (!admission.entered) await new Promise((resolve) => setTimeout(resolve, 5));
    caller.abort();
    return Response.json({ holder:await holder });
  }
  if (url.pathname === '/admission/give-up') {
    const signal = AbortSignal.timeout(Number(url.searchParams.get('after')));
    const headers = { 'x-smoke-token':env.SMOKE_TOKEN ?? '' };
    return Response.json({ waiter:await env.SELF.fetch(`http://rig/admission/wait?label=${label}`, { signal, headers }).then(() => 'answered', () => 'gave up') });
  }
  if (url.pathname === '/admission/fence') {
    const state = await createDurableObjectStore(env.COORDINATOR, { name:'session-prisma-cache' }).inspectFences?.({ fences:['g'], generation:'1' });
    return Response.json(state?.pending);
  }
  if (url.pathname === '/admission/prisma-write') {
    admission.holdsWrites = true;
    await admittedSessionClient(env.DB, env).admitted.user.create({ data:{ email:`${label}@example.test`, name:label } });
    return Response.json({ label });
  }
  if (url.pathname === '/admission/prisma') {
    const rows = await latentClientFor(env).user.findMany({ where:{ name:label } });
    admission.ran.push(label);
    return Response.json({ rows });
  }
  const holds = url.pathname === '/admission/hold' || url.pathname === '/admission/hold-after-response' || url.pathname === '/admission/hold-detached';
  const admitted = runD1SessionOperation(env.DB, async () => {
    if (url.pathname === '/admission/hold-one-wait') {
      admission.entered++;
      await new Promise((resolve) => setTimeout(resolve, 6_000));
    }
    if (holds) {
      admission.entered++;
      while (!admission.released) {
        await env.DB.prepare('SELECT 1').first();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    admission.ran.push(label);
  });
  if (url.pathname === '/admission/hold-after-response') {
    ctx.waitUntil(admitted);
    return Response.json({ label });
  }
  if (url.pathname === '/admission/detach' || url.pathname === '/admission/hold-detached') {
    admitted.catch(() => undefined);
    if (url.pathname === '/admission/hold-detached') while (!admission.entered) await new Promise((resolve) => setTimeout(resolve, 5));
    return Response.json({ label });
  }
  await admitted;
  return Response.json({ label });
}, sessionOptions);
const admissionRoute: RouteHandler = (request, env, ctx) =>
  admissionHandler(request, { ...env, SESSION_IDS:JSON.stringify({ DB:'00000000-0000-0000-0000-000000000001' }) }, ctx);

const exactRoutes = new Map<string, RouteHandler>([
  ['/warm-abort/status', warmAbortStatus],
  ['/warm-abort/release', warmAbortRelease],
  ['/warm-abort/trigger', warmAbortTrigger],
  ['/session-pending-write-race', (_request, env, ctx) => sessionPendingWriteRace(env, ctx)],
  ['/session-warm-write-race', (_request, env, ctx) => sessionWarmWriteRace(env, ctx)],
  ['/session', sessionRoute],
  ['/isolate', isolateRoute],
  ['/barrier', barrierRoute],
  ['/run', runRoute],
]);

const routeFor = (pathname: string): RouteHandler | undefined => exactRoutes.get(pathname) ?? (pathname.startsWith('/admission/') ? admissionRoute : undefined) ?? (pathname.startsWith('/warm-abort/') ? warmAbortFetch : undefined);

const smokeForbidden = (request: Request, env: Env) => env.SMOKE_TOKEN !== undefined && request.headers.get("x-smoke-token") !== env.SMOKE_TOKEN;

export async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (smokeForbidden(request, env)) return new Response("forbidden", { status: 403 });
  const url = new URL(request.url);
  const response = await routeFor(url.pathname)?.(request, env, ctx, url);
  return response ?? new Response("not found", { status: 404 });
}
