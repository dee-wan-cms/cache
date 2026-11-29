import { d1CacheRuntime } from './runtime';
import { isD1BindingName, type D1CacheProfile } from './profile';
import { createReadResponseLease, type ReadResponseWarmupOptions } from '../response-lease';

export { limitReadResponseLeaseUntil as limitD1ReadLeaseUntil, wrapReadResponseLeaseOrigin as wrapD1ReadLeaseOrigin, forwardReadLease as forwardD1ReadLease } from '../response-lease';

const READ_ACCESS_SECONDS = /^(?:0|[1-9]\d{0,2})$/;

function readAccessSeconds(env: object, profile: D1CacheProfile): number {
  const rawSeconds: unknown = Reflect.get(env, `${profile.envPrefix}_READ_ACCESS_SECONDS`);
  return typeof rawSeconds === 'string' && READ_ACCESS_SECONDS.test(rawSeconds) ? Number(rawSeconds) : 0;
}

function leaseRuntime(value: unknown) {
  return value && typeof value === 'object' ? d1CacheRuntime(value) : undefined;
}

function leaseReady(runtime: ReturnType<typeof leaseRuntime>): boolean {
  return !!runtime?.readsEnabled && !!runtime.regionalIdentity;
}

function leaseIdentities(env: object, profile: D1CacheProfile): unknown[] | null {
  const identities: unknown[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!isD1BindingName(name, profile)) continue;
    const dependency = leaseRuntime(value);
    if (!dependency || !leaseReady(dependency)) return null;
    identities.push([name, dependency.databaseId, dependency.generation, dependency.coordinatorName, dependency.regionalIdentity]);
  }
  identities.sort((a, b) => String(a).localeCompare(String(b)));
  return identities;
}

export function wrapD1ReadResponseLease<Env extends object, Context>(handler: (request: Request, env: Env, context: Context) => Promise<Response>, profile: D1CacheProfile, options?: { warmup?: ReadResponseWarmupOptions }): (request: Request, env: Env, context: Context) => Promise<Response> {
  return createReadResponseLease(handler, (env) => {
    const config = profile.readResponseLease;
    if (!config) return null;
    const seconds = readAccessSeconds(env, profile);
    const release: unknown = Reflect.get(env, config.deploymentEnv);
    const runtime = leaseRuntime(Reflect.get(env, config.databaseBinding));
    if (!isD1BindingName(config.databaseBinding, profile) || typeof release !== 'string' || !release.trim() || !leaseReady(runtime)) return null;
    return { config: options?.warmup ? { ...config, warmup:options.warmup } : config, seconds, identity: () => {
      const identities = leaseIdentities(env, profile);
      return identities ? ['d1-response-lease-v2', profile, release, identities] : null;
    } };
  });
}
