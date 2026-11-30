import type { IdempotencyRecord, IdempotencyStore } from 'exisjs/middleware'
import crypto from 'node:crypto'
import {
  DEFAULT_PREFIX,
  runScript,
  setSucceeded,
  type RedisClientLike,
  type RedisStoreOptions,
} from './client'
import { RELEASE_SCRIPT } from './scripts'

export interface RedisIdempotencyStoreOptions extends RedisStoreOptions {
  /**
   * How long a record is kept when `idempotent()` passes no TTL, in ms.
   * Default 86400000 (24 hours)
   */
  defaultTtlMs?: number
}

// A Buffer body is saved as base64, since JSON would turn it into an object
interface StoredRecord extends Omit<IdempotencyRecord, 'body'> {
  body: any
  bodyEncoding?: 'base64'
}

/**
 * Keeps idempotent responses in Redis, so a repeated `Idempotency-Key`
 * gets the first response from any instance. `claim` is `SET NX PX`, so of
 * two copies of a request sent to two instances at once, only one runs.
 *
 * Keys: `<prefix>idem:<key>` (the stored response) and
 * `<prefix>idem-claim:<key>` (held while the first request runs).
 *
 * @example
 * ```ts
 * app.post('/payments', idempotent({ store: new RedisIdempotencyStore(redis) }), pay)
 * ```
 */
export class RedisIdempotencyStore implements IdempotencyStore {
  private readonly recordPrefix: string
  private readonly claimPrefix: string
  private readonly defaultTtlMs: number
  // Token of each claim this instance holds, so release() never deletes a
  // claim that expired and was taken by another instance meanwhile
  private readonly tokens = new Map<string, string>()

  constructor(
    private readonly client: RedisClientLike,
    options: RedisIdempotencyStoreOptions = {}
  ) {
    const prefix = options.prefix ?? DEFAULT_PREFIX
    this.recordPrefix = `${prefix}idem:`
    this.claimPrefix = `${prefix}idem-claim:`
    this.defaultTtlMs = options.defaultTtlMs ?? 86_400_000
  }

  async get(key: string): Promise<IdempotencyRecord | null> {
    const raw = await this.client.get(this.recordPrefix + key)
    if (raw === null || raw === undefined) return null
    const { bodyEncoding, ...stored } = JSON.parse(raw) as StoredRecord
    if (bodyEncoding === 'base64') {
      stored.body = Buffer.from(stored.body as string, 'base64')
    }
    return stored
  }

  async set(
    key: string,
    data: IdempotencyRecord,
    ttlMs = this.defaultTtlMs
  ): Promise<void> {
    const stored: StoredRecord = Buffer.isBuffer(data.body)
      ? { ...data, body: data.body.toString('base64'), bodyEncoding: 'base64' }
      : data
    await this.client.set(
      this.recordPrefix + key,
      JSON.stringify(stored),
      'PX',
      Math.max(1, Math.ceil(ttlMs))
    )
  }

  async claim(key: string, ttlMs: number): Promise<boolean> {
    const token = crypto.randomUUID()
    const reply = await this.client.set(
      this.claimPrefix + key,
      token,
      'PX',
      Math.max(1, Math.ceil(ttlMs)),
      'NX'
    )
    if (!setSucceeded(reply)) return false
    this.tokens.set(key, token)
    return true
  }

  async release(key: string): Promise<void> {
    const token = this.tokens.get(key)
    this.tokens.delete(key)
    if (token === undefined) {
      await this.client.del(this.claimPrefix + key)
      return
    }
    await runScript(
      this.client,
      RELEASE_SCRIPT,
      [this.claimPrefix + key],
      [token]
    )
  }
}
