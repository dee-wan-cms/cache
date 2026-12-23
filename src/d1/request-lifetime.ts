import { AsyncLocalStorage } from 'node:async_hooks';

export type WaitUntil = (task: Promise<unknown>) => void;
const requestWaitUntil = new AsyncLocalStorage<WaitUntil | undefined>();

export const currentWaitUntil = (): WaitUntil | undefined => requestWaitUntil.getStore();

export const runWithWaitUntil = <T>(waitUntil: WaitUntil | undefined, operation: () => T): T => requestWaitUntil.run(waitUntil, operation);

export function runWithRequestLifetime<T>(context: unknown, operation: () => T): T {
  const waitUntil: unknown = context && typeof context === 'object' ? Reflect.get(context, 'waitUntil') : undefined;
  if (typeof waitUntil !== 'function') return operation();
  return runWithWaitUntil((task) => { Reflect.apply(waitUntil, context, [task]); }, operation);
}

// workerd drops every continuation of a cancelled request. A cached read may own a fill lock or a turn that
// other requests wait for, and a write owns a fence that stops caching. `waitUntil` lets them finish and give it back.
export function finishDespiteCancel<T>(work: Promise<T>): Promise<T> {
  try { currentWaitUntil()?.(work.then(() => undefined, () => undefined)); }
  catch { /* The work continues for as long as its request does. */ }
  return work;
}
