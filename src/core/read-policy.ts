import { MAX_TTL_MS } from './limits';
import { CacheFillTimeoutError } from './wait';

type ReadTtlOptions = { ttlMs?: number; maxTtlMs?: number; ttlJitterRatio?: number };
export function readTtlPolicy(options: ReadTtlOptions) {
  const ceiling = options.ttlMs ?? 30_000;
  const maxTtl = options.maxTtlMs === undefined ? 300_000 : options.maxTtlMs;
  const ttlPolicy = options.maxTtlMs === undefined ? [] : [['maxTtlMs', maxTtl], ['ttlMs', ceiling]];
  const jitter = options.ttlJitterRatio ?? 0.1;
  const ttl = Math.max(1, Math.floor(ceiling * (1 - Math.random() * jitter)));
  return { ceiling, maxTtl, ttlPolicy, jitter, ttl };
}
export function validReadTtl({ ceiling, maxTtl, jitter }: ReturnType<typeof readTtlPolicy>): boolean {
  return !(!Number.isSafeInteger(maxTtl) || maxTtl < 1 || maxTtl > MAX_TTL_MS || !Number.isFinite(ceiling) || ceiling < 1 || ceiling > maxTtl || !Number.isFinite(jitter) || jitter < 0 || jitter > 1);
}
export function remainingFillWait(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new CacheFillTimeoutError();
  return remaining;
}
