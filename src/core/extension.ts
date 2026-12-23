import { remainingFillWait } from "./read-policy";
import { CacheFillTimeoutError, localFillOwner, trackLocalFill, waitLocalOwner } from "./wait";
import type { CacheExtensionOptions, InvalidationTarget, ReadResponse } from "./types";

import { decode, encode, sha256Hex, stableStringify } from "./codec";
import { entityFence, GLOBAL_FENCE, modelFence, writeFence } from "./fences";
import {
  CONFIG_FORMAT,
  MAX_GENERATION_LENGTH,
  MAX_LEASE_MS,
  MAX_LOCK_MS,
  MAX_VALUE_BYTES,
  PLANNER_VERSION,
  TTL_JITTER_RATIO,
} from "./limits";
import { planFences, planWrite, rawWritePlanFences, READ_OPERATIONS, WRITE_OPERATIONS } from "./plan";
import { isPlainRecord, pkFromWhere } from "./pk";
import { resolveShape, validateShapes } from "./shape";
import { readTargets } from "./targets";

export class CacheUnavailableError extends Error {
  constructor(cause: unknown) {
    super("cache coordinator unavailable; the write was not executed", { cause });
    this.name = "CacheUnavailableError";
  }
}

const DEFAULT_FILL_POLL_DELAYS_MS = [50, 100, 200, 500];
const DEFAULT_LOCK_MS = 30_000;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_MAX_VALUE_BYTES = 1_500_000;

type Query = (args: unknown) => Promise<unknown>;

interface OperationParams {
  __internalParams?: unknown;
  args: unknown;
  model?: string;
  operation: string;
  query: Query;
}

interface ReadContext {
  args: unknown;
  entityFences: string[] | null;
  fences: string[];
  key: string;
  model: string;
  operation: string;
  query: Query;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const pickEpochs = (epochs: Record<string, number>, fences: string[]): Record<string, number> =>
  Object.fromEntries(fences.map((fence) => [fence, epochs[fence] ?? 0]));

const isNegative = (value: unknown): boolean => value === null || (Array.isArray(value) && value.length === 0);


function internalParams(params: OperationParams): { dataPath: unknown[]; inBatch: boolean } {
  const internal = isPlainRecord(params.__internalParams) ? params.__internalParams : {};
  const transaction = internal.transaction;
  return {
    dataPath: Array.isArray(internal.dataPath) ? internal.dataPath : [],
    inBatch: isPlainRecord(transaction) && transaction.kind === "batch",
  };
}

const inRange = (value: number | undefined, max: number): boolean =>
  value === undefined || (Number.isFinite(value) && value > 0 && value <= max);

const validGeneration = (value: string): boolean => value.length > 0 && value.length <= MAX_GENERATION_LENGTH;

function rangeProblems(options: CacheExtensionOptions): Array<false | string> {
  return [
    !inRange(options.fillWaitMs, MAX_LOCK_MS) && `fillWaitMs must be in (0, ${MAX_LOCK_MS}]`,
    !inRange(options.lockMs, MAX_LOCK_MS) && `lockMs must be in (0, ${MAX_LOCK_MS}]`,
    !inRange(options.leaseMs, MAX_LEASE_MS) && `leaseMs must be in (0, ${MAX_LEASE_MS}]`,
    !inRange(options.maxValueBytes, MAX_VALUE_BYTES) && `maxValueBytes must be in (0, ${MAX_VALUE_BYTES}]`,
  ];
}

function contentProblems(options: CacheExtensionOptions): Array<boolean | string | undefined> {
  return [
    options.fillPollDelaysMs?.some((delay) => !(Number.isFinite(delay) && delay >= 0)) && "fillPollDelaysMs must be non-negative",
    options.excludeModels?.some((model) => !options.config.modelNames.includes(model)) && "excludeModels names an unknown model",
    options.config.hasDecimalFields &&
      !options.decimal &&
      "decimal is required because the schema has Decimal fields (pass Prisma.Decimal)",
  ];
}

function generationProblems(options: CacheExtensionOptions): Array<false | string> {
  return [
    options.generation !== undefined &&
      !validGeneration(options.generation) &&
      `generation must be 1..${MAX_GENERATION_LENGTH} characters`,
    options.coordinationGeneration !== undefined &&
      !validGeneration(options.coordinationGeneration) &&
      `coordinationGeneration must be 1..${MAX_GENERATION_LENGTH} characters`,
  ];
}

function validateOptions(options: CacheExtensionOptions): void {
  if (options.config.configFormat !== CONFIG_FORMAT) {
    throw new TypeError(
      `cache extension: generated config format ${String(options.config.configFormat)} does not match ${CONFIG_FORMAT}; run prisma generate`,
    );
  }
  const problems = [...rangeProblems(options), ...contentProblems(options), ...generationProblems(options)].filter(
    (problem): problem is string => typeof problem === "string",
  );
  if (problems.length > 0) throw new TypeError(`cache extension: ${problems.join("; ")}`);
  validateShapes(options.shape);
}

type ReadHit = Extract<ReadResponse, { kind: "hit" }>;
type CachedRead = { kind: "value"; value: unknown } | { kind: "retry" };
export function createCacheExtension(options: CacheExtensionOptions) {
  validateOptions(options);
  const { config, store, unsafeTestHooks: hooks } = options;
  const enabled = options.enabled ?? true;
  const excluded = new Set(options.excludeModels ?? []);
  const scope = options.scope ?? "";
  const generation = options.coordinationGeneration ?? `${PLANNER_VERSION}/${config.cacheVersion}/${options.generation ?? ""}`;
  const pollDelays = options.fillPollDelaysMs ?? DEFAULT_FILL_POLL_DELAYS_MS;
  const lockMs = options.lockMs ?? DEFAULT_LOCK_MS;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const maxValueBytes = options.maxValueBytes ?? DEFAULT_MAX_VALUE_BYTES;
  const report = (error: unknown, context: string): void => options.onError?.(error, context);

  const isCacheable = (model: string): boolean =>
    enabled && config.cacheableByModel[model] === true && !excluded.has(model);

  function rootPrimaryKey(model: string, operation: string, args: unknown) {
    if (!operation.startsWith("findUnique")) return null;
    return pkFromWhere(
      isPlainRecord(args) ? args.where : undefined,
      config.primaryKeyFieldsByModel[model] ?? ["id"],
      config.primaryKeyNameByModel[model],
    );
  }

  function readContext(model: string, operation: string, args: unknown, query: Query, key: string): ReadContext | null {
    const targets = readTargets(config.relationGraph, model, args);
    if (!targets || [...targets.models].some((target) => !isCacheable(target))) return null;
    const rootPk = rootPrimaryKey(model, operation, args);
    const base = [GLOBAL_FENCE, modelFence(model)];
    const entity = rootPk === null ? null : entityFence(model, rootPk);
    const fences = [...base, ...[...targets.models].map(writeFence), ...(entity ? [entity] : [])];
    const entityFences = entity && !targets.relational ? [...base, entity] : null;
    return { args, entityFences, fences, key, model, operation, query };
  }

  function retain<T>(task: Promise<T>): Promise<T> {
    if (!options.waitUntil) return task;
    try { options.waitUntil(task.then(() => undefined, () => undefined)); }
    catch (error) { report(error, "waitUntil"); }
    return task;
  }

  const release = (key: string, lockToken: string): Promise<void> =>
    store.release({ key, lockToken }).catch((error) => report(error, "release"));

  function serialize(value: unknown): null | string {
    try {
      const serialized = JSON.stringify(encode(value));
      if (new TextEncoder().encode(serialized).byteLength <= maxValueBytes) return serialized;
      report(new Error(`cache value exceeds ${maxValueBytes} bytes`), "serialize");
    } catch (error) {
      report(error, "serialize");
    }
    return null;
  }

  async function loadFillValue(ctx: ReadContext, lockToken: string): Promise<{ cacheable: boolean; cached: unknown; value: unknown }> {
    try {
      const loaded = options.sessionCache ? await options.sessionCache.fill(() => ctx.query(ctx.args)) : { value:await ctx.query(ctx.args), cached:undefined };
      const value = loaded.value;
      const cached = options.sessionCache ? loaded.cached : value;
      await hooks?.afterFillQuery?.();
      if ("cacheable" in loaded && loaded.cacheable === false) {
        await release(ctx.key, lockToken);
        return { cacheable: false, cached, value };
      }
      return { cacheable: true, cached, value };
    } catch (error) {
      await release(ctx.key, lockToken);
      throw error;
    }
  }

  function fillTtl(ctx: ReadContext, value: unknown): { softTtlMs: number; ttlMs: number } {
    const shape = resolveShape(options.shape, ctx.model);
    const baseTtl = ctx.operation !== "count" && isNegative(value) ? shape.negativeTtlSeconds : shape.freshTtlSeconds;
    const ttlMs = Math.round(baseTtl * 1000 * (1 + Math.random() * TTL_JITTER_RATIO));
    return { softTtlMs: Math.round(ttlMs * shape.softTtlRatio), ttlMs };
  }

  async function fill(ctx: ReadContext, lockToken: string, epochs: Record<string, number>): Promise<unknown> {
    const { cacheable, cached, value } = await loadFillValue(ctx, lockToken);
    if (!cacheable) return value;
    const serialized = serialize(cached);
    if (serialized === null) {
      await release(ctx.key, lockToken);
      return value;
    }
    const { softTtlMs, ttlMs } = fillTtl(ctx, value);
    const snapshotFences = ctx.entityFences && isPlainRecord(value) ? ctx.entityFences : ctx.fences;
    try {
      const result = await store.write({
        key: ctx.key,
        lockToken,
        snapshot: pickEpochs(epochs, snapshotFences),
        softTtlMs,
        ttlMs,
        value: serialized,
      });
      if (!result.ok) report(new Error(`cache write rejected: ${result.reason}`), "write");
    } catch (error) {
      report(error, "write");
      await release(ctx.key, lockToken);
    }
    return value;
  }

  async function scheduleRefresh(ctx: ReadContext, response: Extract<ReadResponse, { kind: "hit" }>): Promise<void> {
    const token = response.refreshToken;
    if (!token) return;
    if (!options.waitUntil) return release(ctx.key, token);
    try {
      const refresh = () => fill(ctx, token, response.epochs).then(() => undefined);
      options.waitUntil((options.backgroundRefresh ? options.backgroundRefresh(refresh) : options.sessionCache?.background ? options.sessionCache.background(refresh) : refresh()).catch((error) => report(error, "refresh")));
    } catch (error) {
      report(error, "waitUntil");
      await release(ctx.key, token);
    }
  }

  function readIdentity(model: string, operation: string, args: unknown, dataPath: unknown[]): unknown[] {
    return [PLANNER_VERSION, config.cacheVersion, scope, ...(options.sessionCache ? [options.sessionCache.key()] : []), model, operation, dataPath, (options.keyArgs ? options.keyArgs(args) : args) ?? null];
  }

  async function failedReadDecode(error: unknown, response: ReadHit, key: string, args: unknown, query: Query): Promise<unknown> {
    if (error instanceof CacheFillTimeoutError) throw error;
    report(error, "decode");
    if (response.refreshToken) await release(key, response.refreshToken);
    return query(args);
  }

  async function consumeReadHit(ctx: ReadContext, response: ReadHit, args: unknown, query: Query, key: string): Promise<CachedRead> {
    let value: unknown;
    try {
      value = decode(JSON.parse(response.value), options.decimal);
      if (options.sessionCache) {
        const cached = options.sessionCache.read(value);
        if (!cached) {
          if (response.refreshToken) await release(key, response.refreshToken);
          return { kind: "retry" };
        }
        value = cached.value;
      }
    } catch (error) {
      return { kind: "value", value: await failedReadDecode(error, response, key, args, query) };
    }
    await scheduleRefresh(ctx, response);
    return { kind: "value", value };
  }

  async function handleRead(model: string, operation: string, args: unknown, query: Query, dataPath: unknown[], fallbackOwner = false, waitDeadline?: number, pendingOwner = false): Promise<unknown> {
    let key: string;
    try {
      const identity = readIdentity(model, operation, args, dataPath);
      key = `${model}:${await sha256Hex(stableStringify(identity))}`;
    } catch (error) {
      report(error, "key");
      return query(args);
    }
    const ctx = readContext(model, operation, args, query, key);
    if (!ctx) return query(args);
    const deadline = waitDeadline ?? Date.now() + (options.fillWaitMs ?? lockMs);
    const localIdentity = store.coordinationIdentity ?? store;
    const localKey = JSON.stringify([generation, key]);
    const coordinatedRead = async (): Promise<unknown> => {
      const unavailable = (): Promise<unknown> => {
        const remaining = remainingFillWait(deadline);
        if (fallbackOwner || pendingOwner) return query(args);
        return localFillOwner(localIdentity, `${localKey}:fresh`, remaining, () => handleRead(model, operation, args, query, dataPath, true, deadline));
      };
      const fillMiss = (response: Extract<ReadResponse, { kind: "miss" }>): Promise<unknown> | null => {
        if (response.lockToken) {
          const token = response.lockToken;
          return trackLocalFill(localIdentity, localKey, lockMs, () => fill(ctx, token, response.epochs));
        }
        if (response.pending) {
          if (pendingOwner || fallbackOwner) return query(args);
          const remaining = remainingFillWait(deadline);
          return localFillOwner(localIdentity, `${localKey}:fresh`, remaining, () => handleRead(model, operation, args, query, dataPath, false, deadline, true));
        }
        return null;
      };
      let rejectedValue: string | undefined;
      const finishHit = (response: ReadHit, cached: CachedRead): CachedRead => {
        if (cached.kind === "value") return cached;
        try {
          if (response.value === rejectedValue || Date.now() >= deadline) throw new CacheFillTimeoutError();
          rejectedValue = response.value;
          return { kind: "retry" };
        } catch (error) {
          return { kind: "value", value: failedReadDecode(error, response, key, args, query) };
        }
      };
      for (let attempt = 0; ; attempt++) {
        let response: ReadResponse;
        try {
          response = await store.read({ fences: ctx.fences, generation, key, lockMs, refresh: !!options.waitUntil, ...(rejectedValue === undefined ? {} : { rejectValue:rejectedValue }) });
        } catch (error) {
          report(error, "read");
          return unavailable();
        }
        if (response.kind === "hit") {
          const cached = await consumeReadHit(ctx, response, args, query, key);
          const decision = finishHit(response, cached);
          if (decision.kind === "value") return decision.value;
          continue;
        }
        const task = fillMiss(response);
        if (task !== null) return task;
        const remaining = remainingFillWait(deadline);
        if (await waitLocalOwner(localIdentity, localKey, deadline)) continue;
        const delay = pollDelays[Math.min(attempt, pollDelays.length - 1)] ?? 500;
        await sleep(Math.min(Math.max(delay, 1), remaining));
      }
    };
    return coordinatedRead();
  }

  async function withLease<T>(fences: string[], run: () => Promise<T>): Promise<T> {
    const token = crypto.randomUUID();
    try {
      await store.beginWrite({ fences, generation, leaseMs, token });
    } catch (error) {
      report(error, "beginWrite");
      await endWrite(token, fences);
      throw new CacheUnavailableError(error);
    }
    try {
      await hooks?.afterBeginWrite?.();
      return await run();
    } finally {
      if (!hooks?.skipEndWrite?.()) await endWrite(token, fences);
    }
  }

  async function endWrite(token: string, fences: string[]): Promise<void> {
    await store.endWrite({ fences, token }).catch((error) => report(error, "endWrite"));
  }

  const targetFences = (target: InvalidationTarget): string[] => rawWritePlanFences(config, target);

  return {
    client: {
      async $cacheInvalidate(target: InvalidationTarget): Promise<void> {
        await store.invalidate(targetFences(target));
      },
      async $cacheRawWrite<T>(target: InvalidationTarget, run: () => Promise<T>): Promise<T> {
        const fences = targetFences(target);
        return enabled ? retain(withLease(fences, run)) : run();
      },
    },
    name: "dee-wan-cache",
    query: {
      $allModels: {
        $allOperations(params: OperationParams): Promise<unknown> {
          const { args, model, operation, query } = params;
          if (!model) return query(args);
          const { dataPath, inBatch } = internalParams(params);
          if (READ_OPERATIONS.has(operation) && isCacheable(model) && !inBatch) {
            return retain(handleRead(model, operation, args, query, dataPath));
          }
          if (WRITE_OPERATIONS.has(operation) && enabled) {
            return retain(withLease(planFences(planWrite(config, model, operation, args)), () => query(args)));
          }
          return query(args);
        },
      },
    },
  };
}
