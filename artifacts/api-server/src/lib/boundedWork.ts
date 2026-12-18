type SemaphoreWaiter = {
  signal?: AbortSignal;
  resolve: (acquired: boolean) => void;
};

export class Semaphore {
  private available: number;
  private limit: number;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("Semaphore limit must be a positive integer");
    }
    this.limit = limit;
    this.available = limit;
  }

  /** Adjust the concurrency limit at runtime, preserving currently-used permits. */
  setConcurrency(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("Semaphore limit must be a positive integer");
    }
    const used = this.limit - this.available;
    this.limit = limit;
    this.available = Math.max(0, limit - used);
  }

  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.available > 0) {
      this.available--;
      return Promise.resolve(true);
    }

    return new Promise(resolve => {
      let waiter: SemaphoreWaiter;
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        waiter.resolve(false);
      };

      waiter = {
        signal,
        resolve: acquired => {
          signal?.removeEventListener("abort", onAbort);
          resolve(acquired);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal?.aborted) {
        next.resolve(false);
        continue;
      }
      next.resolve(true);
      return;
    }
    this.available = Math.min(this.limit, this.available + 1);
  }
}

export async function runBoundedWorkers<T>(
  items: readonly T[],
  workerLimit: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<unknown[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(items.length, Math.floor(workerLimit) || 1));
  let nextIndex = 0;
  const errors: unknown[] = [];

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (!shouldStop()) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await worker(items[index], index);
      } catch (error) {
        errors.push(error);
      }
    }
  }));

  return errors;
}
