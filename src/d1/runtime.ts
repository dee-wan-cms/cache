import type { CacheStore } from '../core/types';

export interface D1CacheRuntime { store: CacheStore; generation: string; databaseId: string; readsEnabled: boolean; readModels: readonly string[]; coordinatorIdentity: object; coordinatorName: string; regionalIdentity?: string }
const runtimes = new WeakMap<object, D1CacheRuntime>();
export const d1CacheRuntime = (database: object): D1CacheRuntime | undefined => runtimes.get(database);

export const registerD1CacheRuntime = (database: object, runtime: D1CacheRuntime): void => { runtimes.set(database, runtime); };
