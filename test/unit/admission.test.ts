import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { holdAdmission, queueForAdmission, wakeAdmissionQueue, type AdmissionHolder, type AdmissionQueue } from '../../src/d1/admission';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function gateHeldBy(hold: (onRelease: () => void) => AdmissionHolder) {
  const holders = new Set<AdmissionHolder>();
  const queue: AdmissionQueue = { waiters: new Set(), holders: () => holders };
  const holder = hold(() => { holders.delete(holder); wakeAdmissionQueue(queue); });
  holders.add(holder);
  let ticket = 0;
  const wait = (patience: number) => queueForAdmission(
    queue,
    ticket++,
    () => holders.size === 0 ? 'admitted' : undefined,
    new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('gave up')), patience); }),
  ).catch((error: Error) => error.message);
  return { holder, wait };
}

const deadHolder = (onRelease: () => void): AdmissionHolder => ({ ...holdAdmission(onRelease), ask: () => undefined, release() { this.released = true; onRelease(); } });

it('releases a dead holder although every waiter gives up before the silence limit', async () => {
  const { holder, wait } = gateHeldBy(deadHolder);
  for (let count = 0; count < 4; count++) {
    const waiting = wait(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    if (count < 3) expect(await waiting).toBe('gave up');
  }
  expect(holder.released).toBe(true);
});

it.each([1, 10])('gives a silent holder the same time with %i waiters probing', async (waiters) => {
  const { holder, wait } = gateHeldBy(deadHolder);
  const waiting: Promise<string>[] = [];
  for (let count = 0; count < waiters; count++) {
    waiting.push(wait(30_000));
    await vi.advanceTimersByTimeAsync(20);
  }
  await vi.advanceTimersByTimeAsync(2_900 - waiters * 20);
  expect(holder.released).toBe(false);
  await vi.advanceTimersByTimeAsync(700);
  expect(holder.released).toBe(true);
  expect(await Promise.all(waiting)).toEqual(waiting.map(() => 'admitted'));
});

it('never releases an answering holder however many waiters probe it', async () => {
  const { holder, wait } = gateHeldBy(holdAdmission);
  const waiting = Array.from({ length: 10 }, () => wait(20_000));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(holder.released).toBe(false);
  expect(await Promise.all(waiting)).toEqual(waiting.map(() => 'gave up'));
});

it('still releases a dead holder after the clock steps back', async () => {
  const { holder, wait } = gateHeldBy(deadHolder);
  const waiting = wait(30_000);
  await vi.advanceTimersByTimeAsync(500);
  vi.setSystemTime(Date.now() - 60_000);
  await vi.advanceTimersByTimeAsync(3_500);
  expect(holder.released).toBe(true);
  expect(await waiting).toBe('admitted');
});

it('counts no silence when the clock steps back', async () => {
  const { holder, wait } = gateHeldBy(deadHolder);
  const waiting = wait(5_000);
  await vi.advanceTimersByTimeAsync(500);
  for (let count = 0; count < 15; count++) {
    vi.setSystemTime(Date.now() - 60_000);
    await vi.advanceTimersByTimeAsync(250);
  }
  expect(holder.released).toBe(false);
  await vi.advanceTimersByTimeAsync(1_250);
  expect(await waiting).toBe('gave up');
});
