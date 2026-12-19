export interface BoundedSettledFulfilled<T, R> { index: number; item: T; value: R }
export interface BoundedSettledRejected<T> { index: number; item: T; reason: unknown }
export interface BoundedSettledSummary<T, R> {
  fulfilled: Array<BoundedSettledFulfilled<T, R>>; rejected: Array<BoundedSettledRejected<T>>; timedOutCount: number;
}
export interface RunBoundedSettledOptions { deadlineMs?: number; nowMs?: () => number }
const TIMEOUT_SENTINEL = Symbol("BOUNDED_SETTLED_TIMEOUT");
const normConc = (c: number, n: number) => Math.max(1, Math.min(Number.isFinite(c) ? Math.floor(c) : 1, n));
export async function runBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0, aborted = false;
  await Promise.all(
    Array.from({ length: normConc(concurrency, items.length) }, async () => {
      while (!aborted && cursor < items.length) {
        const idx = cursor++;
        try { results[idx] = await fn(items[idx]!, idx); }
        catch (err) { aborted = true; throw err; }
      }
    }),
  );
  return results;
}
async function raceWithRemaining<R>(work: () => Promise<R>, remainingMs: number): Promise<R | typeof TIMEOUT_SENTINEL> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const p = Promise.resolve().then(work);
  p.catch((err: unknown) => {
    console.warn("[cloud:concurrency] background task rejected after deadline:", err instanceof Error ? err.message : String(err));
  });
  try {
    return await Promise.race<R | typeof TIMEOUT_SENTINEL>([p, new Promise((r) => { timer = setTimeout(() => r(TIMEOUT_SENTINEL), remainingMs); })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
export async function runBoundedSettled<T, R>(
  items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>, opts?: RunBoundedSettledOptions,
): Promise<BoundedSettledSummary<T, R>> {
  const fulfilled: Array<BoundedSettledFulfilled<T, R>> = [], rejected: Array<BoundedSettledRejected<T>> = [];
  let timedOutCount = 0;
  if (items.length === 0) return { fulfilled, rejected, timedOutCount };
  const nowFn = opts?.nowMs ?? Date.now, rawDeadline = opts?.deadlineMs;
  const deadline = rawDeadline === undefined || !Number.isFinite(rawDeadline) ? undefined : rawDeadline > 1e12 ? rawDeadline : nowFn() + rawDeadline;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: normConc(concurrency, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++, item = items[idx]!, rem = deadline !== undefined ? deadline - nowFn() : undefined;
        if (rem !== undefined && rem <= 0) { timedOutCount++; continue; }
        try {
          const outcome = rem !== undefined ? await raceWithRemaining(() => fn(item, idx), rem) : await fn(item, idx);
          if (outcome === TIMEOUT_SENTINEL) timedOutCount++;
          else fulfilled.push({ index: idx, item, value: outcome });
        } catch (reason) { rejected.push({ index: idx, item, reason }); }
      }
    }),
  );
  fulfilled.sort((a, b) => a.index - b.index);
  rejected.sort((a, b) => a.index - b.index);
  return { fulfilled, rejected, timedOutCount };
}