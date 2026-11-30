import type { CacheStore } from 'exisjs/middleware'
import {
  DEFAULT_PREFIX,
  type RedisClientLike,
  type RedisStoreOptions,
} from './client'

export interface RedisCacheStoreOptions extends RedisStoreOptions {
  /**
   * How long a value is kept when `set` gets no TTL, in ms. Default 300000
   * (5 minutes, like the in-memory store)
   */
  defaultTtlMs?: number
}

/**
 * Keeps `@Cacheable` results in Redis, so every instance shares one cache
 * and `@CacheEvict` on one instance clears it for all. Values are saved as
 * JSON: a cached `null` comes back as `null`, a miss as `undefined`.
 *
 * Keys: `<prefix>cache:<key>`
 *
 * @example exis.config.ts
 * ```ts
 * export default defineConfig({ cache: { store: new RedisCacheStore(redis) } })
 * ```
 */
export class RedisCacheStore implements CacheStore {
  private readonly prefix: string
  private readonly defaultTtlMs: number

  constructor(
    private readonly client: RedisClientLike,
    options: RedisCacheStoreOptions = {}
  ) {
    this.prefix = `${options.prefix ?? DEFAULT_PREFIX}cache:`
    this.defaultTtlMs = options.defaultTtlMs ?? 300_000
  }

  async get(key: string): Promise<unknown> {
    const raw = await this.client.get(this.prefix + key)
    // Redis has no key: a miss. A cached null is the string "null"
    if (raw === null || raw === undefined) return undefined
    return JSON.parse(raw)
  }

  async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    // undefined means "not cached" (JSON.stringify would return undefined)
    if (value === undefined) {
      await this.delete(key)
      return
    }
    await this.client.set(
      this.prefix + key,
      JSON.stringify(value),
      'PX',
      Math.max(1, Math.ceil(ttlMs ?? this.defaultTtlMs))
    )
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.prefix + key)
  }
}
