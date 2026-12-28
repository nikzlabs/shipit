/** Vendors can send Retry-After: 0; use the lockout instead of retrying immediately. */
export function retryAfterMs(response: Response, defaultLockoutMs: number): number {
  const secs = Number(response.headers.get("retry-after"));
  return Number.isFinite(secs) && secs > 0 ? secs * 1000 : defaultLockoutMs;
}
