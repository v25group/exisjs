import { TtlCache } from '../utils/ttl-cache'

/**
 * Where `@Cacheable` keeps method results and `@CacheEvict` removes them.
 * The default keeps them in this process. A shared store (Redis, a database)
 * gives every instance the same cache, and an eviction on one instance
 * reaches them all.
 *
 * Values are stored as they are returned. A shared store should save them as
 * JSON, so cache only JSON-safe data: plain objects, arrays, strings, numbers,
 * booleans and `null`. A `Date` comes back as a string and a class instance
 * as a plain object. `undefined` is never stored; it means "not cached".
 *
 * @example Redis (ioredis)
 * ```ts
 * const redisCache: CacheStore = {
 *   async get(key) {
 *     const raw = await redis.get(`cache:${key}`)
 *     return raw === null ? undefined : JSON.parse(raw)
 *   },
 *   async set(key, value, ttlMs) {
 *     await redis.set(`cache:${key}`, JSON.stringify(value), 'PX', ttlMs ?? 300_000)
 *   },
 *   async delete(key) {
 *     await redis.del(`cache:${key}`)
 *   },
 * }
 * ```
 */
export interface CacheStore {
  /** The cached value, or `undefined` when there is none or it expired */
  get(key: string): Promise<unknown>
  /** Stores `value` for `ttlMs` milliseconds (the store's default when omitted) */
  set(key: string, value: unknown, ttlMs?: number): Promise<void>
  delete(key: string): Promise<void>
}

export interface MemoryCacheStoreOptions {
  /** Entries kept at most; the oldest written goes first. Default 50000 */
  maxEntries?: number
}

/** Per-process cache, bounded so distinct keys cannot exhaust memory. */
export class MemoryCacheStore implements CacheStore {
  private entries: TtlCache<unknown>

  constructor(options: MemoryCacheStoreOptions = {}) {
    this.entries = new TtlCache<unknown>(options.maxEntries ?? 50000)
  }

  async get(key: string): Promise<unknown> {
    return this.entries.get(key)
  }

  async set(key: string, value: unknown, ttlMs = 300000): Promise<void> {
    this.entries.set(key, value, ttlMs)
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  /** @internal Synchronous read for the deprecated `methodCache` */
  peek(key: string): unknown {
    return this.entries.get(key)
  }

  /** @internal Synchronous write for the deprecated `methodCache` */
  put(key: string, value: unknown, ttlMs: number): void {
    this.entries.set(key, value, ttlMs)
  }
}

/** @internal The store used until the app configures another one */
export const defaultCacheStore = new MemoryCacheStore()

let current: CacheStore = defaultCacheStore

/**
 * Sets the store `@Cacheable` and `@CacheEvict` use, for the whole process.
 * Usually set with `cache: { store }` in exis.config.ts instead.
 */
export function setCacheStore(store: CacheStore): void {
  current = store
}

export function getCacheStore(): CacheStore {
  return current
}

// Set once a method uses @Cacheable, for the production store warning
let cacheableUsed = false

/** @internal */
export function markCacheableUsed(): void {
  cacheableUsed = true
}

/** @internal Whether @Cacheable methods rely on the in-memory cache */
export function cacheUsesMemoryStore(): boolean {
  return cacheableUsed && current instanceof MemoryCacheStore
}
