/** One operation at a time per key, in call order. Each queue has its own keys. */
export function createKeyedQueue(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    // The stored tail never rejects, so awaiting it cannot fail.
    const previous = tails.get(key) ?? Promise.resolve();
    const next = (async () => {
      await previous;
      return fn();
    })();
    const tail = next.catch(() => undefined);
    tails.set(key, tail);
    void (async () => {
      await tail;
      if (tails.get(key) === tail) tails.delete(key);
    })();
    return next;
  };
}
