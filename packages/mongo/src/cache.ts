import type { Collection, Db } from 'mongodb'
import type { CacheStore } from 'exisjs/middleware'
import {
  EXPIRES_FIELD,
  collectionFor,
  decode,
  encode,
  notExpired,
  nowPlus,
  once,
  retryOnDuplicate,
  ttlIndex,
  type MongoStoreBaseOptions,
} from './shared'

export interface MongoCacheStoreOptions extends MongoStoreBaseOptions {
  /** Collection name. Default `<prefix>cache` */
  collection?: string
  /** TTL when `set` gets none, in milliseconds. Default 5 minutes */
  ttlMs?: number
}

interface CacheDoc {
  _id: string
  value: string
  expiresAt: Date
}

/**
 * The `@Cacheable` cache, shared by every instance, so a `@CacheEvict` on
 * one instance reaches them all. Values are saved as JSON text: cache only
 * JSON-safe data (a `Date` comes back as a string). A document holds at
 * most 16 MB.
 *
 * @example exis.config.ts
 * ```ts
 * export default defineConfig({ cache: { store: new MongoCacheStore(db) } })
 * ```
 */
export class MongoCacheStore implements CacheStore {
  readonly collection: Collection<CacheDoc>
  private readonly defaultTtlMs: number
  private readonly autoIndex: boolean
  private readonly indexes: () => Promise<void>

  constructor(db: Db, options: MongoCacheStoreOptions = {}) {
    this.collection = collectionFor<CacheDoc>(db, options, 'cache')
    this.defaultTtlMs = options.ttlMs ?? 300_000
    this.autoIndex = options.autoIndex ?? true
    this.indexes = once(async () => {
      await ttlIndex(this.collection)
    })
  }

  /** Creates the TTL index that deletes expired entries. Safe to call again. */
  ensureIndexes(): Promise<void> {
    return this.indexes()
  }

  private async ready(): Promise<void> {
    if (this.autoIndex) await this.indexes()
  }

  async get(key: string): Promise<unknown> {
    await this.ready()
    const doc = await this.collection.findOne({ _id: key, ...notExpired })
    return doc ? decode(doc.value) : undefined
  }

  async set(
    key: string,
    value: unknown,
    ttlMs = this.defaultTtlMs
  ): Promise<void> {
    // undefined (or anything JSON cannot hold) means "not cached"
    const text = encode(value)
    if (text === undefined) return this.delete(key)
    await this.ready()
    await retryOnDuplicate(() =>
      this.collection.updateOne(
        { _id: key },
        [
          {
            $set: {
              value: { $literal: text },
              [EXPIRES_FIELD]: nowPlus(ttlMs),
            },
          },
        ],
        { upsert: true }
      )
    )
  }

  async delete(key: string): Promise<void> {
    await this.ready()
    await this.collection.deleteOne({ _id: key })
  }
}
