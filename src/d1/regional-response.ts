import { responseEntry, type JsonResponseEntry } from './json-read';
import { createLocalFills } from '../core/local-fill';
import { createRegionalCache } from './regional';
import { D1_BOOKMARK_HEADER, decodeD1Bookmarks } from './bookmarks';
import { d1SessionBookmarkFloor, trackD1SessionSource, trackedD1Response, advanceD1SessionBookmarks, runPrimaryD1SessionSource } from './session';

export interface RegionalResponseOptions {
  namespace: string;
  ttlMs: number;
  waitUntil?: (promise: Promise<void>) => void;
}

const localFills = createLocalFills();

const sensitive = /^(?:cookie|authorization|proxy-authorization|(?:x-)?api-key|(?:x-)?site-token|(?:x-)?site-key|(?:x-)?capability(?:-token)?|x-preview|preview)$/i;
const ephemeral = /^(?:cf-ray|x-request-id|traceparent|tracestate|cf-connecting-ip|x-forwarded-for)$/i;
const hop = /^(?:connection|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|transfer-encoding|upgrade)$/i;
const conditional = /^(?:range|if-match|if-none-match|if-modified-since|if-unmodified-since|if-range)$/i;

function identityHeaders(requestHeaders: Headers): [string, string][] | null {
  const headers: [string, string][] = [];
  for (const [name, value] of requestHeaders) {
    if (sensitive.test(name) || conditional.test(name) || /(?:^|[-_])(?:capability|preview)(?:[-_]|$)/i.test(name)) return null;
    if (!ephemeral.test(name) && name.toLowerCase() !== D1_BOOKMARK_HEADER.toLowerCase()) headers.push([name, value]);
  }
  headers.sort(([a], [b]) => a.localeCompare(b));
  return headers;
}
function identity(request: Request): unknown | null {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (/(?:^|\/)(?:capability|capabilities)(?:\/|$)/i.test(url.pathname)) return null;
  if ([...url.searchParams.keys()].some((name) => /^(?:preview|token|capability|capability_token)$/i.test(name))) return null;
  if ((request.headers.get('cache-control') ?? '').split(',').some((part) => /^\s*(?:no-cache|no-store)(?:\s*=|\s*$)/i.test(part))) return null;
  const headers = identityHeaders(request.headers);
  return headers ? [url.toString(), headers] : null;
}

function eligible(headers: Headers): boolean {
  const control = headers.get('cache-control') ?? '';
  const directives = control.split(',').map((part) => part.trim());
  if (!directives.some((part) => /^public$/i.test(part)) || directives.some((part) => /^(?:private|no-store|no-cache)(?:\s*=|$)/i.test(part))) return false;
  if (!directives.some((part) => /^s-maxage\s*=\s*"?[1-9]\d*"?$/i.test(part))) return false;
  for (const [name] of headers) if (hop.test(name)) return false;
  const vary = headers.get('vary');
  return !vary || vary.split(',').every((part) => {
    const name = part.trim();
    return !!name && name !== '*' && !sensitive.test(name) && !ephemeral.test(name) && !conditional.test(name) && !hop.test(name) && !/(?:^|[-_])(?:capability|preview)(?:[-_]|$)/i.test(name);
  });
}

function validResponseEntry(entry: Partial<JsonResponseEntry>): entry is JsonResponseEntry {
  return entry.status === 200 && typeof entry.statusText === 'string' && typeof entry.body === 'string' && Array.isArray(entry.headers) && entry.headers.every((header) => Array.isArray(header) && header.length === 2 && typeof header[0] === 'string' && typeof header[1] === 'string');
}
function validResponseHeaders(headers: Headers, entry: JsonResponseEntry): boolean {
  const length = headers.get('content-length');
  if (length !== null && (!/^(?:0|[1-9]\d*)$/.test(length) || Number(length) !== new TextEncoder().encode(entry.body).byteLength)) return false;
  return !(!eligible(headers) || headers.has('set-cookie') || headers.has('content-disposition') || headers.has('content-encoding') || !/^application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/i.test(headers.get('content-type') ?? ''));
}
function reconstruct(value: unknown): Response | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as Partial<JsonResponseEntry>;
  if (!validResponseEntry(entry)) return null;
  try {
    if (new TextEncoder().encode(entry.body).byteLength > 1_000_000) return null;
    JSON.parse(entry.body);
    const headers = new Headers(entry.headers);
    if (!validResponseHeaders(headers, entry)) return null;
    headers.set('cache-control', 'public, max-age=0, must-revalidate');
    return new Response(entry.body, { status:200, statusText:entry.statusText, headers });
  } catch { return null; }
}

function coveredCachedResponse(value: unknown, floor: ReturnType<typeof d1SessionBookmarkFloor>): Response | null {
  const response = reconstruct(value);
  if (!response) return null;
  if (!floor) return response;
  const raw = response.headers.get(D1_BOOKMARK_HEADER);
  const source = decodeD1Bookmarks(raw);
  if (raw && source && Object.entries(floor).every(([id, bookmark]) => source[id] && source[id] >= bookmark)) {
    advanceD1SessionBookmarks(source);
    return response;
  }
  void response.body?.cancel().catch(() => undefined);
  return null;
}
async function readOrAcquireRegional(
  regional: ReturnType<typeof createRegionalCache>,
  cache: Cache | undefined,
  key: string,
  options: RegionalResponseOptions,
  floor: ReturnType<typeof d1SessionBookmarkFloor>,
) {
  const cached = await regional.regionalRead(key, options.ttlMs);
  if (cached) {
    const response = coveredCachedResponse(cached.value, floor);
    if (response) return { kind: 'response' as const, response };
  }
  let acquired = await localFills.acquire(cache, key);
  if (acquired.retry) {
    const retry = await regional.regionalRead(key, options.ttlMs);
    if (retry) {
      const response = coveredCachedResponse(retry.value, floor);
      if (response) return { kind: 'response' as const, response };
    }
    acquired = await localFills.acquire(cache, key);
  }
  return { kind: 'fill' as const, fill: acquired.fill };
}
async function prepareRegionalEntry(response: Response): Promise<{ entry: JsonResponseEntry; output: Response } | null> {
  if (!eligible(response.headers)) return null;
  let entry: JsonResponseEntry | null;
  try { entry = await responseEntry(response); } catch { return null; }
  if (!entry) return null;
  const output = reconstruct(entry);
  return output ? { entry, output } : null;
}
async function fillRegionalResponse(
  regional: ReturnType<typeof createRegionalCache>,
  cache: Cache | undefined,
  key: string,
  options: RegionalResponseOptions,
  load: () => Promise<Response>,
  fill: Awaited<ReturnType<typeof localFills.acquire>>['fill'],
): Promise<Response> {
  const started = Date.now();
  let deferred = false;
  try {
    const tracked = await trackD1SessionSource(() => runPrimaryD1SessionSource(load));
    const response = trackedD1Response(tracked);
    const prepared = await prepareRegionalEntry(response);
    if (!prepared) return response;
    const { entry, output } = prepared;
    const sharedAge = (response.headers.get('cache-control') ?? '')
      .split(',')
      .map((part) => /^\s*s-maxage\s*=\s*"?([1-9]\d*)"?\s*$/i.exec(part))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]));
    if (fill?.valid) {
      fill.putting = true;
      const write = regional.regionalWrite(
        key,
        Math.min(options.ttlMs, ...sharedAge.map((age) => age * 1000)),
        started,
        entry,
      );
      if (options.waitUntil) {
        const owner = fill;
        const task = write.finally(() => {
          localFills.release(cache, key, owner);
        });
        try {
          options.waitUntil(task);
          deferred = true;
        } catch {
          await task;
        }
      } else await write;
    }
    return output;
  } finally {
    if (fill && !deferred) {
      localFills.release(cache, key, fill);
    }
  }
}
export async function cacheRegionalResponse(request: Request, options: RegionalResponseOptions, load: () => Promise<Response>): Promise<Response> {
  let requestIdentity: unknown | null;
  try { requestIdentity = identity(request); } catch { return load(); }
  if (requestIdentity === null || typeof options.namespace !== 'string' || !options.namespace.trim()) return load();
  let cache: Cache | undefined;
  try { cache = caches.default; } catch { /* Cache API is optional. */ }
  const capturedCache = cache;
  const regional = createRegionalCache(5000, undefined, { cache:capturedCache ? () => capturedCache : undefined });
  const floor = d1SessionBookmarkFloor();
  const key = await regional.regionalKey(options.ttlMs, ['http-response', floor ? 'session-v1' : null, options.namespace, options.ttlMs, requestIdentity]);
  if (!key) return load();
  const acquired = await readOrAcquireRegional(regional, cache, key, options, floor);
  if (acquired.kind === 'response') return acquired.response;
  return fillRegionalResponse(regional, cache, key, options, load, acquired.fill);
}
