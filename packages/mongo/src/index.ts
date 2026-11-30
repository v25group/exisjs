import type { Db } from 'mongodb'
import {
  MongoRateLimitStore,
  type MongoRateLimitStoreOptions,
} from './rate-limit'
import {
  MongoIdempotencyStore,
  type MongoIdempotencyStoreOptions,
} from './idempotency'
import { MongoCronLock, type MongoCronLockOptions } from './cron-lock'
import { MongoCacheStore, type MongoCacheStoreOptions } from './cache'
import { DEFAULT_PREFIX, type MongoStoreBaseOptions } from './shared'

export {
  MongoRateLimitStore,
  MongoIdempotencyStore,
  MongoCronLock,
  MongoCacheStore,
  DEFAULT_PREFIX,
}
export type {
  MongoRateLimitStoreOptions,
  MongoIdempotencyStoreOptions,
  MongoCronLockOptions,
  MongoCacheStoreOptions,
  MongoStoreBaseOptions,
}

export interface MongoStoresOptions extends MongoStoreBaseOptions {
  rateLimit?: Omit<MongoRateLimitStoreOptions, keyof MongoStoreBaseOptions>
  idempotency?: Omit<MongoIdempotencyStoreOptions, keyof MongoStoreBaseOptions>
  cronLock?: Omit<MongoCronLockOptions, keyof MongoStoreBaseOptions>
  cache?: Omit<MongoCacheStoreOptions, keyof MongoStoreBaseOptions>
}

export interface MongoStores {
  rateLimit: MongoRateLimitStore
  idempotency: MongoIdempotencyStore
  cronLock: MongoCronLock
  cache: MongoCacheStore
  /** Creates every store's indexes now (idempotent). Useful at start or in a migration. */
  ensureIndexes(): Promise<void>
}

/**
 * All four stores on one database, with collections named `<prefix>…`
 * (default `exis_`). With Mongoose, pass `mongoose.connection.db` after
 * `mongoose.connect()`.
 *
 * @example
 * ```ts
 * const stores = mongoStores(client.db('app'))
 * app.use(rateLimit({ max: 100, store: stores.rateLimit }))
 * app.post('/payments', idempotent({ store: stores.idempotency }), pay)
 * app.cron.lock = stores.cronLock
 * // exis.config.ts: cache: { store: stores.cache }
 * ```
 */
export function mongoStores(
  db: Db,
  options: MongoStoresOptions = {}
): MongoStores {
  const base: MongoStoreBaseOptions = {
    prefix: options.prefix ?? DEFAULT_PREFIX,
    autoIndex: options.autoIndex,
  }
  const rateLimit = new MongoRateLimitStore(db, {
    ...options.rateLimit,
    ...base,
  })
  const idempotency = new MongoIdempotencyStore(db, {
    ...options.idempotency,
    ...base,
  })
  const cronLock = new MongoCronLock(db, { ...options.cronLock, ...base })
  const cache = new MongoCacheStore(db, { ...options.cache, ...base })
  return {
    rateLimit,
    idempotency,
    cronLock,
    cache,
    async ensureIndexes() {
      await Promise.all([
        rateLimit.ensureIndexes(),
        idempotency.ensureIndexes(),
        cronLock.ensureIndexes(),
        cache.ensureIndexes(),
      ])
    },
  }
}
