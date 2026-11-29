import { AsyncLocalStorage } from 'node:async_hooks';
import type { D1Database, D1DatabaseSession, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';
import { isD1BindingName, type D1CacheProfile } from './profile';
import type { CacheSessionHooks } from '../core/types';
import { isReadonly } from './adapter';
import { hasCacheBypass } from './request-freshness';
import { D1_BOOKMARK_HEADER, mergeD1Bookmarks, parseD1Bookmarks, decodeD1Bookmarks, serializeD1Bookmarks, type D1Bookmarks } from './bookmarks';

type SessionContext = { input: D1Bookmarks; sessions: Map<string, D1DatabaseSession>; bookmarks: D1Bookmarks; primary: boolean; primaryIds: Set<string>; allowedIds: Set<string>; operations: Map<string, Promise<void>>; closed: boolean };
type DatabaseInfo = { id: string; db: D1Database; primary: boolean; primaryOnly: boolean };
const storage = new AsyncLocalStorage<SessionContext | undefined>();
const tracking = new AsyncLocalStorage<D1Bookmarks>();
const primarySource = new AsyncLocalStorage<Set<string>>();
type AdmissionLease = { at: number; dropped: boolean; onAbandon: (() => void) | undefined };
type AdmissionGroup = { token: object | undefined; context: SessionContext | undefined; pending: number; waiting: Array<() => void>; tracker: D1Bookmarks; trackers: Map<D1Bookmarks, number>; primary?: Set<string>; ambiguous: boolean; unresumed: Set<AdmissionLease> };
type AdmissionGate = { active?: AdmissionGroup; waiting: AdmissionGroup[] };
const admissionScope = new AsyncLocalStorage<{ group: AdmissionGroup; tracker?: D1Bookmarks }>();
const prismaScope = new AsyncLocalStorage<object>();
const trackerGroups = new WeakMap<D1Bookmarks, AdmissionGroup>();
const ambiguousTrackers = new WeakSet<D1Bookmarks>();
const infos = new WeakMap<object, DatabaseInfo>();
const sessionFacades = new WeakMap<object, { info: DatabaseInfo; alias: boolean }>();
const facades = new WeakMap<object, Map<string, D1Database>>();
const queues = new Map<string, AdmissionGate>();
const admitted = new Map<string, AdmissionGroup>();
const prismaFacades = new WeakMap<object, D1Database>();

export const D1_PRIMARY_ONLY_BINDINGS_SUPPORTED = true;

export interface D1ReadSessionOptions extends Pick<D1CacheProfile, 'bindingNames' | 'bindingPrefixes'> {
  databaseIdsEnv: string;
  primaryBindings?: readonly string[];
  primaryOnlyBindings?: readonly string[];
  freshnessHeader?: string;
  ignoreRequestCacheControl?: boolean;
}

export function registerD1SessionAlias(alias: object, original: object): void {
  const info = infos.get(original);
  if (info) infos.set(alias, info);
  const session = sessionFacades.get(original);
  if (session) sessionFacades.set(alias, { info:session.info, alias:true });
}

export function runPrimaryD1SessionSource<T>(operation: () => Promise<T>): Promise<T> {
  return storage.getStore() ? primarySource.run(new Set(), operation) : operation();
}

export function runD1PrismaScope<T>(operation: () => Promise<T>): Promise<T> {
  return prismaScope.run({}, operation);
}

function addTracker(group: AdmissionGroup, tracker: D1Bookmarks | undefined): void {
  if (tracker) {
    group.trackers.set(tracker, (group.trackers.get(tracker) ?? 0) + 1);
    if (group.ambiguous) ambiguousTrackers.add(tracker);
  }
}
function removeTracker(group: AdmissionGroup, tracker: D1Bookmarks | undefined): void {
  if (!tracker) return;
  const count = group.trackers.get(tracker) ?? 0;
  if (count <= 1) group.trackers.delete(tracker);
  else group.trackers.set(tracker, count - 1);
}

// workerd never resumes a cancelled request. A slot handed to one would stay taken and stall every
// later request in the isolate, so a live waiter drops a handoff that is not resumed in time.
const ADMISSION_HANDOFF_MS = 2_000;
const ADMISSION_WATCH_MS = 500;

function startAdmissionGroup(scope: AdmissionGate, id: string, next: AdmissionGroup): void {
  scope.active = next;
  admitted.set(id, next);
  trackerGroups.set(next.tracker, next);
  for (const start of next.waiting.splice(0)) start();
}

function releaseAdmission(scope: AdmissionGate, id: string, group: AdmissionGroup): void {
  group.pending--;
  if (group.pending || scope.active !== group) return;
  const next = scope.waiting.shift();
  if (next) startAdmissionGroup(scope, id, next);
  else { scope.active = undefined; admitted.delete(id); queues.delete(id); }
}

function dropUnresumedAdmissions(scope: AdmissionGate, id: string, now: number): void {
  const active = scope.active;
  if (!active) return;
  for (const lease of [...active.unresumed]) {
    if (now - lease.at < ADMISSION_HANDOFF_MS) continue;
    lease.dropped = true;
    active.unresumed.delete(lease);
    releaseAdmission(scope, id, active);
    lease.onAbandon?.();
  }
}
function isReentrantAdmission(active: AdmissionGroup | undefined, token: object | undefined): boolean {
  return !!active && active.pending > 0 && active.token === token && admissionScope.getStore()?.group === active;
}
function admissionGroup(
  active: AdmissionGroup | undefined,
  tail: AdmissionGroup | undefined,
  token: object | undefined,
  context: SessionContext | undefined,
): AdmissionGroup {
  const reentrant = isReentrantAdmission(active, token);
  return active && (reentrant || (token && active.token === token))
    ? active
    : token && tail?.token === token
      ? tail
      : {
          token,
          context,
          pending: 0,
          waiting: [],
          tracker: {},
          trackers: new Map(),
          ambiguous: false,
          unresumed: new Set(),
        };
}
function selectAdmission(
  info: DatabaseInfo,
  context: SessionContext | undefined,
): {
  scope: AdmissionGate;
  active: AdmissionGroup | undefined;
  tail: AdmissionGroup | undefined;
  group: AdmissionGroup;
} {
  const token = context ?? prismaScope.getStore();
  let gate = queues.get(info.id);
  if (!gate) {
    gate = { waiting: [] };
    queues.set(info.id, gate);
  }
  const scope = gate;
  const active = scope.active;
  const tail = scope.waiting.at(-1);
  const group = admissionGroup(active, tail, token, context);
  return { scope, active, tail, group };
}
type AdmissionWait = { cancelled: boolean; timer?: ReturnType<typeof setTimeout>; watch?: ReturnType<typeof setTimeout>; lease?: AdmissionLease };
function startAdmissionLease(
  group: AdmissionGroup,
  wait: AdmissionWait,
  onAbandon: (() => void) | undefined,
  resolve: () => void,
): void {
  if (wait.cancelled) return;
  if (group.pending > 0) {
    group.ambiguous = true;
    for (const tracker of group.trackers.keys()) ambiguousTrackers.add(tracker);
  }
  group.pending++;
  wait.lease = { at: Date.now(), dropped: false, onAbandon };
  group.unresumed.add(wait.lease);
  resolve();
}
function armAdmissionWait(
  info: DatabaseInfo,
  selection: ReturnType<typeof selectAdmission>,
  wait: AdmissionWait,
  start: () => void,
  reject: (reason: Error) => void,
): void {
  const { scope, group } = selection;
  const check = () => {
    if (wait.lease || wait.cancelled) return;
    dropUnresumedAdmissions(scope, info.id, Date.now());
    if (!wait.lease) wait.watch = setTimeout(check, ADMISSION_WATCH_MS);
  };
  wait.watch = setTimeout(check, ADMISSION_WATCH_MS);
  if (!group.pending)
    wait.timer = setTimeout(() => {
      wait.cancelled = true;
      const index = group.waiting.indexOf(start);
      if (index >= 0) group.waiting.splice(index, 1);
      if (!group.pending && !group.waiting.length) {
        const position = scope.waiting.indexOf(group);
        if (position >= 0) scope.waiting.splice(position, 1);
      }
      reject(new Error('D1 Prisma admission timed out'));
    }, 30_000);
}
function queueAdmission(
  info: DatabaseInfo,
  selection: ReturnType<typeof selectAdmission>,
  onAbandon: (() => void) | undefined,
  wait: AdmissionWait,
): Promise<void> {
  const { scope, active, tail, group } = selection;
  return new Promise<void>((resolve, reject) => {
    const start = () => startAdmissionLease(group, wait, onAbandon, resolve);
    if (group === active) start();
    else {
      group.waiting.push(start);
      if (group !== tail) {
        if (!active) startAdmissionGroup(scope, info.id, group);
        else scope.waiting.push(group);
      }
    }
    if (wait.lease) return;
    armAdmissionWait(info, selection, wait, start, reject);
  });
}

function acceptAdmissionLease(group: AdmissionGroup, wait: AdmissionWait): void {
  const admittedLease = wait.lease;
  if (!admittedLease || admittedLease.dropped) throw new Error('D1 Prisma admission abandoned');
  group.unresumed.delete(admittedLease);
}
export async function runD1SessionOperation<T>(
  database: object,
  operation: () => Promise<T>,
  onAbandon?: () => void,
): Promise<T> {
  const info = infos.get(database);
  const current = storage.getStore();
  const context = current && !current.closed ? current : undefined;
  if (!info) return operation();
  const selection = selectAdmission(info, context);
  const { scope, group } = selection;
  const wait: AdmissionWait = { cancelled: false };
  try {
    await queueAdmission(info, selection, onAbandon, wait);
  } finally {
    if (wait.timer !== undefined) clearTimeout(wait.timer);
    if (wait.watch !== undefined) clearTimeout(wait.watch);
  }
  acceptAdmissionLease(group, wait);
  const tracker = tracking.getStore();
  const primary = primarySource.getStore();
  if (primary && !group.primary) group.primary = primary;
  addTracker(group, tracker);
  try {
    return await admissionScope.run({ group, tracker }, operation);
  } finally {
    removeTracker(group, tracker);
    releaseAdmission(scope, info.id, group);
  }
}

export function prismaD1SessionDatabase(database: D1Database): D1Database {
  const existing = prismaFacades.get(database);
  if (existing) return existing;
  const info = infos.get(database);
  if (!info) return database;
  const invoke = <T>(operation: () => T): T => {
    const admission = admitted.get(info.id);
    return storage.run(admission?.context, () => admission ? tracking.run(admission.tracker, () => admission.primary ? primarySource.run(admission.primary, operation) : operation()) : operation());
  };
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement => {
    function raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
    function raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
    function raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
      return invoke(() => options?.columnNames ? statement.raw<T>({ columnNames:true }) : statement.raw<T>());
    }
    const wrapped: D1PreparedStatement = {
      bind: (...values) => invoke(() => wrapStatement(statement.bind(...values))),
      first: <T = Record<string, unknown>>(column?: string) => invoke(() => column === undefined ? statement.first<T>() : statement.first<T>(column)),
      all: <T = Record<string, unknown>>() => invoke(() => statement.all<T>()),
      run: <T = Record<string, unknown>>() => invoke(() => statement.run<T>()),
      raw,
    };
    statements.set(wrapped, statement);
    return wrapped;
  };
  const wrapSession = (session: D1DatabaseSession): D1DatabaseSession => ({
    prepare: (sql) => invoke(() => wrapStatement(session.prepare(sql))),
    batch: <T = unknown>(items: D1PreparedStatement[]) => invoke(() => session.batch<T>(items.map((item) => statements.get(item) ?? item))),
    getBookmark: () => invoke(() => session.getBookmark()),
  });
  const wrapped: D1Database = {
    prepare: (sql) => invoke(() => wrapStatement(database.prepare(sql))),
    batch: <T = unknown>(items: D1PreparedStatement[]) => invoke(() => database.batch<T>(items.map((item) => statements.get(item) ?? item))),
    withSession: (constraint) => invoke(() => wrapSession(database.withSession(constraint))),
    exec: (sql) => invoke(() => database.exec(sql)),
    dump: () => invoke(() => database.dump()),
  };
  infos.set(wrapped, info);
  const session = sessionFacades.get(database);
  if (session) sessionFacades.set(wrapped, { info:session.info, alias:true });
  prismaFacades.set(database, wrapped);
  return wrapped;
}

function contextFor(): SessionContext | undefined {
  const context = storage.getStore();
  return context && !context.closed ? context : undefined;
}

function sessionConstraint(info: DatabaseInfo, context: SessionContext, write: boolean, reanchor: boolean): string {
  return info.primaryOnly || reanchor || write || info.primary || context.primary || context.primaryIds.has(info.id)
    ? 'first-primary'
    : (context.input[info.id] ?? 'first-unconstrained');
}
function sessionFor(info: DatabaseInfo, context: SessionContext, write: boolean): D1DatabaseSession {
  let session = info.primaryOnly ? undefined : context.sessions.get(info.id);
  const primary = primarySource.getStore();
  const reanchor = !!primary && !primary.has(info.id);
  if (reanchor) { primary.add(info.id); session = undefined; }
  if (!session) {
    session = info.db.withSession(sessionConstraint(info, context, write, reanchor));
    context.sessions.set(info.id, session);
  }
  return session;
}

function capture(info: DatabaseInfo, context: SessionContext, session: D1DatabaseSession): void {
  const bookmark = session.getBookmark();
  if (bookmark && !context.closed) {
    const combined = { ...context.input };
    if (!mergeD1Bookmarks(combined, context.bookmarks) || !mergeD1Bookmarks(combined, { [info.id]:bookmark })) throw new RangeError('D1 bookmark capacity exceeded');
    mergeD1Bookmarks(context.bookmarks, { [info.id]: bookmark });
    const tracker = tracking.getStore();
    if (tracker) {
      mergeD1Bookmarks(tracker, { [info.id]: bookmark });
      const group = trackerGroups.get(tracker);
      if (group) for (const target of group.trackers.keys()) mergeD1Bookmarks(target, { [info.id]:bookmark });
    }
  }
}

export function runIsolatedD1Session<T>(request: Request, operation: () => Promise<T>): Promise<T> {
  const parent = storage.getStore();
  if (!parent) return operation();
  const input = Object.fromEntries(Object.entries(parseD1Bookmarks(request.headers.get(D1_BOOKMARK_HEADER))).filter(([id]) => parent.allowedIds.has(id)));
  const context: SessionContext = { input, sessions:new Map(), bookmarks:{}, primaryIds:new Set(), allowedIds:parent.allowedIds, operations:new Map(), primary:false, closed:false };
  return storage.run(context, () => tracking.run({}, async () => {
    try { return await operation(); }
    finally { context.closed = true; }
  }));
}

export function d1SessionWarmupRequest(request: Request, response: Response): Request {
  const bookmarks = responseD1SessionBookmarks(response.headers, tracking.getStore() ?? d1SessionBookmarks());
  if (!bookmarks) return request;
  const headers = new Headers(request.headers);
  const encoded = serializeD1Bookmarks(bookmarks);
  if (encoded) headers.set(D1_BOOKMARK_HEADER, encoded);
  return new Request(request, { headers });
}

export function d1SessionBookmarkFloor(): D1Bookmarks | undefined {
  const context = storage.getStore();
  return context && !context.closed ? { ...context.input } : undefined;
}
function d1SessionBookmarks(): D1Bookmarks | undefined {
  const context = storage.getStore();
  return context && !context.closed ? { ...context.bookmarks } : undefined;
}
export function varyD1Bookmarks(headers: Headers): void {
  const vary = headers.get('vary');
  const names = vary ? vary.split(',').map((name) => name.trim()).filter(Boolean) : [];
  if (!names.some((name) => name === '*' || name.toLowerCase() === D1_BOOKMARK_HEADER.toLowerCase())) headers.set('vary', [...names, D1_BOOKMARK_HEADER].join(', '));
}
export function responseD1SessionBookmarks(headers: Headers, source?: D1Bookmarks): D1Bookmarks | undefined {
  const context = storage.getStore();
  if (!context || context.closed) return undefined;
  const result = { ...context.input };
  const upstream = decodeD1Bookmarks(headers.get(D1_BOOKMARK_HEADER));
  if (upstream && !mergeD1Bookmarks(result, Object.fromEntries(Object.entries(upstream).filter(([id]) => context.allowedIds.has(id))))) throw new RangeError('D1 bookmark capacity exceeded');
  if (source && !mergeD1Bookmarks(result, source)) throw new RangeError('D1 bookmark capacity exceeded');
  return result;
}
export function trackedD1Response(tracked: { value: Response; bookmarks?: D1Bookmarks }): Response {
  let response = tracked.value;
  const bookmarks = responseD1SessionBookmarks(response.headers, tracked.bookmarks);
  if (bookmarks) {
    const headers = new Headers(response.headers);
    const encoded = serializeD1Bookmarks(bookmarks);
    if (encoded) headers.set(D1_BOOKMARK_HEADER, encoded);
    varyD1Bookmarks(headers);
    response = new Response(response.body, { status:response.status, statusText:response.statusText, headers });
  }
  return response;
}
export function d1SessionResponseBookmarks(): D1Bookmarks | undefined {
  const context = storage.getStore();
  if (!context || context.closed) return undefined;
  const result = { ...context.input };
  mergeD1Bookmarks(result, tracking.getStore() ?? context.bookmarks);
  return result;
}
export function advanceD1SessionBookmarks(bookmarks: D1Bookmarks): void {
  const context = storage.getStore();
  if (context && !context.closed) {
    const filtered = Object.fromEntries(Object.entries(bookmarks).filter(([id]) => context.allowedIds.has(id)));
    const combined = { ...context.input };
    if (!mergeD1Bookmarks(combined, context.bookmarks) || !mergeD1Bookmarks(combined, filtered)) throw new RangeError('D1 bookmark capacity exceeded');
    mergeD1Bookmarks(context.bookmarks, filtered);
    const tracker = tracking.getStore();
    if (tracker) mergeD1Bookmarks(tracker, filtered);
  }
}

export async function withD1SessionAnchor<T>(databases: readonly object[], operation: () => Promise<T>): Promise<{ value: T; bookmarks?: D1Bookmarks }> {
  return runPrimaryD1SessionSource(async () => {
    if (!d1SessionBookmarkFloor()) return { value:await operation() };
    const unique = new Map<string, object>();
    for (const database of databases) {
      const info = infos.get(database);
      if (!info) return { value:await operation() };
      if (!unique.has(info.id)) unique.set(info.id, database);
    }
    const anchor = await trackD1SessionSource(async () => {
      for (const database of unique.values()) {
        if (!('prepare' in database) || typeof database.prepare !== 'function') throw new TypeError('D1 session database unavailable');
        await database.prepare('SELECT 1').first();
      }
    });
    const bookmarks = anchor.bookmarks ? { ...anchor.bookmarks } : undefined;
    const valid = [...unique.keys()].every((id) => !!bookmarks?.[id]);
    return { value:await operation(), ...(valid ? { bookmarks } : {}) };
  });
}

export async function trackD1SessionSource<T>(operation: () => Promise<T>): Promise<{ value: T; bookmarks?: D1Bookmarks }> {
  const context = storage.getStore();
  if (!context || context.closed) return { value:await operation() };
  const parent = tracking.getStore();
  const tracker: D1Bookmarks = {};
  const admission = admissionScope.getStore();
  const previous = admission?.tracker;
  if (admission) { removeTracker(admission.group, previous); admission.tracker = tracker; addTracker(admission.group, tracker); }
  try {
    const value = await tracking.run(tracker, operation);
    if (parent) mergeD1Bookmarks(parent, tracker);
    return { value, bookmarks:tracker };
  }
  finally { if (admission) { removeTracker(admission.group, tracker); admission.tracker = previous; addTracker(admission.group, previous); } }
}

async function serialSession<T>(context: SessionContext, id: string, operation: () => Promise<T>): Promise<T> {
  const previous = context.operations.get(id) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => next);
  context.operations.set(id, tail);
  await previous;
  try { return await operation(); }
  finally { release(); if (context.operations.get(id) === tail) context.operations.delete(id); }
}

export function wrapD1SessionCacheValue(value: unknown, source?: D1Bookmarks): unknown {
  const bookmarks = source ?? tracking.getStore() ?? d1SessionBookmarks();
  if (bookmarks && (ambiguousTrackers.has(bookmarks) || admissionScope.getStore()?.group.ambiguous)) return { d1SessionCache:0 };
  return bookmarks ? { d1SessionCache: 1, bookmarks, value } : value;
}

export function unwrapD1SessionCacheValue(value: unknown, databaseIds: readonly string[]): { value: unknown; bookmarks?: D1Bookmarks } | null {
  const floor = d1SessionBookmarkFloor();
  if (!floor) return { value };
  if (!value || typeof value !== 'object' || Reflect.get(value, 'd1SessionCache') !== 1 || !Reflect.has(value, 'value')) return null;
  const raw: unknown = Reflect.get(value, 'bookmarks');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const serialized = JSON.stringify(raw);
  const bookmarks = parseD1Bookmarks(serialized);
  if (Object.keys(bookmarks).length !== Object.keys(raw).length) return null;
  if (databaseIds.some((id) => floor[id] !== undefined && (!bookmarks[id] || bookmarks[id] < floor[id]))) return null;
  return { value: Reflect.get(value, 'value'), bookmarks };
}

function readSessionCachedValue(
  value: unknown,
  info: DatabaseInfo | undefined,
): ReturnType<typeof unwrapD1SessionCacheValue> {
  if (d1SessionBookmarkFloor() && !info) return null;
  const cached = unwrapD1SessionCacheValue(value, info ? [info.id] : []);
  if (d1SessionBookmarkFloor() && info && !cached?.bookmarks?.[info.id]) return null;
  return cached;
}
export function d1SessionCacheHooks(database: object): CacheSessionHooks {
  return {
    key: () => d1SessionBookmarkFloor() ? 'd1-session-v1' : null,
    read(value) {
      const info = infos.get(database);
      const cached = readSessionCachedValue(value, info);
      if (cached?.bookmarks) advanceD1SessionBookmarks(cached.bookmarks);
      return cached;
    },
    background(operation) {
      const bookmarks = d1SessionResponseBookmarks();
      if (!bookmarks) return operation();
      const encoded = serializeD1Bookmarks(bookmarks);
      const request = new Request('https://d1-session.invalid/', { headers:encoded ? { [D1_BOOKMARK_HEADER]:encoded } : {} });
      return runIsolatedD1Session(request, operation);
    },
    async fill(load) {
      const tracked = await withD1SessionAnchor([database], load);
      const active = d1SessionBookmarkFloor();
      if (active && !tracked.bookmarks) return { value:tracked.value, cached:undefined, cacheable:false };
      const cached = active ? { d1SessionCache:1, bookmarks:tracked.bookmarks, value:tracked.value } : tracked.value;
      return { value:tracked.value, cached };
    },
  };
}

function canForcePrimary(info: DatabaseInfo, context: SessionContext): boolean {
  return (
    !context.sessions.has(info.id) ||
    context.primary ||
    info.primary ||
    info.primaryOnly ||
    context.primaryIds.has(info.id)
  );
}
function assertSessionConstraint(info: DatabaseInfo, context: SessionContext, constraint: string | undefined): void {
  if (constraint && constraint !== 'first-unconstrained' && constraint !== context.input[info.id]) {
    if (constraint === 'first-primary' && canForcePrimary(info, context)) {
      context.primaryIds.add(info.id);
      return;
    }
    throw new Error('Explicit D1 session constraint conflicts with request session');
  }
}
function facade(info: DatabaseInfo): D1Database {
  type Statement = { sql: string; values: unknown[] };
  const statements = new WeakMap<D1PreparedStatement, Statement>();
  const prepare = (sql: string, values: unknown[] = []): D1PreparedStatement => {
    const execute = async <T>(action: (statement: D1PreparedStatement) => Promise<T>): Promise<T> => {
      const context = contextFor();
      if (!context) return action(info.db.prepare(sql).bind(...values));
      return serialSession(context, info.id, async () => {
        const session = sessionFor(info, context, !isReadonly(sql));
        const result = await action(session.prepare(sql).bind(...values));
        capture(info, context, session);
        return result;
      });
    };
    function raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
    function raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
    function raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
      return execute<T[] | [string[], ...T[]]>((statement) => options?.columnNames ? statement.raw<T>({ columnNames:true }) : statement.raw<T>());
    }
    const result: D1PreparedStatement = {
      bind: (...next) => prepare(sql, next),
      first: <T = Record<string, unknown>>(column?: string) => execute((statement) => column === undefined ? statement.first<T>() : statement.first<T>(column)),
      run: <T = Record<string, unknown>>() => execute((statement) => statement.run<T>()),
      all: <T = Record<string, unknown>>() => execute((statement) => statement.all<T>()),
      raw,
    };
    statements.set(result, { sql, values });
    return result;
  };
  const batch = async <T = unknown>(items: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
    const definitions = items.map((item) => statements.get(item));
    const context = contextFor();
    if (!context) return info.db.batch<T>(items.map((item, index) => {
      const definition = definitions[index];
      return definition ? info.db.prepare(definition.sql).bind(...definition.values) : item;
    }));
    if (definitions.some((item) => !item)) throw new TypeError('D1 batch statements must use the same database facade');
    const execute = async (target: D1Database | D1DatabaseSession, session?: D1DatabaseSession) => {
      const raw = definitions.map((item) => {
        if (!item) throw new TypeError('Invalid D1 statement');
        return target.prepare(item.sql).bind(...item.values);
      });
      const result = await target.batch<T>(raw);
      if (session && context) capture(info, context, session);
      return result;
    };
    return serialSession(context, info.id, () => {
      const session = sessionFor(info, context, definitions.some((item) => item && !isReadonly(item.sql)));
      return execute(session, session);
    });
  };
  const database: D1Database = {
    prepare,
    batch,
    exec: async (sql) => {
      const context = contextFor();
      if (!context) return info.db.exec(sql);
      return serialSession(context, info.id, async () => {
        const result = await info.db.exec(sql);
        const session = info.db.withSession('first-primary');
        await session.prepare('SELECT 1').first();
        context.sessions.set(info.id, session);
        capture(info, context, session);
        return result;
      });
    },
    dump: () => info.db.dump(),
    withSession: (constraint) => {
      const context = contextFor();
      if (!context) {
        if (info.primaryOnly) throw new Error('Primary-only D1 sessions require an active scope');
        return info.db.withSession(constraint);
      }
      assertSessionConstraint(info, context, constraint);
      return { prepare, batch, getBookmark: () => context.sessions.get(info.id)?.getBookmark() ?? null };
    },
  };
  infos.set(database, info);
  sessionFacades.set(database, { info, alias:false });
  return database;
}
function parseD1Identities(raw: unknown, options: D1ReadSessionOptions): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`Invalid ${options.databaseIdsEnv}`);
  const ids = Object.fromEntries(
    Object.entries(parsed).map(([name, id]) => {
      if (
        !isD1BindingName(name, {
          ...options,
          envPrefix: '',
          coordinatorNamePrefix: '',
          coordinatorClass: '',
          readModels: [],
          unfencedWriteTables: [],
        }) ||
        typeof id !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      )
        throw new Error('Invalid D1 database identity');
      return [name, id.toLowerCase()];
    }),
  );
  return ids;
}
function primaryOnlyIdentities(env: object, options: D1ReadSessionOptions, ids: Record<string, string>): Set<string> {
  const primaryOnlyIds = new Set(
    (options.primaryOnlyBindings ?? []).map((name) => {
      const db: unknown = Reflect.get(env, name);
      const id = ids[name];
      if (
        !Object.prototype.propertyIsEnumerable.call(env, name) ||
        !id ||
        !db ||
        typeof db !== 'object' ||
        typeof Reflect.get(db, 'withSession') !== 'function'
      ) {
        throw new Error(`Missing primary-only D1 identity or binding: ${name}`);
      }
      return id;
    }),
  );
  return primaryOnlyIds;
}
function facadeVariant(source: object, id: string, primary: boolean, primaryOnly: boolean): D1Database {
  let variants = facades.get(source);
  if (!variants) {
    variants = new Map();
    facades.set(source, variants);
  }
  const key = `${id}:${primary}:${primaryOnly}`;
  let wrapped = variants.get(key);
  if (!wrapped) {
    wrapped = facade({ id, db: source as D1Database, primary, primaryOnly });
    variants.set(key, wrapped);
  }
  return wrapped;
}
function resolveD1Facade(name: string, db: object, id: string, primary: boolean, primaryOnly: boolean): object {
  const existing = sessionFacades.get(db);
  if (existing && existing.info.id !== id) throw new Error(`Conflicting D1 identity: ${name}`);
  if (existing && existing.info.primary === primary && existing.info.primaryOnly === primaryOnly) return db;
  if (existing?.alias) throw new Error(`Conflicting D1 session policy: ${name}`);
  const source = existing?.info.db ?? db;
  return facadeVariant(source, id, primary, primaryOnly);
}
function installD1Binding(
  scoped: object,
  name: string,
  db: unknown,
  ids: Record<string, string>,
  primaryIds: Set<string>,
  primaryOnlyIds: Set<string>,
): void {
  const id: string | undefined = ids[name];
  if (!id || !db || typeof db !== 'object' || typeof Reflect.get(db, 'withSession') !== 'function')
    throw new Error(`Missing D1 identity or binding: ${name}`);
  const primary = primaryIds.has(id);
  const primaryOnly = primaryOnlyIds.has(id);
  const wrapped = resolveD1Facade(name, db, id, primary, primaryOnly);
  Reflect.set(scoped, name, wrapped);
}
function installD1Facades<Env extends object>(
  env: Env,
  scoped: Env,
  options: D1ReadSessionOptions,
  ids: Record<string, string>,
  primaryIds: Set<string>,
  primaryOnlyIds: Set<string>,
): void {
  for (const [name, db] of Object.entries(env)) {
    if (
      options.bindingPrefixes.some((prefix) => name.startsWith(prefix)) &&
      !isD1BindingName(name, {
        ...options,
        envPrefix: '',
        coordinatorNamePrefix: '',
        coordinatorClass: '',
        readModels: [],
        unfencedWriteTables: [],
      })
    )
      throw new Error(`Invalid D1 binding: ${name}`);
    if (
      !isD1BindingName(name, {
        ...options,
        envPrefix: '',
        coordinatorNamePrefix: '',
        coordinatorClass: '',
        readModels: [],
        unfencedWriteTables: [],
      })
    )
      continue;
    installD1Binding(scoped, name, db, ids, primaryIds, primaryOnlyIds);
  }
}


export function sessionD1Env<Env extends object>(env: Env, options: D1ReadSessionOptions): Env {
  const raw: unknown = Reflect.get(env, options.databaseIdsEnv);
  if (raw === undefined) return env;
  const ids = parseD1Identities(raw, options);
  const primaryIds = new Set(
    (options.primaryBindings ?? []).map((name) => ids[name]).filter((id): id is string => typeof id === 'string'),
  );
  const primaryOnlyIds = primaryOnlyIdentities(env, options, ids);
  const scoped = { ...env };
  for (const name of options.bindingNames) if (!Reflect.has(env, name)) throw new Error(`Missing D1 binding: ${name}`);
  installD1Facades(env, scoped, options, ids, primaryIds, primaryOnlyIds);
  return scoped;
}

export function wrapD1ReadSessionHandler<Env extends object, Context>(handler: (request: Request, env: Env, context: Context) => Promise<Response>, options: D1ReadSessionOptions): (request: Request, env: Env, context: Context) => Promise<Response> {
  return async (request, env, context) => {
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') return handler(request, env, context);
    if (Reflect.get(env, options.databaseIdsEnv) === undefined) return handler(request, env, context);
    const scoped = sessionD1Env(env, options);
    const decoded = decodeD1Bookmarks(request.headers.get(D1_BOOKMARK_HEADER));
    if (!decoded) return new Response('Invalid D1 bookmarks', { status:400 });
    const configured = new Set(Object.entries(scoped).flatMap(([name, value]) => isD1BindingName(name, { ...options, envPrefix:'', coordinatorNamePrefix:'', coordinatorClass:'', readModels:[], unfencedWriteTables:[] }) && value && typeof value === 'object' ? [infos.get(value)?.id].filter((id): id is string => !!id) : []));
    const input = Object.fromEntries(Object.entries(decoded).filter(([id]) => configured.has(id)));
    const sessionContext: SessionContext = { input, sessions:new Map(), bookmarks:{}, primaryIds:new Set(), allowedIds:configured, operations:new Map(), primary: !['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase()) || (options.ignoreRequestCacheControl !== true && hasCacheBypass(request)) || (options.freshnessHeader !== undefined && request.headers.has(options.freshnessHeader)), closed:false };
    return storage.run(sessionContext, async () => {
      try {
        const tracked = await trackD1SessionSource(() => handler(request, scoped, context));
        const response = tracked.value;
        if (response.status === 101) return response;
        const headers = new Headers(response.headers);
        varyD1Bookmarks(headers);
        const responseBookmarks = responseD1SessionBookmarks(headers, tracked.bookmarks) ?? {};
        sessionContext.closed = true;
        const encoded = serializeD1Bookmarks(responseBookmarks);
        if (encoded && encoded !== '{}') headers.set(D1_BOOKMARK_HEADER, encoded);
        else headers.delete(D1_BOOKMARK_HEADER);
        return new Response(response.body, { status:response.status, statusText:response.statusText, headers });
      } finally { sessionContext.closed = true; }
    });
  };
}
