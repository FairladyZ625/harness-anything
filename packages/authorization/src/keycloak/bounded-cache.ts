import { createHash } from "node:crypto";

interface CacheEntry<V> {
  readonly value: V;
  readonly expiresAt: number;
}

export interface BoundedTtlCacheOptions {
  readonly max: number;
  readonly defaultTtlMs: number;
}

/**
 * Instance-scoped bounded LRU + TTL cache.
 * Every entry carries an explicit expiry timestamp and eviction enforces a hard capacity ceiling.
 */
export class BoundedTtlCache<K, V> {
  readonly #max: number;
  readonly #defaultTtlMs: number;
  readonly #entries = new Map<K, CacheEntry<V>>();

  constructor(options: BoundedTtlCacheOptions) {
    if (!Number.isInteger(options.max) || options.max < 1)
      throw new RangeError("BoundedTtlCache max must be a positive integer.");
    if (!Number.isFinite(options.defaultTtlMs) || options.defaultTtlMs <= 0)
      throw new RangeError("BoundedTtlCache defaultTtlMs must be a positive finite number.");
    this.#max = options.max;
    this.#defaultTtlMs = options.defaultTtlMs;
  }

  get size(): number {
    return this.#entries.size;
  }

  get max(): number {
    return this.#max;
  }

  get(key: K, now = Date.now()): V | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now) {
      this.#entries.delete(key);
      return undefined;
    }
    // Refresh insertion order for true LRU eviction.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(
    key: K,
    value: V,
    options: { readonly ttlMs?: number; readonly expiresAt?: number; readonly now?: number } = {},
  ): void {
    const now = options.now ?? Date.now();
    const expiresAt =
      options.expiresAt !== undefined
        ? Math.min(options.expiresAt, now + (options.ttlMs ?? this.#defaultTtlMs))
        : now + (options.ttlMs ?? this.#defaultTtlMs);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      this.#entries.delete(key);
      return;
    }
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt });
    this.#evictOverflow(now);
  }

  delete(key: K): boolean {
    return this.#entries.delete(key);
  }

  deleteMatching(predicate: (key: K, value: V) => boolean): number {
    let removed = 0;
    for (const [key, entry] of this.#entries) {
      if (predicate(key, entry.value)) {
        this.#entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.#entries.clear();
  }

  #evictOverflow(now: number): void {
    if (this.#entries.size <= this.#max) return;
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(key);
      if (this.#entries.size <= this.#max) return;
    }
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }
}

/** Hashes opaque/bearer tokens before using them as cache keys so raw JWTs never sit in heap Maps. */
export function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
