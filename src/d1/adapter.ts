import { CacheUnavailableError } from '../core/extension';
import type { CacheStore } from '../core/types';
import type { D1WritePolicy } from './profile';
import type { D1Database, D1DatabaseSession, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';
import { boundedD1Store } from './bounded-store';
import { finishDespiteCancel } from './request-lifetime';

const fence = ['g'];

const lexemes = /\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'?|`(?:[^`]|``)*`?|"(?:[^"]|"")*"?|\[[^\]]*\]?|[A-Za-z_][A-Za-z0-9_$]*|[\s\S]/g;
const safePragmas = new Set(['database_list', 'table_list', 'table_info', 'table_xinfo', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list']);

function sqlTokens(sql: string): string[] {
  const tokens = [...sql.matchAll(lexemes)].map(([token = '']) => token).filter((token) => !/^(?:\s|--|\/\*)/.test(token));
  if (tokens.at(-1) === ';') tokens.pop();
  return tokens;
}

function groupEnd(tokens: string[], index: number): number | null {
  if (tokens[index] !== '(') return null;
  let depth = 0;
  do {
    if (tokens[index] === '(') depth++;
    if (tokens[index] === ')') depth--;
    index++;
  } while (index < tokens.length && depth > 0);
  return depth === 0 ? index : null;
}

const wordAt = (tokens: string[], position: number): string | undefined => tokens[position]?.toLowerCase();
const cteName = /^(?:[A-Za-z_][A-Za-z0-9_$]*|`[^`]+`|"[^"]+"|\[[^\]]+\])$/;

function cteBodyStart(tokens: string[], index: number): number | null {
  if (!cteName.test(tokens[index] ?? '')) return null;
  let next = index + 1;
  if (tokens[next] === '(') {
    const groupNext = groupEnd(tokens, next);
    if (groupNext === null) return null;
    next = groupNext;
  }
  if (wordAt(tokens, next++) !== 'as') return null;
  if (wordAt(tokens, next) === 'not') next++;
  if (wordAt(tokens, next) === 'materialized') next++;
  return next;
}

function cteEnd(tokens: string[], index: number): number | null {
  const start = cteBodyStart(tokens, index);
  if (start === null) return null;
  if (tokens[start] !== '(' || !['select', 'with'].includes(wordAt(tokens, start + 1) ?? '')) return null;
  return groupEnd(tokens, start);
}

function operationOf(tokens: string[], start = 0): string | undefined {
  const word = (index: number) => tokens[index]?.toLowerCase();
  if (word(start) !== 'with') return word(start);
  let index = start + 1;
  if (word(index) === 'recursive') index++;
  while (index < tokens.length) {
    const next = cteEnd(tokens, index);
    if (next === null) return undefined;
    index = next;
    if (tokens[index] !== ',') return word(index);
    index++;
  }
  return undefined;
}

export function isReadonly(sql: string): boolean {
  const tokens = sqlTokens(sql);
  const first = tokens[0]?.toLowerCase();
  const pragmaName = first === 'pragma' ? (tokens[2] === '.' ? tokens[3] : tokens[1])?.toLowerCase() : undefined;
  const readonlyPragma = first === 'pragma' && pragmaName !== undefined && safePragmas.has(pragmaName) && !tokens.includes('=');
  return !tokens.includes(';') && (operationOf(tokens) === 'select' || readonlyPragma);
}

function tableIdentifier(token: string | undefined): string | null {
  if (!token) return null;
  if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(token)) return token.toLowerCase();
  if (/^"[A-Za-z_][A-Za-z0-9_$]*"$/.test(token) || /^`[A-Za-z_][A-Za-z0-9_$]*`$/.test(token) || /^\[[A-Za-z_][A-Za-z0-9_$]*\]$/.test(token)) return token.slice(1, -1).toLowerCase();
  return null;
}

function writeTarget(tokens: string[], index: number): { name: string; next: number } | null {
  let target = tableIdentifier(tokens[index++]);
  if (tokens[index] === '.') {
    if (target !== 'main') return null;
    index++;
    target = tableIdentifier(tokens[index++]);
  }
  return target ? { name: target, next: index } : null;
}

const conflictActions = ['rollback', 'abort', 'replace', 'fail', 'ignore'];
const requiredKeyword: Record<string, string | undefined> = { insert: 'into', delete: 'from' };

function afterConflictClause(tokens: string[], operation: string, index: number): number | null {
  if (operation === 'delete' || wordAt(tokens, index) !== 'or') return index;
  return conflictActions.includes(wordAt(tokens, index + 1) ?? '') ? index + 2 : null;
}

function writePrefix(tokens: string[]): { operation: string; index: number } | null {
  const operation = wordAt(tokens, 0);
  if (operation !== 'insert' && operation !== 'update' && operation !== 'delete') return null;
  const index = afterConflictClause(tokens, operation, 1);
  if (index === null) return null;
  const keyword = requiredKeyword[operation];
  if (keyword === undefined) return { operation, index };
  return wordAt(tokens, index) === keyword ? { operation, index: index + 1 } : null;
}

function tailNeedsFence(tokens: string[], operation: string, index: number): boolean {
  if (operation === 'update') return wordAt(tokens, index) !== 'set';
  if (operation === 'delete') return !['where', 'returning'].includes(wordAt(tokens, index) ?? '') && index !== tokens.length;
  return false;
}

function needsWriteFence(sql: string, unrelatedWrites: ReadonlySet<string>): boolean {
  const tokens = sqlTokens(sql);
  if (tokens.includes(';')) return true;
  const prefix = writePrefix(tokens);
  if (!prefix) return true;
  const target = writeTarget(tokens, prefix.index);
  if (!target || !unrelatedWrites.has(target.name)) return true;
  return tailNeedsFence(tokens, prefix.operation, target.next);
}

export function fenceD1Writes(db: D1Database, options: { store: CacheStore; generation: string; policy: D1WritePolicy }): D1Database {
  const { generation, policy } = options;
  const store = boundedD1Store(options.store);
  const unrelatedWrites = new Set(policy.unfencedWriteTables.map((name) => name.toLowerCase()));
  if (!generation) throw new TypeError('cache generation is required');
  const statements = new WeakMap<D1PreparedStatement, { raw: D1PreparedStatement; fence: boolean }>();
  const fencedWrite = async <T>(operation: () => Promise<T>): Promise<T> => {
    const token = crypto.randomUUID();
    try {
      await store.beginWrite({ fences: fence, generation, leaseMs: 600000, token });
    } catch (error) {
      await store.endWrite({ fences: fence, token }).catch(() => undefined);
      throw new CacheUnavailableError(error);
    }
    try { return await operation(); }
    finally { await store.endWrite({ fences: fence, token }).catch(() => undefined); }
  };
  const withWrite = <T>(operation: () => Promise<T>): Promise<T> => finishDespiteCancel(fencedWrite(operation));
  const wrapStatement = (raw: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const requiresFence = !isReadonly(sql) && needsWriteFence(sql, unrelatedWrites);
    const execute = <T>(operation: () => Promise<T>): Promise<T> => requiresFence ? withWrite(operation) : operation();
    function rawRows<T = unknown[]>(rawOptions: { columnNames: true }): Promise<[string[], ...T[]]>;
    function rawRows<T = unknown[]>(rawOptions?: { columnNames?: false }): Promise<T[]>;
    function rawRows<T = unknown[]>(rawOptions?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
      return execute<T[] | [string[], ...T[]]>(() => rawOptions?.columnNames === true ? raw.raw<T>({ columnNames: true }) : raw.raw<T>(rawOptions?.columnNames === false ? { columnNames: false } : undefined));
    }
    const wrapped: D1PreparedStatement = {
      bind: (...next) => wrapStatement(raw.bind(...next), sql),
      first: <T = Record<string, unknown>>(column?: string): Promise<T | null> => execute(() => column === undefined ? raw.first<T>() : raw.first<T>(column)),
      all: <T = Record<string, unknown>>(): Promise<D1Result<T>> => execute(() => raw.all<T>()),
      run: <T = Record<string, unknown>>(): Promise<D1Result<T>> => execute(() => raw.run<T>()),
      raw: rawRows,
    };
    statements.set(wrapped, { raw, fence: requiresFence });
    return wrapped;
  };
  const batch = <T>(target: D1Database | D1DatabaseSession, items: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
    const resolved = items.map((item) => statements.get(item));
    const raw = items.map((item, index) => resolved[index]?.raw ?? item);
    const operation = () => target.batch<T>(raw);
    return resolved.every((item) => item !== undefined && !item.fence) ? operation() : withWrite(operation);
  };
  return {
    prepare: (sql) => wrapStatement(db.prepare(sql), sql),
    batch: <T = unknown>(items: D1PreparedStatement[]) => batch<T>(db, items),
    exec: (sql) => isReadonly(sql) || !needsWriteFence(sql, unrelatedWrites) ? db.exec(sql) : withWrite(() => db.exec(sql)),
    dump: () => db.dump(),
    withSession: (constraint) => {
      const session = db.withSession(constraint);
      return {
        prepare: (sql) => wrapStatement(session.prepare(sql), sql),
        batch: <T = unknown>(items: D1PreparedStatement[]) => batch<T>(session, items),
        getBookmark: () => session.getBookmark(),
      };
    },
  };
}
