import {
  DEFAULT_PREFIX,
  type RedisClientLike,
  type RedisStoreOptions,
} from './client'
import { RedisRateLimitStore } from './rate-limit'
import {
  RedisIdempotencyStore,
  type RedisIdempotencyStoreOptions,
} from './idempotency'
import { RedisCronLock, type RedisCronLockOptions } from './cron-lock'
import { RedisCacheStore, type RedisCacheStoreOptions } from './cache'

export {
  DEFAULT_PREFIX,
  type RedisArg,
  type RedisClientLike,
  type RedisStoreOptions,
} from './client'
export { RedisRateLimitStore } from './rate-limit'
export {
  RedisIdempotencyStore,
  type RedisIdempotencyStoreOptions,
} from './idempotency'
export { RedisCronLock, type RedisCronLockOptions } from './cron-lock'
export { RedisCacheStore, type RedisCacheStoreOptions } from './cache'

export interface RedisStoresOptions extends RedisStoreOptions {
  /** Options for the idempotency store (its `prefix` is the shared one) */
  idempotency?: Omit<RedisIdempotencyStoreOptions, 'prefix'>
  /** Options for the cron lock (its `prefix` is the shared one) */
  cronLock?: Omit<RedisCronLockOptions, 'prefix'>
  /** Options for the cache store (its `prefix` is the shared one) */
  cache?: Omit<RedisCacheStoreOptions, 'prefix'>
}

export interface RedisStores {
  rateLimit: RedisRateLimitStore
  idempotency: RedisIdempotencyStore
  cronLock: RedisCronLock
  cache: RedisCacheStore
}

/**
 * All four stores on one client, with one key prefix (default `exis:`).
 *
 * @example
 * ```ts
 * import Redis from 'ioredis'
 * import { redisStores } from '@exisjs/redis'
 *
 * export const stores = redisStores(new Redis(process.env.REDIS_URL!))
 *
 * app.use(rateLimit({ max: 100, store: stores.rateLimit }))
 * app.cron.lock = stores.cronLock
 * // exis.config.ts: cache: { store: stores.cache }
 * // routes: idempotent({ store: stores.idempotency })
 * ```
 */
export function redisStores(
  client: RedisClientLike,
  options: RedisStoresOptions = {}
): RedisStores {
  const prefix = options.prefix ?? DEFAULT_PREFIX
  return {
    rateLimit: new RedisRateLimitStore(client, { prefix }),
    idempotency: new RedisIdempotencyStore(client, {
      ...options.idempotency,
      prefix,
    }),
    cronLock: new RedisCronLock(client, { ...options.cronLock, prefix }),
    cache: new RedisCacheStore(client, { ...options.cache, prefix }),
  }
}
