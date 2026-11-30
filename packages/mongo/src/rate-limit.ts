import type { Collection, Db } from 'mongodb'
import type { RateLimitHit, RateLimitStore } from 'exisjs/middleware'
import {
  EXPIRES_FIELD,
  collectionFor,
  expired,
  notExpired,
  nowPlus,
  once,
  retryOnDuplicate,
  ttlIndex,
  type MongoStoreBaseOptions,
} from './shared'

export interface MongoRateLimitStoreOptions extends MongoStoreBaseOptions {
  /** Collection name. Default `<prefix>rate_limits` */
  collection?: string
}

interface RateLimitDoc {
  _id: string
  count: number
  expiresAt: Date
}

/**
 * Fixed-window hit counter shared by every instance. Each hit is one atomic
 * `findOneAndUpdate` (upsert) that adds one, or starts a new window at 1
 * once the old one has ended. Window ends use the database server's clock.
 *
 * @example
 * ```ts
 * app.use(rateLimit({ max: 100, windowMs: 60_000, store: new MongoRateLimitStore(db) }))
 * ```
 */
export class MongoRateLimitStore implements RateLimitStore {
  readonly collection: Collection<RateLimitDoc>
  private readonly autoIndex: boolean
  private readonly indexes: () => Promise<void>

  constructor(db: Db, options: MongoRateLimitStoreOptions = {}) {
    this.collection = collectionFor<RateLimitDoc>(db, options, 'rate_limits')
    this.autoIndex = options.autoIndex ?? true
    this.indexes = once(async () => {
      await ttlIndex(this.collection)
    })
  }

  /** Creates the TTL index that deletes finished windows. Safe to call again. */
  ensureIndexes(): Promise<void> {
    return this.indexes()
  }

  private async ready(): Promise<void> {
    if (this.autoIndex) await this.indexes()
  }

  async increment(key: string, windowMs: number): Promise<RateLimitHit> {
    await this.ready()
    const doc = await retryOnDuplicate(() =>
      this.collection.findOneAndUpdate(
        { _id: key },
        [
          {
            // Both fields read the old document, so a finished (or new)
            // window restarts at 1 with a fresh end
            $set: {
              count: {
                $cond: [expired, 1, { $add: [{ $ifNull: ['$count', 0] }, 1] }],
              },
              [EXPIRES_FIELD]: {
                $cond: [expired, nowPlus(windowMs), `$${EXPIRES_FIELD}`],
              },
            },
          },
        ],
        { upsert: true, returnDocument: 'after' }
      )
    )
    if (!doc) throw new Error('[exis:mongo] Rate limit upsert returned nothing')
    return { count: doc.count, resetTime: doc.expiresAt.getTime() }
  }

  async get(key: string): Promise<RateLimitHit | undefined> {
    await this.ready()
    const doc = await this.collection.findOne({ _id: key, ...notExpired })
    return doc
      ? { count: doc.count, resetTime: doc.expiresAt.getTime() }
      : undefined
  }

  async reset(key: string): Promise<void> {
    await this.ready()
    await this.collection.deleteOne({ _id: key })
  }
}
