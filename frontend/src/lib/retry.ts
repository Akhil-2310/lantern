/** Retry an async call: FHE results take a few seconds to be computed by the coprocessor after a tx. */
export async function withRetry<T>(fn: () => Promise<T>, onWait?: (attempt: number) => void, attempts = 12): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (/rejected|denied/i.test(String((e as Error)?.message))) throw e;
      onWait?.(i + 1);
      await new Promise((r) => setTimeout(r, Math.min(2000 + i * 1500, 8000)));
    }
  }
  throw last;
}
