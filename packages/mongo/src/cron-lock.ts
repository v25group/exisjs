import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { Collection, Db } from 'mongodb'
import type { CronLock } from 'exisjs/cron'
import {
  EXPIRES_FIELD,
  collectionFor,
  expired,
  nowPlus,
  once,
  retryOnDuplicate,
  ttlIndex,
  type MongoStoreBaseOptions,
} from './shared'

export interface MongoCronLockOptions extends MongoStoreBaseOptions {
  /** Collection name. Default `<prefix>cron_locks` */
  collection?: string
  /** Label saved with each lock to show which instance holds it. Default `<hostname>:<pid>` */
  instance?: string
}

interface LockDoc {
  _id: string
  owner: string
  instance: string
  expiresAt: Date
  acquiredAt: Date
}

/**
 * Lets one instance run each cron tick. `acquire` is one atomic
 * `findOneAndUpdate` (upsert) that takes the job's lock when it is free or
 * expired; `release` drops it only if this instance still holds it.
 *
 * @example
 * ```ts
 * app.cron.lock = new MongoCronLock(db)
 * ```
 */
export class MongoCronLock implements CronLock {
  readonly collection: Collection<LockDoc>
  readonly instance: string
  private readonly autoIndex: boolean
  private readonly indexes: () => Promise<void>
  // Lock tokens this process holds, by job
  private readonly held = new Map<string, string>()

  constructor(db: Db, options: MongoCronLockOptions = {}) {
    this.collection = collectionFor<LockDoc>(db, options, 'cron_locks')
    this.instance = options.instance ?? `${hostname()}:${process.pid}`
    this.autoIndex = options.autoIndex ?? true
    this.indexes = once(async () => {
      await ttlIndex(this.collection)
    })
  }

  /** Creates the TTL index that deletes expired locks. Safe to call again. */
  ensureIndexes(): Promise<void> {
    return this.indexes()
  }

  async acquire(jobName: string, ttlMs: number): Promise<boolean> {
    if (this.autoIndex) await this.indexes()
    const token = randomUUID()
    // Every field changes only when the lock is free or expired
    const take = (mine: unknown, theirs: string) => ({
      $cond: [expired, mine, theirs],
    })
    const doc = await retryOnDuplicate(() =>
      this.collection.findOneAndUpdate(
        { _id: jobName },
        [
          {
            $set: {
              owner: take({ $literal: token }, '$owner'),
              instance: take({ $literal: this.instance }, '$instance'),
              acquiredAt: take('$$NOW', '$acquiredAt'),
              [EXPIRES_FIELD]: take(nowPlus(ttlMs), `$${EXPIRES_FIELD}`),
            },
          },
        ],
        { upsert: true, returnDocument: 'after' }
      )
    )
    if (doc?.owner !== token) return false
    this.held.set(jobName, token)
    return true
  }

  async release(jobName: string): Promise<void> {
    const token = this.held.get(jobName)
    if (token === undefined) return
    this.held.delete(jobName)
    await this.collection.deleteOne({ _id: jobName, owner: token })
  }
}
