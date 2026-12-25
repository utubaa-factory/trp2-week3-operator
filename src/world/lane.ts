type Waiting = { rank: number; start: () => void };

/**
 * One request at a time, the lowest rank first. A run's world does one call at a time, and goes on with a call after we
 * have stopped waiting for it, so sending more at once only puts them in a queue we cannot reorder.
 */
export class Lane {
  private taken = false;
  private readonly waiting: Waiting[] = [];

  /** `gone` is thrown when the signal ends the wait: then the request never left. */
  async run<T>(rank: number, request: () => Promise<T>, signal?: AbortSignal, gone: () => Error = () => new Error('gave up waiting')): Promise<T> {
    if (signal?.aborted) throw gone();
    if (this.taken) await new Promise<void>((start, fail) => {
      const stop = (): void => { this.waiting.splice(this.waiting.indexOf(w), 1); fail(gone()); };
      const w: Waiting = { rank, start: () => { signal?.removeEventListener('abort', stop); start(); } };
      signal?.addEventListener('abort', stop, { once: true });
      this.waiting.push(w);
    });
    this.taken = true;
    try { return await request(); } finally { this.next(); }
  }
  private next(): void {
    const best = this.waiting.reduce<Waiting | undefined>((a, w) => (!a || w.rank < a.rank ? w : a), undefined);
    this.taken = best !== undefined; // handed over directly, so nobody slips in between
    if (!best) return;
    this.waiting.splice(this.waiting.indexOf(best), 1);
    best.start();
  }
}
