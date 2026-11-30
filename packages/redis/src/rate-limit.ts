import type { RateLimitHit, RateLimitStore } from 'exisjs/middleware'
import {
  DEFAULT_PREFIX,
  runScript,
  type RedisClientLike,
  type RedisStoreOptions,
} from './client'
import { INCREMENT_SCRIPT, PEEK_SCRIPT } from './scripts'

/**
 * Counts rate-limit hits in Redis, so every instance enforces one limit.
 * Fixed windows: the first hit starts a window of `windowMs`, and the count
 * resets when it ends. Each hit is one atomic script (INCR, then PEXPIRE on
 * a new key).
 *
 * Keys: `<prefix>rl:<key>`
 *
 * @example
 * ```ts
 * app.use(rateLimit({ max: 100, windowMs: 60_000, store: new RedisRateLimitStore(redis) }))
 * ```
 */
export class RedisRateLimitStore implements RateLimitStore {
  private readonly prefix: string

  constructor(
    private readonly client: RedisClientLike,
    options: RedisStoreOptions = {}
  ) {
    this.prefix = `${options.prefix ?? DEFAULT_PREFIX}rl:`
  }

  async increment(key: string, windowMs: number): Promise<RateLimitHit> {
    const window = Math.max(1, Math.ceil(windowMs))
    const reply = (await runScript(
      this.client,
      INCREMENT_SCRIPT,
      [this.prefix + key],
      [window]
    )) as [number | string, number | string]
    return toHit(reply)
  }

  async get(key: string): Promise<RateLimitHit | undefined> {
    const reply = (await runScript(
      this.client,
      PEEK_SCRIPT,
      [this.prefix + key],
      []
    )) as [number | string, number | string] | null
    // No key, or one without a window (never written by increment)
    if (!reply || Number(reply[1]) <= 0) return undefined
    return toHit(reply)
  }

  async reset(key: string): Promise<void> {
    await this.client.del(this.prefix + key)
  }
}

function toHit(reply: [number | string, number | string]): RateLimitHit {
  const ttl = Math.max(0, Number(reply[1]))
  return { count: Number(reply[0]), resetTime: Date.now() + ttl }
}
