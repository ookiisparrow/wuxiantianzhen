export interface BoundedSettledFulfilled<T, R> {
  index: number;
  item: T;
  value: R;
}

export interface BoundedSettledRejected<T> {
  index: number;
  item: T;
  reason: unknown;
}

export interface BoundedSettledSummary<T, R> {
  fulfilled: Array<BoundedSettledFulfilled<T, R>>;
  rejected: Array<BoundedSettledRejected<T>>;
  timedOutCount: number;
}

export interface RunBoundedSettledOptions {
  /** Cutoff: values > 1e12 are absolute UTC ms; values <= 1e12 are relative ms from invocation start. */
  deadlineMs?: number;
  nowMs?: () => number;
}

const TIMEOUT_SENTINEL = Symbol("BOUNDED_SETTLED_TIMEOUT");

function normalizeConcurrency(concurrency: number, itemCount: number): number {
  return Math.max(1, Math.min(Number.isFinite(concurrency) ? Math.floor(concurrency) : 1, itemCount));
}

/** Runs async `fn` over `items` with bounded workers, preserving order and aborting dispatch on first rejection. */
export async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  let aborted = false;

  await Promise.all(
    Array.from({ length: normalizeConcurrency(concurrency, items.length) }, async () => {
      while (!aborted && cursor < items.length) {
        const idx = cursor++;
        try {
          results[idx] = await fn(items[idx]!, idx);
        } catch (err) {
          aborted = true;
          throw err;
        }
      }
    }),
  );
  return results;
}

async function raceWithRemaining<R>(work: () => Promise<R>, remainingMs: number): Promise<R | typeof TIMEOUT_SENTINEL> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const workPromise = Promise.resolve().then(work);
  workPromise.catch(() => {});
  try {
    return await Promise.race<R | typeof TIMEOUT_SENTINEL>([
      workPromise,
      new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Runs async `fn` over `items` with bounded concurrency, isolating per-item rejections and optional deadline. */
export async function runBoundedSettled<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  opts?: RunBoundedSettledOptions,
): Promise<BoundedSettledSummary<T, R>> {
  const fulfilled: Array<BoundedSettledFulfilled<T, R>> = [];
  const rejected: Array<BoundedSettledRejected<T>> = [];
  let timedOutCount = 0;
  if (items.length === 0) return { fulfilled, rejected, timedOutCount };

  const nowFn = opts?.nowMs ?? Date.now;
  const rawDeadline = opts?.deadlineMs;
  const deadline =
    rawDeadline === undefined || !Number.isFinite(rawDeadline)
      ? undefined
      : rawDeadline > 1_000_000_000_000
        ? rawDeadline
        : nowFn() + rawDeadline;
  let cursor = 0;

  await Promise.all(
    Array.from({ length: normalizeConcurrency(concurrency, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        const item = items[idx]!;
        const remainingMs = deadline !== undefined ? deadline - nowFn() : undefined;
        if (remainingMs !== undefined && remainingMs <= 0) {
          timedOutCount++;
          continue;
        }
        try {
          const outcome =
            remainingMs !== undefined
              ? await raceWithRemaining(() => fn(item, idx), remainingMs)
              : await fn(item, idx);
          if (outcome === TIMEOUT_SENTINEL) timedOutCount++;
          else fulfilled.push({ index: idx, item, value: outcome });
        } catch (reason) {
          rejected.push({ index: idx, item, reason });
        }
      }
    }),
  );

  fulfilled.sort((a, b) => a.index - b.index);
  rejected.sort((a, b) => a.index - b.index);
  return { fulfilled, rejected, timedOutCount };
}
