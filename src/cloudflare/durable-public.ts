type DurableObjectBody = {
  size: number;
  etag: string;
  body: { cancel(): Promise<void> };
  arrayBuffer(): Promise<ArrayBuffer>;
  json<T = unknown>(): Promise<T>;
};

export type DurableBucket = {
  get(key: string): Promise<DurableObjectBody | null>;
  head(key: string): Promise<object | null>;
  put(key: string, value: string | Uint8Array, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string }; httpMetadata?: { contentType?: string } }): Promise<object | null>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string }>; truncated: false } | { objects: Array<{ key: string }>; truncated: true; cursor: string }>;
};

export type PublicGeneration = {
  revision: string;
  generationFence: number;
  capture: Record<string, { operation: string; sequence: number }>;
  tenantSource: string;
  policy: string;
  contract: string;
  state: 'active' | 'denied';
  origins: string[];
  responses: Array<{ target: string; digest: string | null; objectKey: string | null; reason?: 'ambiguous_slug' | 'locale_unavailable'; private?: boolean }>;
};

export type DurableAuthority = {
  format: 1;
  host: string;
  site: string;
  revision: string;
  generationFence: number;
  capture: Record<string, { operation: string; sequence: number }>;
  tenantSource: string;
  policy: string;
  contract: string;
  state: 'active' | 'pending' | 'denied';
  operation: string;
  markerSource: string;
  fence: number;
  markerFence: number;
  previousPublication: { operation: string; markerSource: string; markerFence: number; command?: { keyHash: string; claimHash: string } | null } | null;
  command?: { keyHash: string; claimHash: string } | null;
  intent: 'publish' | 'withdraw' | null;
  previousState: 'active' | 'denied' | null;
  origins: string[];
  responses: Array<{ target: string; digest: string | null; objectKey: string | null; reason?: 'ambiguous_slug' | 'locale_unavailable'; private?: boolean }>;
  candidate: PublicGeneration | null;
  preparation?: { generation: PublicGeneration; targets: string[] } | null;
  rollback: PublicGeneration[];
};

export type AuthorityRecord = { value: DurableAuthority; etag: string };

const validCommand = (entry: unknown) => entry === null || entry === undefined || (!!entry && typeof entry === 'object' && /^[a-f0-9]{64}$/.test(String(Reflect.get(entry, 'keyHash'))) && /^[a-f0-9]{64}$/.test(String(Reflect.get(entry, 'claimHash'))));
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const RESPONSE_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,128}\/\d+\/[a-f0-9]{64}$/;
const AUTHORITY_STRING_LIMITS: Record<string, number> = { host: 1024, site: 1024, operation: 1024, markerSource: 2048 };
const GENERATION_STRING_LIMITS: Record<string, number> = { revision: 1024, tenantSource: 1024, policy: 1024, contract: 1024 };

const isNonNegativeSafeInt = (entry: unknown) => Number.isSafeInteger(entry) && Number(entry) >= 0;
const isPositiveSafeInt = (entry: unknown) => Number.isSafeInteger(entry) && Number(entry) > 0;
const isPlainObject = (entry: unknown): entry is object => !!entry && typeof entry === 'object' && !Array.isArray(entry);
const boundedString = (entry: unknown, max: number): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length <= max;
const boundedStringField = (value: object, key: string, max: number) => key in value && boundedString(Reflect.get(value, key), max);
const validBoundedStrings = (value: object, limits: Record<string, number>) => Object.entries(limits).every(([key, max]) => boundedStringField(value, key, max));
const validSitePinKey = (key: unknown, site: string) => typeof key === 'string' && RESPONSE_KEY_PATTERN.test(key) && key.startsWith(`${site}/`);
const toHex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

type AuthorityStatus = object & { state: unknown; intent: 'publish' | 'withdraw' | null };
const validIntent = (intent: unknown) => intent === null || intent === 'publish' || intent === 'withdraw';
function validAuthorityStatus(value: object): value is AuthorityStatus {
  if ('command' in value && !validCommand(value.command)) return false;
  if (!('format' in value) || value.format !== 1) return false;
  if (!('state' in value) || !['active', 'pending', 'denied'].includes(String(value.state))) return false;
  return 'intent' in value && validIntent(value.intent);
}
function validAuthorityFences(value: object): value is object & { fence: unknown } {
  if (!('fence' in value) || !Number.isSafeInteger(value.fence) || Number(value.fence) < 0) return false;
  if (!('markerFence' in value) || !Number.isSafeInteger(value.markerFence) || Number(value.markerFence) < 0 || Number(value.markerFence) > Number(value.fence)) return false;
  return true;
}
function validPriorPublication(prior: unknown, fence: unknown, intent: unknown): boolean {
  if (!prior || typeof prior !== 'object' || intent !== 'withdraw') return false;
  const markerFence = Reflect.get(prior, 'markerFence');
  return boundedString(Reflect.get(prior, 'operation'), Infinity) && boundedString(Reflect.get(prior, 'markerSource'), Infinity) &&
    isNonNegativeSafeInt(markerFence) && Number(markerFence) < Number(fence) && validCommand(Reflect.get(prior, 'command'));
}
function validPreviousPublication(value: AuthorityStatus & { fence: unknown }): boolean {
  if (!('previousPublication' in value)) return false;
  return value.previousPublication === null || validPriorPublication(value.previousPublication, value.fence, value.intent);
}
function validAuthorityTransition(value: AuthorityStatus): boolean {
  if ((value.state === 'pending') !== (value.intent === 'withdraw')) return false;
  if (!('previousState' in value) || (value.intent === null && value.previousState !== null) ||
      (value.intent !== null && value.previousState !== 'active' && value.previousState !== 'denied')) return false;
  return true;
}
function validAuthorityRollback(value: object): boolean {
  if (!('rollback' in value) || !Array.isArray(value.rollback) || value.rollback.length > 2 ||
      !value.rollback.every((generation: unknown) => !!generation && typeof generation === 'object' && validGeneration(generation) && Reflect.get(generation, 'state') === 'active')) return false;
  return true;
}
const validStoredTargets = (targets: unknown) => Array.isArray(targets) && targets.length <= 256 &&
  targets.every((target: unknown) => typeof target === 'string' && target.length <= 4096);
function validStoredPreparation(preparation: unknown, intent: unknown): boolean {
  if (typeof preparation !== 'object' || !preparation || intent === null) return false;
  if (!('generation' in preparation) || !preparation.generation || typeof preparation.generation !== 'object' || !validGeneration(preparation.generation)) return false;
  return 'targets' in preparation && validStoredTargets(preparation.targets);
}
function validAuthorityPreparation(value: AuthorityStatus): boolean {
  if (!('preparation' in value) || value.preparation === null || value.preparation === undefined) return true;
  return validStoredPreparation(value.preparation, value.intent);
}
function validAuthorityCandidate(value: AuthorityStatus & { candidate: unknown }): boolean {
  const candidate = value.candidate;
  if (candidate === null) return true;
  if (!candidate || typeof candidate !== 'object' || !validGeneration(candidate)) return false;
  if (value.intent !== 'publish' && value.intent !== 'withdraw') return true;
  return ['active', 'denied'].includes(String(Reflect.get(candidate, 'state')));
}
function validAuthorityLinks(value: AuthorityStatus & { fence: unknown }): boolean {
  return validPreviousPublication(value) && validAuthorityTransition(value) && validAuthorityRollback(value);
}
function validAuthorityPending(value: AuthorityStatus): boolean {
  if (!('candidate' in value) || (value.intent === null && value.candidate !== null)) return false;
  return validAuthorityPreparation(value) && validAuthorityCandidate(value);
}
function validAuthority(value: object): value is DurableAuthority {
  if (!validAuthorityStatus(value) || !validAuthorityFences(value)) return false;
  if (!validAuthorityLinks(value) || !validAuthorityPending(value)) return false;
  return validGeneration(value) && validBoundedStrings(value, AUTHORITY_STRING_LIMITS);
}

const validCaptureEntry = ([id, item]: [string, unknown]): boolean => {
  if (!UUID_PATTERN.test(id) || !item || typeof item !== 'object') return false;
  const operation = Reflect.get(item, 'operation');
  return typeof operation === 'string' && operation.length <= 1024 && isNonNegativeSafeInt(Reflect.get(item, 'sequence'));
};
function validGenerationCapture(value: object): boolean {
  if (!('generationFence' in value) || !isNonNegativeSafeInt(value.generationFence)) return false;
  if (!('capture' in value) || !isPlainObject(value.capture)) return false;
  const captures = Object.entries(value.capture);
  if (captures.length > 64 || (Reflect.get(value, 'state') === 'active' && captures.length === 0)) return false;
  return captures.every(validCaptureEntry);
}
const validResponseTarget = (target: unknown): target is string => typeof target === 'string' && target.length <= 4096 && target.startsWith('/v1/');
function validDigestObjectKey(digest: unknown, objectKey: unknown): boolean {
  if (digest === null) return objectKey === null;
  return typeof digest === 'string' && SHA256_PATTERN.test(digest) && typeof objectKey === 'string' &&
    RESPONSE_KEY_PATTERN.test(objectKey) && objectKey.endsWith(`/${digest}`);
}
function validResponseReference(target: unknown, digest: unknown, objectKey: unknown): target is string {
  return validResponseTarget(target) && validDigestObjectKey(digest, objectKey);
}
function validResponseVisibility(digest: unknown, reason: unknown, isPrivate: unknown): boolean {
  return !((reason !== undefined && (digest !== null || (reason !== 'ambiguous_slug' && reason !== 'locale_unavailable'))) ||
    (isPrivate !== undefined && (digest !== null || typeof isPrivate !== 'boolean')));
}
function validGenerationResponse(response: unknown, targets: Set<string>): boolean {
  if (!response || typeof response !== 'object') return false;
  const target: unknown = Reflect.get(response, 'target');
  const digest: unknown = Reflect.get(response, 'digest');
  const objectKey: unknown = Reflect.get(response, 'objectKey');
  const reason: unknown = Reflect.get(response, 'reason');
  const isPrivate: unknown = Reflect.get(response, 'private');
  if (!validResponseReference(target, digest, objectKey) || !validResponseVisibility(digest, reason, isPrivate) || targets.has(target)) return false;
  targets.add(target);
  return true;
}
function validGenerationResponses(value: object): boolean {
  if (!('responses' in value) || !Array.isArray(value.responses) || value.responses.length > 256) return false;
  const targets = new Set<string>();
  for (const response of value.responses) {
    if (!validGenerationResponse(response, targets)) return false;
  }
  return true;
}
function validGeneration(value: object): boolean {
  if (!validGenerationCapture(value)) return false;
  if (!('origins' in value) || !Array.isArray(value.origins) || value.origins.length > 100 ||
      !value.origins.every((origin: unknown) => typeof origin === 'string' && origin.length <= 2048)) return false;
  if (!validGenerationResponses(value)) return false;
  return validBoundedStrings(value, GENERATION_STRING_LIMITS);
}

function validJsonResponse(bytes: Uint8Array): boolean {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function validBootstrapMarker(value: object, operation: string): boolean {
  if (!value || typeof value !== 'object' || Reflect.get(value, 'format') !== 1 || Reflect.get(value, 'operation') !== operation ||
      typeof Reflect.get(value, 'identity') !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(String(Reflect.get(value, 'identity')))) return false;
  return true;
}

async function finishNamespaceBootstrap(bucket: DurableBucket, marker: string, operation: string, value: object, current: DurableObjectBody): Promise<boolean> {
  if (await bucket.put(marker, JSON.stringify({ format: 1, operation, identity: Reflect.get(value, 'identity'), state: 'ready' }), { onlyIf: { etagMatches: current.etag } })) return true;
  const latest = await bucket.get(marker);
  if (!latest || latest.size > 4096) return false;
  const completed: object = await latest.json();
  return !!completed && typeof completed === 'object' && Reflect.get(completed, 'format') === 1 &&
    Reflect.get(completed, 'operation') === operation && Reflect.get(completed, 'identity') === Reflect.get(value, 'identity') && Reflect.get(completed, 'state') === 'ready';
}

export async function bootstrapPublicNamespace(bucket: DurableBucket, prefix: string, operation: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9_-]{1,128}\/$/.test(prefix) || !/^[A-Za-z0-9_-]{1,128}$/.test(operation)) throw new Error('Invalid durable public namespace');
  const marker = `${prefix}bootstrap`;
  let current = await bucket.get(marker);
  if (!current) {
    await bucket.put(marker, JSON.stringify({ format: 1, operation, identity: crypto.randomUUID(), state: 'checking' }), { onlyIf: { etagDoesNotMatch: '*' } });
    current = await bucket.get(marker);
  }
  if (!current || current.size > 4096) return false;
  const value: object = await current.json();
  if (!validBootstrapMarker(value, operation)) return false;
  if (Reflect.get(value, 'state') === 'ready') return true;
  if (Reflect.get(value, 'state') !== 'checking') return false;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    if (page.objects.some((entry) => entry.key !== marker)) return false;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return finishNamespaceBootstrap(bucket, marker, operation, value, current);
}

function readyNamespaceIdentity(value: object): string | null {
  if (!value || typeof value !== 'object' || Reflect.get(value, 'format') !== 1 || Reflect.get(value, 'state') !== 'ready') return null;
  const instance: unknown = Reflect.get(value, 'identity');
  return typeof instance === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(instance) ? instance : null;
}

export async function readPublicNamespaceIdentity(bucket: DurableBucket, prefix: string): Promise<string | null> {
  if (!/^[a-zA-Z0-9_-]{1,128}\/$/.test(prefix)) throw new Error('Invalid durable public prefix');
  const marker = await bucket.get(`${prefix}bootstrap`);
  if (!marker || marker.size > 4096) return null;
  const value: object = await marker.json();
  return readyNamespaceIdentity(value);
}
async function namespaceReady(bucket: DurableBucket, prefix: string): Promise<boolean> { return (await readPublicNamespaceIdentity(bucket, prefix)) !== null; }

async function readOwnedObject(bucket: DurableBucket, prefix: string, key: string): Promise<DurableObjectBody | null> {
  const [ready, object] = await Promise.allSettled([namespaceReady(bucket, prefix), bucket.get(key)]);
  if (ready.status === 'rejected' || !ready.value) {
    if (object.status === 'fulfilled' && object.value) await object.value.body.cancel().catch(() => undefined);
    if (ready.status === 'rejected') throw ready.reason;
    throw new Error('Durable public namespace is not initialized');
  }
  if (object.status === 'rejected') throw object.reason;
  return object.value;
}

async function confirmStoredResponse(bucket: DurableBucket, storageKey: string, size: number, digest: string): Promise<void> {
  const existing = await bucket.get(storageKey);
  if (!existing || existing.size !== size) throw new Error('Invalid durable public response');
  const stored = new Uint8Array(await existing.arrayBuffer());
  if (toHex(await crypto.subtle.digest('SHA-256', stored)) !== digest) throw new Error('Invalid durable public response digest');
}
function validResponseIdentity(site: string, operation: string, fence: number): boolean {
  return SAFE_ID_PATTERN.test(site) && SAFE_ID_PATTERN.test(operation) && Number.isSafeInteger(fence) && fence >= 1;
}
function validResponsePayload(digest: string, maxBytes: number, bytes: Uint8Array): boolean {
  return SHA256_PATTERN.test(digest) && Number.isSafeInteger(maxBytes) && maxBytes >= 1 && bytes.byteLength <= maxBytes;
}
function validResponseRequest(site: string, objectKey: string, digest: string, maxBytes: number): boolean {
  return SAFE_ID_PATTERN.test(site) && objectKey.startsWith(`${site}/`) && RESPONSE_KEY_PATTERN.test(objectKey) &&
    SHA256_PATTERN.test(digest) && objectKey.endsWith(`/${digest}`) && Number.isSafeInteger(maxBytes) && maxBytes >= 1;
}

export function createPublicReadViews(read: (key: string, maxBytes: number) => Promise<{ bytes: Uint8Array; etag: string } | null>, prefix: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}\/$/.test(prefix)) throw new Error('Invalid durable public prefix');
  const json = (bytes: Uint8Array): object => JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  const namespaceIdentity = async (): Promise<string | null> => {
    const marker = await read(`${prefix}bootstrap`, 4096);
    if (!marker || marker.bytes.byteLength > 4096) return null;
    const value = json(marker.bytes);
    return readyNamespaceIdentity(value);
  };
  const ready = async () => (await namespaceIdentity()) !== null;
  return {
    namespaceIdentity,
    store: {
      async readAuthority(host: string): Promise<AuthorityRecord | null> {
        if (!await ready()) throw new Error('Durable public namespace is not initialized');
        const result = await read(`${prefix}authority/${encodeURIComponent(host)}`, 2 * 1024 * 1024);
        if (!result) return null;
        if (result.bytes.byteLength > 2 * 1024 * 1024) throw new Error('Invalid durable public authority size');
        const value = json(result.bytes);
        if (!value || typeof value !== 'object' || !validAuthority(value) || value.host !== host) throw new Error('Invalid durable public authority');
        return { value, etag: result.etag };
      },
      async readResponse(site: string, objectKey: string, digest: string, maxBytes: number): Promise<Uint8Array | null> {
        if (!await ready() || !validResponseRequest(site, objectKey, digest, maxBytes)) throw new Error('Invalid durable public response');
        const result = await read(`${prefix}responses/${objectKey}`, maxBytes);
        if (!result) return null;
        if (result.bytes.byteLength > maxBytes) throw new Error('Invalid durable public response size');
        const actual = toHex(await crypto.subtle.digest('SHA-256', new Uint8Array(result.bytes)));
        if (actual !== digest) throw new Error('Invalid durable public response digest');
        return result.bytes;
      },
    },
    fences: {
      async read(site: string): Promise<PublicSiteFenceRecord | null> {
        if (!await ready()) throw new Error('Durable public namespace is not initialized');
        const result = await read(`${prefix}site-fence/${encodeURIComponent(site)}`, 2 * 1024 * 1024);
        if (!result) return null;
        if (result.bytes.byteLength > 2 * 1024 * 1024) throw new Error('Invalid public site fence');
        const value = json(result.bytes);
        if (!value || typeof value !== 'object' || !validSiteFence(value) || value.site !== site) throw new Error('Invalid public site fence');
        return { value, etag: result.etag };
      },
    },
  };
}

export function createDurablePublicStore(bucket: DurableBucket, prefix: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}\/$/.test(prefix)) throw new Error('Invalid durable public prefix');
  const key = (host: string) => `${prefix}authority/${encodeURIComponent(host)}`;
  return {
    async putResponse(site: string, operation: string, fence: number, digest: string, bytes: Uint8Array, maxBytes: number): Promise<string> {
      if (!await namespaceReady(bucket, prefix)) throw new Error('Durable public namespace is not initialized');
      if (!validResponseIdentity(site, operation, fence)) throw new Error('Invalid durable public response identity');
      const objectKey = `${site}/${operation}/${fence}/${digest}`;
      if (!validResponsePayload(digest, maxBytes, bytes)) throw new Error('Invalid durable public response');
      if (!validJsonResponse(bytes)) throw new Error('Invalid durable public response JSON');
      const actual = toHex(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
      if (actual !== digest) throw new Error('Invalid durable public response digest');
      const result = await bucket.put(`${prefix}responses/${objectKey}`, bytes, { onlyIf: { etagDoesNotMatch: '*' } });
      if (result) return objectKey;
      await confirmStoredResponse(bucket, `${prefix}responses/${objectKey}`, bytes.byteLength, digest);
      return objectKey;
    },
    async readResponse(site: string, objectKey: string, digest: string, maxBytes: number): Promise<Uint8Array | null> {
      if (!validResponseRequest(site, objectKey, digest, maxBytes)) throw new Error('Invalid durable public response');
      const object = await readOwnedObject(bucket, prefix, `${prefix}responses/${objectKey}`);
      if (!object) return null;
      if (object.size > maxBytes) throw new Error('Invalid durable public response size');
      const bytes = new Uint8Array(await object.arrayBuffer());
      const actual = toHex(await crypto.subtle.digest('SHA-256', bytes));
      if (actual !== digest) throw new Error('Invalid durable public response digest');
      return bytes;
    },
    async readAuthority(host: string): Promise<AuthorityRecord | null> {
      const object = await readOwnedObject(bucket, prefix, key(host));
      if (!object) return null;
      if (object.size > 2 * 1024 * 1024) throw new Error('Invalid durable public authority size');
      const parsed: object = await object.json();
      if (!parsed || typeof parsed !== 'object' || !validAuthority(parsed) || parsed.host !== host)
        throw new Error('Invalid durable public authority');
      return { value: parsed, etag: object.etag };
    },
    async compareAndSetAuthority(value: DurableAuthority, etag: string | null): Promise<boolean> {
      if (!await namespaceReady(bucket, prefix)) throw new Error('Durable public namespace is not initialized');
      if (!validAuthority(value)) throw new Error('Invalid durable public authority');
      const result = await bucket.put(key(value.host), JSON.stringify(value), {
        onlyIf: etag === null ? { etagDoesNotMatch: '*' } : { etagMatches: etag },
        httpMetadata: { contentType: 'application/json' },
      });
      return result !== null;
    },
  };
}

export async function reservePublicMutation(
  store: ReturnType<typeof createDurablePublicStore>, current: AuthorityRecord, operation: string, kind: 'publish' | 'withdraw', markerSource: string, command: { keyHash: string; claimHash: string } | null = null,
): Promise<AuthorityRecord | null> {
  if ((current.value.intent !== null && !(current.value.intent === 'publish' && kind === 'withdraw')) ||
      current.value.operation === operation || !operation || !markerSource || !Number.isSafeInteger(current.value.fence + 1)) return null;
  const fence = current.value.fence + 1;
  const previousPublication = current.value.intent === 'publish'
    ? { operation: current.value.operation, markerSource: current.value.markerSource, markerFence: current.value.markerFence, command: current.value.command ?? null }
    : null;
  const value: DurableAuthority = { ...current.value, state: kind === 'withdraw' ? 'pending' : current.value.state, intent: kind, previousState: current.value.state === 'pending' ? current.value.previousState : current.value.state, operation, markerSource, command, fence, markerFence: fence, previousPublication, candidate: null, preparation: null };
  if (!await store.compareAndSetAuthority(value, current.etag)) return null;
  const installed = await store.readAuthority(value.host);
  if (!installed || installed.value.intent !== kind || installed.value.operation !== operation ||
      installed.value.fence !== value.fence) return null;
  return installed;
}

export async function takeoverPublicMutation(
  store: ReturnType<typeof createDurablePublicStore>, reservation: AuthorityRecord,
): Promise<AuthorityRecord | null> {
  if (reservation.value.intent === null || !Number.isSafeInteger(reservation.value.fence + 1)) return null;
  const value = { ...reservation.value, fence: reservation.value.fence + 1, candidate: null };
  if (!await store.compareAndSetAuthority(value, reservation.etag)) return null;
  const held = await store.readAuthority(value.host);
  return held?.value.operation === value.operation && held.value.markerSource === value.markerSource &&
    held.value.markerFence === value.markerFence && held.value.fence === value.fence ? held : null;
}

export async function attachPublicGeneration(
  store: ReturnType<typeof createDurablePublicStore>, reservation: AuthorityRecord, candidate: PublicGeneration,
): Promise<AuthorityRecord | null> {
  if (reservation.value.intent === null || reservation.value.candidate !== null || !validGeneration(candidate) || candidate.generationFence !== reservation.value.markerFence ||
      (reservation.value.intent === 'publish' && !['active', 'denied'].includes(candidate.state)) ||
      (reservation.value.intent === 'withdraw' && !['active', 'denied'].includes(candidate.state))) return null;
  const value = { ...reservation.value, candidate };
  if (!await store.compareAndSetAuthority(value, reservation.etag)) return null;
  const attached = await store.readAuthority(value.host);
  if (!attached || attached.value.operation !== value.operation || attached.value.fence !== value.fence ||
      attached.value.candidate === null) return null;
  return attached;
}

function validPreparationTargets(generation: PublicGeneration, targets: string[]): boolean {
  return !(targets.length > 256 || targets.some((target) => !target.startsWith('/v1/') || target.length > 4096) || new Set(targets).size !== targets.length || generation.responses.some((response, index) => response.target !== targets[index]));
}
function sameGenerationIdentity(generation: PublicGeneration, prior: PublicGeneration): boolean {
  return generation.revision === prior.revision && generation.generationFence === prior.generationFence &&
    sameJson(Object.entries(generation.capture).sort(), Object.entries(prior.capture).sort()) &&
    generation.tenantSource === prior.tenantSource && generation.policy === prior.policy && generation.contract === prior.contract &&
    generation.state === prior.state && sameJson(generation.origins, prior.origins);
}
function extendsPriorPreparation(generation: PublicGeneration, targets: string[], prior: NonNullable<DurableAuthority['preparation']>): boolean {
  const priorCount = prior.generation.responses.length;
  return sameJson(prior.targets, targets) && sameGenerationIdentity(generation, prior.generation) &&
    generation.responses.length >= priorCount && sameJson(generation.responses.slice(0, priorCount), prior.generation.responses);
}
function validPreparationProgress(generation: PublicGeneration, targets: string[], prior: DurableAuthority['preparation']): boolean {
  if (generation.responses.length > (prior?.generation.responses.length ?? 0) + 1) return false;
  return !prior || extendsPriorPreparation(generation, targets, prior);
}

export async function savePublicPreparation(store: ReturnType<typeof createDurablePublicStore>, reservation: AuthorityRecord, generation: PublicGeneration, targets: string[]): Promise<AuthorityRecord | null> {
  if (reservation.value.intent === null || reservation.value.candidate !== null || !validGeneration(generation) || generation.generationFence !== reservation.value.markerFence ||
      !validPreparationTargets(generation, targets)) return null;
  const prior = reservation.value.preparation;
  if (!validPreparationProgress(generation, targets, prior)) return null;
  const value = { ...reservation.value, preparation: { generation, targets } };
  if (!await store.compareAndSetAuthority(value, reservation.etag)) return null;
  return store.readAuthority(value.host);
}

export async function finishPublicMutation(
  store: ReturnType<typeof createDurablePublicStore>, reservation: AuthorityRecord,
): Promise<boolean> {
  if (reservation.value.intent === null || reservation.value.candidate === null) return false;
  const old: PublicGeneration = { revision: reservation.value.revision, generationFence: reservation.value.generationFence, capture: reservation.value.capture, tenantSource: reservation.value.tenantSource,
    policy: reservation.value.policy, contract: reservation.value.contract, state: 'active',
    origins: reservation.value.origins, responses: reservation.value.responses };
  const rollback = reservation.value.previousState === 'active'
    ? [old, ...reservation.value.rollback.filter((entry) => entry.revision !== old.revision)].slice(0, 2)
    : reservation.value.rollback;
  const value: DurableAuthority = { ...reservation.value, ...reservation.value.candidate, intent: null, previousState: null, previousPublication: null, candidate: null, preparation: null, rollback };
  return store.compareAndSetAuthority(value, reservation.etag);
}

// The caller must first fence the D1 operation against any later commit.
export async function cancelPublicMutation(
  store: ReturnType<typeof createDurablePublicStore>, reservation: AuthorityRecord,
): Promise<boolean> {
  if (reservation.value.intent === null || reservation.value.previousState === null) return false;
  const prior = reservation.value.previousPublication;
  const value: DurableAuthority = prior
    ? { ...reservation.value, state: reservation.value.previousState, intent: 'publish', operation: prior.operation, markerSource: prior.markerSource, markerFence: prior.markerFence, command: prior.command ?? null, previousPublication: null, candidate: null, preparation: null }
    : { ...reservation.value, state: reservation.value.previousState, intent: null, previousState: null, previousPublication: null, candidate: null, preparation: null };
  return store.compareAndSetAuthority(value, reservation.etag);
}

export async function recoverPublicMutation(
  store: ReturnType<typeof createDurablePublicStore>,
  expected: Pick<DurableAuthority, 'host' | 'site' | 'operation' | 'fence' | 'markerSource'>,
): Promise<AuthorityRecord | null> {
  const current = await store.readAuthority(expected.host);
  if (!current || current.value.site !== expected.site ||
      current.value.operation !== expected.operation || current.value.markerSource !== expected.markerSource || current.value.fence !== expected.fence) return null;
  return current;
}

function readyAuthorityTargets(authority: AuthorityRecord, targets: string[]): boolean {
  const expected = new Set(targets);
  if (expected.size !== targets.length || authority.value.responses.length !== expected.size ||
      authority.value.responses.some((response) => !expected.has(response.target))) return false;
  return true;
}


export async function publicHostReady(
  store: Pick<ReturnType<typeof createDurablePublicStore>, 'readAuthority' | 'readResponse'>,
  fences: Pick<ReturnType<typeof createPublicSiteFence>, 'read'>,
  host: string,
  targets: string[],
  verifyIdentity: (authority: DurableAuthority) => Promise<boolean>,
  maxBytes: number,
): Promise<boolean> {
  try {
    const authority = await store.readAuthority(host);
    if (!authority || authority.value.state !== 'active' || authority.value.intent !== null ||
        !await verifyIdentity(authority.value)) return false;
    if (!readyAuthorityTargets(authority, targets)) return false;
    const fence = await fences.read(authority.value.site);
    if (!fence || fence.value.state !== 'idle' || fence.value.retirement !== null || fence.value.intents.length !== 0 || !fence.value.hosts.includes(host)) return false;
    for (const response of authority.value.responses) {
      if (response.digest === null && response.objectKey === null) continue;
      if (!response.digest || !response.objectKey || !fence.value.pins.includes(response.objectKey) ||
          !await store.readResponse(authority.value.site, response.objectKey, response.digest, maxBytes)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function publicHostRetired(
  store: Pick<ReturnType<typeof createDurablePublicStore>, 'readAuthority'>,
  fences: Pick<ReturnType<typeof createPublicSiteFence>, 'read'>,
  host: string,
  verifyIdentity: (authority: DurableAuthority) => Promise<boolean>,
): Promise<boolean> {
  try {
    const authority = await store.readAuthority(host);
    if (!authority || authority.value.state !== 'denied' || authority.value.intent !== null ||
        !await verifyIdentity(authority.value)) return false;
    const fence = await fences.read(authority.value.site);
    return !!fence && fence.value.state === 'idle' && fence.value.intents.length === 0 && fence.value.pins.length === 0 &&
      fence.value.retirement !== null && fence.value.hosts.includes(host);
  } catch {
    return false;
  }
}

export type PublicSiteFence = {
  format: 1;
  site: string;
  fence: number;
  state: 'held' | 'idle';
  operation: string;
  owner: string;
  hosts: string[];
  pins: string[];
  hostPins: Record<string, string[]>;
  intents: PublicSiteIntent[];
  retirement: { operation: string; markerSource: string } | null;
  gcCursor: string | null;
  gcPlan: string[] | null;
  gcDone: boolean;
  kind: 'writer' | 'gc';
};
export type PublicSiteIntent = { host: string; operation: string; markerSource: string; markerFence: number; command?: { keyHash: string; claimHash: string } | null };
export type PublicSiteFenceRecord = { value: PublicSiteFence; etag: string };

type FenceLinks = { site: string; knownHosts: unknown[]; knownPins: unknown[] };
type FenceLinkSources = { knownHosts: unknown[]; knownPins: unknown[]; hostPins: Array<[string, unknown]> };
function fenceLinkSources(value: object): FenceLinkSources | null {
  if (!('hosts' in value) || !Array.isArray(value.hosts) || !('pins' in value) || !Array.isArray(value.pins) ||
      !('hostPins' in value) || !isPlainObject(value.hostPins)) return null;
  return { knownHosts: value.hosts, knownPins: value.pins, hostPins: Object.entries(value.hostPins) };
}
function consistentFenceLinks({ knownHosts, knownPins, hostPins }: FenceLinkSources): boolean {
  if (hostPins.some(([host, pins]) => !knownHosts.includes(host) || !Array.isArray(pins))) return false;
  const allPins = new Set(hostPins.flatMap(([, pins]) => Array.isArray(pins) ? pins : []));
  return allPins.size === knownPins.length && knownPins.every((pin: unknown) => allPins.has(pin));
}
function fenceLinks(value: object): FenceLinks | null {
  if (!('site' in value) || typeof value.site !== 'string') return null;
  const site = value.site;
  const sources = fenceLinkSources(value);
  if (!sources || !consistentFenceLinks(sources)) return null;
  return { site, knownHosts: sources.knownHosts, knownPins: sources.knownPins };
}
function validRetirement(retirement: unknown): boolean {
  if (retirement === null) return true;
  if (!retirement || typeof retirement !== 'object') return false;
  return boundedString(Reflect.get(retirement, 'operation'), 1024) && boundedString(Reflect.get(retirement, 'markerSource'), 2048);
}
function validFenceRetirement(value: object): boolean {
  return 'retirement' in value && validRetirement(value.retirement);
}
function validIntentRecord(intent: object): boolean {
  const markerFence: unknown = Reflect.get(intent, 'markerFence');
  return boundedString(Reflect.get(intent, 'operation'), 1024) && boundedString(Reflect.get(intent, 'markerSource'), 2048) &&
    typeof markerFence === 'number' && Number.isSafeInteger(markerFence) && markerFence >= 1 && validCommand(Reflect.get(intent, 'command'));
}
function validSiteIntent(intent: unknown, knownHosts: readonly unknown[], intentHosts: Set<string>): boolean {
  if (!intent || typeof intent !== 'object') return false;
  const host: unknown = Reflect.get(intent, 'host');
  if (typeof host !== 'string' || !knownHosts.includes(host) || intentHosts.has(host) || !validIntentRecord(intent)) return false;
  intentHosts.add(host);
  return true;
}
function validFenceLifecycle(value: object, knownHosts: readonly unknown[]): boolean {
  if (!('intents' in value) || !Array.isArray(value.intents) || value.intents.length > 1024) return false;
  if (!validFenceRetirement(value)) return false;
  const intentHosts = new Set<string>();
  for (const intent of value.intents) {
    if (!validSiteIntent(intent, knownHosts, intentHosts)) return false;
  }
  return true;
}
function validFenceIdentity(value: object): boolean {
  return 'format' in value && value.format === 1 && boundedStringField(value, 'site', 1024) &&
    'fence' in value && isPositiveSafeInt(value.fence) &&
    'state' in value && (value.state === 'held' || value.state === 'idle');
}
function validFenceOwnership(value: object): boolean {
  return boundedStringField(value, 'operation', 1024) && boundedStringField(value, 'owner', 1024);
}
function validFenceHosts(value: object): boolean {
  return 'hosts' in value && Array.isArray(value.hosts) && value.hosts.length <= 1024 && value.hosts.every((host: unknown) => boundedString(host, 253));
}
function validFencePins(value: object, site: string): boolean {
  return 'pins' in value && Array.isArray(value.pins) && value.pins.length <= 4096 && value.pins.every((pin: unknown) => validSitePinKey(pin, site));
}
function validFenceHostPins(value: object, knownPins: readonly unknown[]): boolean {
  if (!('hostPins' in value) || !isPlainObject(value.hostPins)) return false;
  const entries = Object.entries(value.hostPins);
  return entries.length <= 1024 && entries.every(([host, pins]) => boundedString(host, 253) && Array.isArray(pins) && pins.every((pin: unknown) => typeof pin === 'string' && knownPins.includes(pin)));
}
function validFenceCollections(value: object, site: string, knownPins: readonly unknown[]): boolean {
  return validFenceHosts(value) && validFencePins(value, site) && validFenceHostPins(value, knownPins);
}
const validGcCursor = (cursor: unknown) => cursor === null || (typeof cursor === 'string' && cursor.length <= 4096);
const validGcPlan = (plan: unknown, site: string) => plan === null || (Array.isArray(plan) && plan.length <= 32 && plan.every((key: unknown) => validSitePinKey(key, site)));
const validFenceKind = (kind: unknown) => kind === 'writer' || kind === 'gc';
function validFenceGc(value: object, site: string): boolean {
  return 'gcCursor' in value && validGcCursor(value.gcCursor) &&
    'gcPlan' in value && validGcPlan(value.gcPlan, site) &&
    'gcDone' in value && typeof value.gcDone === 'boolean' &&
    'kind' in value && validFenceKind(value.kind);
}
function validSiteFence(value: object): value is PublicSiteFence {
  const links = fenceLinks(value);
  if (!links || !validFenceLifecycle(value, links.knownHosts)) return false;
  return validFenceIdentity(value) && validFenceOwnership(value) && validFenceCollections(value, links.site, links.knownPins) && validFenceGc(value, links.site);
}

function generationReservationReady(record: PublicSiteFenceRecord, generation: PublicGeneration, authority: AuthorityRecord): boolean {
  if (record.value.state !== 'held' || record.value.kind !== 'writer' || record.value.retirement !== null || !validGeneration(generation)) return false;
  if (authority.value.site !== record.value.site || !record.value.hosts.includes(authority.value.host)) return false;
  return true;
}

function generationPinPlan(record: PublicSiteFenceRecord, generation: PublicGeneration, authority: AuthorityRecord): { pins: string[]; hostPins: Record<string, string[]> } | null {
  const retained = [generation, ...authority.value.rollback, ...(authority.value.previousState === 'active' || authority.value.state === 'active' ? [authority.value] : [])];
  const references = retained.flatMap((entry) => entry.responses.flatMap((response) => response.objectKey === null ? [] : [response.objectKey]));
  if (references.some((reference) => !reference.startsWith(`${record.value.site}/`))) return null;
  const hostPins = { ...record.value.hostPins, [authority.value.host]: [...new Set(references)].sort() };
  const pins = uniquePins(hostPins);
  if (pins.length > 4096) return null;
  return { pins, hostPins };
}

function matchingFenceOwner(held: PublicSiteFenceRecord | null, value: PublicSiteFence): PublicSiteFenceRecord | null {
  return held?.value.owner === value.owner && held.value.operation === value.operation && held.value.fence === value.fence ? held : null;
}

function rollbackReservationReady(record: PublicSiteFenceRecord, authority: AuthorityRecord): boolean {
  if (record.value.state !== 'held' || record.value.kind !== 'writer' || authority.value.site !== record.value.site ||
      !record.value.hosts.includes(authority.value.host) || authority.value.intent !== null || authority.value.state !== 'active') return false;
  return true;
}

function sameRollbackResponses(authority: AuthorityRecord, generation: PublicGeneration): boolean {
  const current = new Map(authority.value.responses.map((response) => [response.target, response]));
  if (current.size !== generation.responses.length || generation.responses.some((response) => {
    const other = current.get(response.target);
    return !other || other.digest !== response.digest || other.reason !== response.reason || Boolean(other.private) !== Boolean(response.private);
  })) return false;
  return true;
}

const heldWriter = (record: PublicSiteFenceRecord) => record.value.state === 'held' && record.value.kind === 'writer';
const staleEtag = (actual: { etag: string } | null, etag: string) => !actual || actual.etag !== etag;
const hasIntent = (record: PublicSiteFenceRecord, intent: PublicSiteIntent) => record.value.intents.some((item) => sameJson(item, intent));
const uniquePins = (hostPins: Record<string, string[]>) => [...new Set(Object.values(hostPins).flat())].sort();
const authorityMatchesIntent = (authority: AuthorityRecord, intent: PublicSiteIntent) =>
  authority.value.operation === intent.operation && authority.value.markerSource === intent.markerSource && authority.value.markerFence === intent.markerFence;
const heldFenceOwner = (held: PublicSiteFenceRecord | null, value: PublicSiteFence) => held?.value.state === 'held' ? matchingFenceOwner(held, value) : null;

function nextAcquireFence(current: PublicSiteFenceRecord | null, kind: 'writer' | 'gc'): number | null {
  if (current?.value.state === 'held') return null;
  const fence = (current?.value.fence ?? 0) + 1;
  if (!Number.isSafeInteger(fence)) return null;
  if (kind === 'gc' && current?.value.intents.length) return null;
  return fence;
}
const emptyFenceState = () => ({ hosts: [], pins: [], hostPins: {}, intents: [], retirement: null });
const inheritedFenceState = (current: PublicSiteFence | undefined): Pick<PublicSiteFence, 'hosts' | 'pins' | 'hostPins' | 'intents' | 'retirement'> => {
  const { hosts, pins, hostPins, intents, retirement } = current ?? emptyFenceState();
  return { hosts, pins, hostPins, intents, retirement };
};
function acquiredFenceValue(site: string, fence: number, operation: string, owner: string, kind: 'writer' | 'gc', current: PublicSiteFence | undefined): PublicSiteFence {
  return { format: 1, site, fence, state: 'held', operation, owner, kind, ...inheritedFenceState(current), gcCursor: null, gcPlan: null, gcDone: false };
}
const heldAcquisition = (held: PublicSiteFenceRecord | null, owner: string, fence: number, kind: 'writer' | 'gc') =>
  held?.value.state === 'held' && held.value.owner === owner && held.value.fence === fence && held.value.kind === kind ? held : null;
function intentRegistrable(record: PublicSiteFenceRecord, intent: PublicSiteIntent): boolean {
  return heldWriter(record) && record.value.retirement === null && record.value.hosts.includes(intent.host) && intent.operation === record.value.operation;
}
function priorSupersedesIntent(prior: AuthorityRecord | undefined, record: PublicSiteFenceRecord, intent: PublicSiteIntent, current: PublicSiteIntent): prior is AuthorityRecord {
  return !!prior && prior.value.site === record.value.site && prior.value.host === intent.host && prior.value.intent === 'publish' &&
    authorityMatchesIntent(prior, current) && !(intent.markerFence <= prior.value.fence);
}
function intentSettleable(record: PublicSiteFenceRecord, intent: PublicSiteIntent, authority: AuthorityRecord): boolean {
  return heldWriter(record) && authority.value.site === record.value.site && authority.value.host === intent.host &&
    authorityMatchesIntent(authority, intent) && authority.value.intent === null && hasIntent(record, intent);
}
function cancellableAuthority(record: PublicSiteFenceRecord, intent: PublicSiteIntent, authority: AuthorityRecord): boolean {
  if (authority.value.host !== intent.host || authority.value.fence < intent.markerFence) return false;
  if (authority.value.site !== record.value.site && !(authority.value.state === 'denied' && authority.value.intent === null)) return false;
  return authority.value.intent === null || (authority.value.intent === 'publish' && authority.value.markerFence < intent.markerFence);
}
function intentCancellable(record: PublicSiteFenceRecord, intent: PublicSiteIntent, authority: AuthorityRecord): boolean {
  return heldWriter(record) && cancellableAuthority(record, intent, authority) && hasIntent(record, intent);
}
const objectFenceMatches = (record: PublicSiteFenceRecord, objectKey: string) => Number(objectKey.split('/')[2]) === record.value.fence;

type HeadObject = (objectKey: string) => Promise<object | null>;
async function registrableResponsesPresent(record: PublicSiteFenceRecord, generation: PublicGeneration, head: HeadObject): Promise<boolean> {
  for (const response of generation.responses) {
    const objectKey = response.objectKey;
    if (!objectKey || record.value.pins.includes(objectKey)) continue;
    if (!objectFenceMatches(record, objectKey) || !await head(objectKey)) return false;
  }
  return true;
}
async function pinnedResponsesPresent(record: PublicSiteFenceRecord, generation: PublicGeneration, head: HeadObject): Promise<boolean> {
  for (const response of generation.responses) {
    if (!response.objectKey) continue;
    if (!record.value.pins.includes(response.objectKey) || !await head(response.objectKey)) return false;
  }
  return true;
}
function hostRetirable(record: PublicSiteFenceRecord, host: string, prior: { value: Pick<DurableAuthority, 'host' | 'site' | 'fence' | 'state' | 'intent'> }, next: AuthorityRecord): boolean {
  if (!heldWriter(record) || prior.value.site !== record.value.site || prior.value.host !== host || next.value.host !== host) return false;
  if (next.value.site === record.value.site || next.value.fence <= prior.value.fence || !record.value.hosts.includes(host)) return false;
  return retirablePriorState(prior.value);
}
const retirablePriorState = (prior: Pick<DurableAuthority, 'state' | 'intent'>) =>
  prior.state === 'denied' || (prior.state === 'pending' && prior.intent === 'withdraw');
function retiredReferenceKeys(next: DurableAuthority): string[] {
  return [next, ...next.rollback, ...(next.candidate ? [next.candidate] : []), ...(next.preparation ? [next.preparation.generation] : [])]
    .flatMap((generation) => generation.responses.flatMap((response) => response.objectKey ? [response.objectKey] : []));
}
const matchesExpectedGeneration = (generation: PublicGeneration, expected: Pick<PublicGeneration, 'tenantSource' | 'policy' | 'contract'>) =>
  generation.tenantSource === expected.tenantSource && generation.policy === expected.policy && generation.contract === expected.contract;
function validGcObjectParts(parts: string[], site: string): boolean {
  return parts.length === 4 && parts[0] === site && SAFE_ID_PATTERN.test(parts[1] ?? '') && SHA256_PATTERN.test(parts[3] ?? '');
}
function gcCandidate(objectKey: string, record: PublicSiteFence, pins: Set<string>): boolean {
  const parts = objectKey.split('/');
  const objectFence = Number(parts[2]);
  return validGcObjectParts(parts, record.site) && Number.isSafeInteger(objectFence) && objectFence > 0 && objectFence < record.fence && !pins.has(objectKey);
}

export function createPublicSiteFence(bucket: DurableBucket, prefix: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}\/$/.test(prefix)) throw new Error('Invalid durable public prefix');
  const key = (site: string) => `${prefix}site-fence/${encodeURIComponent(site)}`;
  const read = async (site: string): Promise<PublicSiteFenceRecord | null> => {
    const object = await bucket.get(key(site));
    if (!object) return null;
    if (object.size > 2 * 1024 * 1024) throw new Error('Invalid public site fence');
    const value: object = await object.json();
    if (!value || typeof value !== 'object' || !validSiteFence(value) || value.site !== site) throw new Error('Invalid public site fence');
    return { value, etag: object.etag };
  };
  const put = async (value: PublicSiteFence, etag: string | null): Promise<boolean> => {
    if (!validSiteFence(value)) throw new Error('Invalid public site fence');
    return (await bucket.put(key(value.site), JSON.stringify(value), { onlyIf: etag === null ? { etagDoesNotMatch: '*' } : { etagMatches: etag } })) !== null;
  };
  const replace = async (value: PublicSiteFence, etag: string): Promise<PublicSiteFenceRecord | null> => {
    if (!await put(value, etag)) return null;
    return read(value.site);
  };
  const authorityKey = (host: string) => `${prefix}authority/${encodeURIComponent(host)}`;
  const headResponse: HeadObject = (objectKey) => bucket.head(`${prefix}responses/${objectKey}`);
  const replaceAuthorityIntent = async (record: PublicSiteFenceRecord, intent: PublicSiteIntent, authority: AuthorityRecord, mode: 'settle' | 'cancel'): Promise<PublicSiteFenceRecord | null> => {
    const actual = await bucket.get(authorityKey(intent.host));
    if (staleEtag(actual, authority.etag)) return null;
    if (mode === 'settle') {
      const value = { ...record.value, intents: record.value.intents.filter((item) => item.host !== intent.host) };
      return replace(value, record.etag);
    }
    const restored = authority.value.intent === 'publish' ? [{ host: intent.host, operation: authority.value.operation, markerSource: authority.value.markerSource, markerFence: authority.value.markerFence, command: authority.value.command ?? null }] : [];
    const value = { ...record.value, intents: [...record.value.intents.filter((item) => item.host !== intent.host), ...restored] };
    return replace(value, record.etag);
  };
  return {
    read,
    async acquire(site: string, operation: string, owner: string, kind: 'writer' | 'gc'): Promise<PublicSiteFenceRecord | null> {
      if (!await namespaceReady(bucket, prefix)) throw new Error('Durable public namespace is not initialized');
      const current = await read(site);
      const fence = nextAcquireFence(current, kind);
      if (fence === null) return null;
      const value = acquiredFenceValue(site, fence, operation, owner, kind, current?.value);
      if (!await put(value, current?.etag ?? null)) return null;
      return heldAcquisition(await read(site), owner, fence, kind);
    },
    async registerHosts(record: PublicSiteFenceRecord, hosts: string[]): Promise<PublicSiteFenceRecord | null> {
      if (record.value.state !== 'held' || record.value.kind !== 'writer') return null;
      const combined = [...new Set([...record.value.hosts, ...hosts])].sort();
      if (combined.length > 1024) return null;
      const value = { ...record.value, hosts: combined };
      if (!await put(value, record.etag)) return null;
      const held = await read(value.site);
      return matchingFenceOwner(held, value);
    },
    async sealRetirement(record: PublicSiteFenceRecord, proof: { operation: string; markerSource: string }): Promise<PublicSiteFenceRecord | null> {
      if (record.value.state !== 'held' || record.value.kind !== 'writer' || record.value.operation !== proof.operation || !proof.markerSource ||
          record.value.intents.length || record.value.pins.length) return null;
      const value = { ...record.value, retirement: proof };
      return replace(value, record.etag);
    },
    async clearRetirement(record: PublicSiteFenceRecord): Promise<PublicSiteFenceRecord | null> {
      if (record.value.state !== 'held' || record.value.kind !== 'writer' || !record.value.retirement || record.value.operation === record.value.retirement.operation) return null;
      const value = { ...record.value, retirement: null };
      return replace(value, record.etag);
    },
    async registerIntent(record: PublicSiteFenceRecord, intent: PublicSiteIntent, prior?: AuthorityRecord): Promise<PublicSiteFenceRecord | null> {
      if (!intentRegistrable(record, intent)) return null;
      const current = record.value.intents.find((item) => item.host === intent.host);
      if (current && !sameJson(current, intent)) {
        if (!priorSupersedesIntent(prior, record, intent, current)) return null;
        const actual = await bucket.get(authorityKey(intent.host));
        if (staleEtag(actual, prior.etag)) return null;
      }
      const value = { ...record.value, intents: [...record.value.intents.filter((item) => item.host !== intent.host), intent] };
      return replace(value, record.etag);
    },
    async settleIntent(record: PublicSiteFenceRecord, intent: PublicSiteIntent, authority: AuthorityRecord): Promise<PublicSiteFenceRecord | null> {
      if (!intentSettleable(record, intent, authority)) return null;
      return replaceAuthorityIntent(record, intent, authority, 'settle');
    },
    // The caller must first prove the unique D1 cancellation cannot later commit.
    async cancelIntent(record: PublicSiteFenceRecord, intent: PublicSiteIntent, authority: AuthorityRecord): Promise<PublicSiteFenceRecord | null> {
      if (!intentCancellable(record, intent, authority)) return null;
      return replaceAuthorityIntent(record, intent, authority, 'cancel');
    },
    async registerGeneration(record: PublicSiteFenceRecord, generation: PublicGeneration, authority: AuthorityRecord): Promise<PublicSiteFenceRecord | null> {
      if (!generationReservationReady(record, generation, authority)) return null;
      const actual = await bucket.get(authorityKey(authority.value.host));
      if (staleEtag(actual, authority.etag)) return null;
      if (!await registrableResponsesPresent(record, generation, headResponse)) return null;
      const plan = generationPinPlan(record, generation, authority);
      if (!plan) return null;
      const { pins, hostPins } = plan;
      const value = { ...record.value, pins, hostPins };
      if (!await put(value, record.etag)) return null;
      const held = await read(value.site);
      return matchingFenceOwner(held, value);
    },
    async retireHost(record: PublicSiteFenceRecord, host: string, prior: { value: Pick<DurableAuthority, 'host' | 'site' | 'fence' | 'state' | 'intent'> }, next: AuthorityRecord): Promise<PublicSiteFenceRecord | null> {
      if (!hostRetirable(record, host, prior, next)) return null;
      if (retiredReferenceKeys(next.value).some((reference) => reference.startsWith(`${record.value.site}/`))) return null;
      const actual = await bucket.get(authorityKey(host));
      if (staleEtag(actual, next.etag)) return null;
      const hostPins = { ...record.value.hostPins };
      delete hostPins[host];
      const value = { ...record.value, hostPins, pins: uniquePins(hostPins) };
      return replace(value, record.etag);
    },
    async revalidateRollback(record: PublicSiteFenceRecord, authority: AuthorityRecord, revision: string, expected: Pick<PublicGeneration, 'tenantSource' | 'policy' | 'contract'>, guard: (generation: PublicGeneration) => Promise<boolean>): Promise<PublicGeneration | null> {
      if (!rollbackReservationReady(record, authority)) return null;
      const actual = await bucket.get(authorityKey(authority.value.host));
      if (staleEtag(actual, authority.etag)) return null;
      const generation = authority.value.rollback.find((item) => item.revision === revision);
      if (!generation || !matchesExpectedGeneration(generation, expected) || !await guard(generation)) return null;
      if (!sameRollbackResponses(authority, generation)) return null;
      if (!await pinnedResponsesPresent(record, generation, headResponse)) return null;
      return await guard(generation) ? { ...generation, revision: authority.value.revision, generationFence: authority.value.generationFence, capture: authority.value.capture } : null;
    },
    async takeover(record: PublicSiteFenceRecord, owner: string): Promise<PublicSiteFenceRecord | null> {
      if (record.value.state !== 'held' || !owner || owner === record.value.owner || !Number.isSafeInteger(record.value.fence + 1)) return null;
      const value = { ...record.value, owner, fence: record.value.fence + 1 };
      if (!await put(value, record.etag)) return null;
      return heldFenceOwner(await read(value.site), value);
    },
    async replaceWriter(record: PublicSiteFenceRecord, operation: string, owner: string): Promise<PublicSiteFenceRecord | null> {
      if (!heldWriter(record) || !operation || !owner ||
          operation === record.value.operation || !Number.isSafeInteger(record.value.fence + 1)) return null;
      const value = { ...record.value, operation, owner, fence: record.value.fence + 1 };
      if (!await put(value, record.etag)) return null;
      return heldFenceOwner(await read(value.site), value);
    },
    async planGcPage(record: PublicSiteFenceRecord): Promise<PublicSiteFenceRecord | null> {
      if (record.value.state !== 'held' || record.value.kind !== 'gc' || record.value.gcPlan !== null || record.value.gcDone) return null;
      const root = `${prefix}responses/${record.value.site}/`;
      const page = await bucket.list({ prefix: root, cursor: record.value.gcCursor ?? undefined, limit: 32 });
      const pins = new Set(record.value.pins);
      const plan = page.objects.map((entry) => entry.key.slice(`${prefix}responses/`.length)).filter((objectKey) => gcCandidate(objectKey, record.value, pins));
      const value = { ...record.value, gcPlan: plan, gcCursor: page.truncated ? page.cursor : null, gcDone: !page.truncated };
      return replace(value, record.etag);
    },
    async applyGcPage(record: PublicSiteFenceRecord): Promise<PublicSiteFenceRecord | null> {
      if (record.value.state !== 'held' || record.value.kind !== 'gc' || record.value.gcPlan === null) return null;
      for (const objectKey of record.value.gcPlan) await bucket.delete(`${prefix}responses/${objectKey}`);
      const value = { ...record.value, gcPlan: null };
      return replace(value, record.etag);
    },
    async release(record: PublicSiteFenceRecord): Promise<boolean> {
      if (record.value.state !== 'held' || (record.value.kind === 'gc' && (record.value.gcPlan !== null || !record.value.gcDone))) return false;
      return put({ ...record.value, state: 'idle' }, record.etag);
    },
  };
}
