import { randomUUID } from 'node:crypto'
import type { Collection, Db } from 'mongodb'
import type { IdempotencyRecord, IdempotencyStore } from 'exisjs/middleware'
import {
  EXPIRES_FIELD,
  collectionFor,
  decode,
  encode,
  expired,
  notExpired,
  nowPlus,
  once,
  retryOnDuplicate,
  ttlIndex,
  type MongoStoreBaseOptions,
} from './shared'

export interface MongoIdempotencyStoreOptions extends MongoStoreBaseOptions {
  /** Collection for stored responses. Default `<prefix>idempotency` */
  collection?: string
  /** Collection for in-progress claims. Default `<prefix>idempotency_claims` */
  claimsCollection?: string
  /** TTL when `set` gets none, in milliseconds. Default 24 hours */
  ttlMs?: number
}

interface RecordDoc {
  _id: string
  value: string
  expiresAt: Date
}

interface ClaimDoc {
  _id: string
  owner: string
  expiresAt: Date
}

/**
 * Stores idempotent responses and the claims that stop two instances from
 * running one request at once.
 *
 * `claim` is one atomic `findOneAndUpdate` (upsert): it takes the key when
 * no claim exists or the old one has expired, and otherwise leaves it with
 * its holder. An expired claim can be taken at once, before MongoDB's TTL
 * monitor (about once a minute) deletes it.
 *
 * @example
 * ```ts
 * const store = new MongoIdempotencyStore(db)
 * app.post('/payments', idempotent({ store }), createPayment)
 * ```
 */
export class MongoIdempotencyStore implements IdempotencyStore {
  readonly collection: Collection<RecordDoc>
  readonly claims: Collection<ClaimDoc>
  private readonly defaultTtlMs: number
  private readonly autoIndex: boolean
  private readonly indexes: () => Promise<void>
  // Claims this process holds, so release() only drops its own
  private readonly held = new Map<string, string>()

  constructor(db: Db, options: MongoIdempotencyStoreOptions = {}) {
    this.collection = collectionFor<RecordDoc>(db, options, 'idempotency')
    this.claims = collectionFor<ClaimDoc>(
      db,
      { ...options, collection: options.claimsCollection },
      'idempotency_claims'
    )
    this.defaultTtlMs = options.ttlMs ?? 86_400_000
    this.autoIndex = options.autoIndex ?? true
    this.indexes = once(async () => {
      await Promise.all([ttlIndex(this.collection), ttlIndex(this.claims)])
    })
  }

  /** Creates the TTL indexes for records and claims. Safe to call again. */
  ensureIndexes(): Promise<void> {
    return this.indexes()
  }

  private async ready(): Promise<void> {
    if (this.autoIndex) await this.indexes()
  }

  async get(key: string): Promise<IdempotencyRecord | null> {
    await this.ready()
    const doc = await this.collection.findOne({ _id: key, ...notExpired })
    return doc ? (decode(doc.value) as IdempotencyRecord) : null
  }

  async set(
    key: string,
    data: IdempotencyRecord,
    ttlMs = this.defaultTtlMs
  ): Promise<void> {
    await this.ready()
    await retryOnDuplicate(() =>
      this.collection.updateOne(
        { _id: key },
        [
          {
            $set: {
              value: { $literal: encode(data) },
              [EXPIRES_FIELD]: nowPlus(ttlMs),
            },
          },
        ],
        { upsert: true }
      )
    )
  }

  async claim(key: string, ttlMs: number): Promise<boolean> {
    await this.ready()
    const token = randomUUID()
    const doc = await retryOnDuplicate(() =>
      this.claims.findOneAndUpdate(
        { _id: key },
        [
          {
            $set: {
              owner: { $cond: [expired, { $literal: token }, '$owner'] },
              [EXPIRES_FIELD]: {
                $cond: [expired, nowPlus(ttlMs), `$${EXPIRES_FIELD}`],
              },
            },
          },
        ],
        { upsert: true, returnDocument: 'after' }
      )
    )
    if (doc?.owner !== token) return false
    this.held.set(key, token)
    return true
  }

  async release(key: string): Promise<void> {
    const token = this.held.get(key)
    if (token === undefined) return
    this.held.delete(key)
    await this.claims.deleteOne({ _id: key, owner: token })
  }
}
