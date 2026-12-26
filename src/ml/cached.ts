/**
 * Cache a lazily created promise, but forget it when it rejects so the next
 * call starts a fresh attempt instead of replaying the same failure until the
 * page is reloaded.
 */
export function cachedRetryable<T>(read: () => Promise<T> | null, write: (value: Promise<T> | null) => void, start: () => Promise<T>): Promise<T> {
  const existing = read();
  if (existing) return existing;
  const pending = start();
  write(pending);
  pending.catch(() => {
    // Only clear this attempt. A newer retry may already be cached.
    if (read() === pending) write(null);
  });
  return pending;
}
