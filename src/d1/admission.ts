const PROBE_MS = 250;
const PROBE_LIMIT = 12;

export interface AdmissionHolder {
  unanswered: number;
  released: boolean;
  ask: () => void;
  release: () => void;
}

export interface AdmissionWaiter {
  ticket: number;
  woken: boolean;
  wake: () => void;
}

export interface AdmissionQueue {
  waiters: Set<AdmissionWaiter>;
  holders: () => Iterable<AdmissionHolder>;
  probedAt?: number;
}

// workerd drops every continuation of a cancelled or ended request, so its `finally` cannot free what it
// holds. The holder therefore answers questions from its own request context, and only that context can
// answer. A live holder answers however long its query takes; a dead one never does.
export function holdAdmission(onRelease: () => void): AdmissionHolder {
  const holder: AdmissionHolder = {
    unanswered: 0,
    released: false,
    ask: () => undefined,
    release: () => {
      if (holder.released) return;
      holder.released = true;
      onRelease();
    },
  };
  const answer = async () => {
    while (!holder.released) {
      await new Promise<void>((resolve) => { holder.ask = resolve; });
      holder.unanswered = 0;
    }
  };
  void answer();
  return holder;
}

export function wakeAdmissionQueue(queue: AdmissionQueue): void {
  for (const waiter of queue.waiters) {
    waiter.woken = true;
    waiter.wake();
  }
}

export const hasEarlierWaiter = (queue: AdmissionQueue, ticket: number): boolean =>
  [...queue.waiters].some((waiter) => waiter.ticket < ticket);

// Silence is counted in unanswered questions, not in elapsed time: a CPU-bound turn delays the question and
// the answer alike, so it never makes a live request look dead. All waiters share one count and one pace, so
// it survives waiters that give up and does not run faster when many wait.
function probeHolders(queue: AdmissionQueue): void {
  const now = Date.now();
  const elapsed = now - (queue.probedAt ?? -Infinity);
  if (elapsed >= 0 && elapsed < PROBE_MS) return;
  queue.probedAt = now;
  // A clock that steps back restarts the pace. It neither stops the questions nor counts as silence.
  if (elapsed < 0) return;
  for (const holder of [...queue.holders()]) {
    if (holder.unanswered >= PROBE_LIMIT) holder.release();
    else {
      holder.unanswered++;
      holder.ask();
    }
  }
}

function probeAdmissionQueue(queue: AdmissionQueue): () => void {
  let unresumed = new Set<() => void>();
  const dropUnresumedWaiters = () => {
    const woken = [...queue.waiters].filter((waiter) => waiter.woken);
    const dropped = woken.filter((waiter) => unresumed.has(waiter.wake));
    unresumed = new Set(woken.map((waiter) => waiter.wake));
    for (const waiter of dropped) queue.waiters.delete(waiter);
    if (dropped.length) wakeAdmissionQueue(queue);
  };
  const probe = () => {
    probeHolders(queue);
    dropUnresumedWaiters();
    timer = setTimeout(probe, PROBE_MS);
  };
  let timer = setTimeout(probe, 0);
  return () => clearTimeout(timer);
}

// A waiter claims from its own continuation: a slot handed to a request that already ended would stay
// taken. It keeps its place while its wake-up crosses request contexts, or the releasing request would
// claim again first every time. Losing the place is harmless: a live waiter takes it back on resuming.
export async function queueForAdmission<Admission>(
  queue: AdmissionQueue,
  ticket: number,
  claim: () => Admission | undefined,
  interrupted: Promise<never>,
): Promise<Admission> {
  const waiter: AdmissionWaiter = { ticket, woken: false, wake: () => undefined };
  const stopProbing = probeAdmissionQueue(queue);
  try {
    for (;;) {
      const resumed = new Promise<void>((resolve) => { waiter.wake = resolve; });
      waiter.woken = false;
      queue.waiters.add(waiter);
      await Promise.race([resumed, interrupted]);
      const admission = claim();
      if (admission !== undefined) return admission;
    }
  } finally {
    stopProbing();
    queue.waiters.delete(waiter);
    wakeAdmissionQueue(queue);
  }
}
