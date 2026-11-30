import type { Collection, Db, Document } from 'mongodb'

/** Collection name prefix used when none is given */
export const DEFAULT_PREFIX = 'exis_'

/** Options every store accepts */
export interface MongoStoreBaseOptions {
  /** Prefix for the default collection names. Default `exis_` */
  prefix?: string
  /**
   * Create the store's indexes on first use (idempotent `createIndex`).
   * Set false when indexes are managed by migrations; then call
   * `ensureIndexes()` yourself once. Default true
   */
  autoIndex?: boolean
}

// Expiry documents carry a Date that the TTL index (expireAfterSeconds: 0)
// deletes once passed. The TTL monitor runs about once a minute, so every
// read also checks the date itself.
export const EXPIRES_FIELD = 'expiresAt'

export function ttlIndex(collection: Collection<any>): Promise<string> {
  return collection.createIndex(
    { [EXPIRES_FIELD]: 1 },
    { expireAfterSeconds: 0, name: 'exis_ttl' }
  )
}

/** Runs `create` once; a failure is not cached, so the next call retries */
export function once(create: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | undefined
  return () =>
    (pending ??= create().catch((err) => {
      pending = undefined
      throw err
    }))
}

export function collectionFor<T extends Document>(
  db: Db,
  options: MongoStoreBaseOptions & { collection?: string },
  suffix: string
): Collection<T> {
  return db.collection<T>(
    options.collection ?? `${options.prefix ?? DEFAULT_PREFIX}${suffix}`
  )
}

export function isDuplicateKey(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    ((err as { code?: unknown }).code === 11000 ||
      (err as { code?: unknown }).code === 11001)
  )
}

/**
 * Two concurrent upserts on one new `_id` can both try to insert; one gets
 * a duplicate key error. The document exists by then, so a retry updates it.
 */
export async function retryOnDuplicate<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (!isDuplicateKey(err) || attempt >= 4) throw err
    }
  }
}

/** `$$NOW + ms`, evaluated on the server so instances agree on the time */
export function nowPlus(ms: number): Document {
  return { $add: ['$$NOW', Math.max(0, Math.floor(ms))] }
}

/** Matches a document whose expiry is still in the future (server time) */
export const notExpired: Document = {
  $expr: { $gt: [`$${EXPIRES_FIELD}`, '$$NOW'] },
}

/** Matches a missing document or one whose expiry has passed (server time) */
export const expired: Document = {
  $not: [{ $gt: [`$${EXPIRES_FIELD}`, '$$NOW'] }],
}

/**
 * Values are saved as JSON text: the same round trip the store contracts
 * describe (a Date comes back as a string), and no BSON limits on field
 * names such as `$` or `.` inside user data.
 */
export function encode(value: unknown): string | undefined {
  return JSON.stringify(value) as string | undefined
}

export function decode(text: unknown): unknown {
  return typeof text === 'string' ? JSON.parse(text) : undefined
}
