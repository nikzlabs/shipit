export interface PendingServiceRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ServiceRequestQueue {
  private readonly pending = new Map<string, PendingServiceRequest>();
  private counter = 0;

  enqueue<T = unknown>(
    action: string,
    { timeoutMs, timeoutMessage }: { timeoutMs: number; timeoutMessage: (action: string, timeoutMs: number) => string },
  ): { requestId: string; promise: Promise<T> } {
    const requestId = `svc-${++this.counter}-${Date.now()}`;
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(timeoutMessage(action, timeoutMs)));
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: (value: unknown) => resolve(value as T),
        reject,
        timer,
      });
    });
    return { requestId, promise };
  }

  resolve(requestId: string, result: unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(result);
    return true;
  }

  reject(requestId: string, error: Error): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(error);
    return true;
  }

  cancelAll(reason: string): void {
    const err = new Error(reason);
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}
