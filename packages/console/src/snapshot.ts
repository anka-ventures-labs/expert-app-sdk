export interface SharedSnapshotCache {
  getOrLoad<T>(key: string, load: () => Promise<T>): Promise<T>;
  invalidate(key?: string): void;
}

/**
 * In-flight coalescing + TTL snapshot cache for Mission Control endpoints
 * (default 60s, matching Moon's shared snapshot contract). Failed promises
 * are evicted immediately so callers never get stuck on a cached error.
 */
export function createSharedSnapshotCache(ttlMs: number = 60_000): SharedSnapshotCache {
  const entries = new Map<string, { expiresAt: number; value: Promise<unknown> }>();

  return {
    async getOrLoad<T>(key: string, load: () => Promise<T>): Promise<T> {
      const now = Date.now();
      const existing = entries.get(key);
      if (existing && existing.expiresAt > now) {
        return existing.value as Promise<T>;
      }
      const entry = { expiresAt: now + ttlMs, value: load() };
      entries.set(key, entry);
      try {
        return await (entry.value as Promise<T>);
      } catch (error) {
        if (entries.get(key) === entry) entries.delete(key);
        throw error;
      }
    },
    invalidate(key?: string) {
      if (key === undefined) {
        entries.clear();
      } else {
        entries.delete(key);
      }
    },
  };
}
