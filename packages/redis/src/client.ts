import crypto from 'node:crypto'

/** Arguments after the keys of an `EVAL`; Redis receives them as strings */
export type RedisArg = string | number

/**
 * The Redis commands the stores use. An `ioredis` client (`Redis` or
 * `Cluster`) fits as is. For `node-redis`, wrap the client:
 *
 * @example node-redis
 * ```ts
 * import { createClient } from 'redis'
 * import type { RedisClientLike } from '@exisjs/redis'
 *
 * const client = await createClient({ url: process.env.REDIS_URL }).connect()
 * const split = (n: number, args: RedisArg[]) => ({
 *   keys: args.slice(0, n).map(String),
 *   arguments: args.slice(n).map(String),
 * })
 * export const redis: RedisClientLike = {
 *   eval: (script, n, ...args) => client.eval(script, split(n, args)),
 *   evalsha: (sha, n, ...args) => client.evalSha(sha, split(n, args)),
 *   get: (key) => client.get(key),
 *   set: (key, value, _px, ttlMs, nx) =>
 *     client.set(key, value, { PX: ttlMs, NX: nx === 'NX' }),
 *   del: (key) => client.del(key),
 * }
 * ```
 */
export interface RedisClientLike {
  /** `EVAL script numKeys ...keys ...args` */
  eval(script: string, numKeys: number, ...args: RedisArg[]): Promise<unknown>
  /**
   * `EVALSHA sha1 numKeys ...keys ...args`. Optional: when present, scripts
   * are sent by hash and only re-sent in full after a `NOSCRIPT` error.
   */
  evalsha?(sha1: string, numKeys: number, ...args: RedisArg[]): Promise<unknown>
  /** `GET key`: the value, or `null` when the key does not exist */
  get(key: string): Promise<string | null>
  /**
   * `SET key value PX ttlMs [NX]`. Resolves to `'OK'` when the value was
   * written, and to `null` when `NX` was given and the key already existed.
   */
  set(
    key: string,
    value: string,
    px: 'PX',
    ttlMs: number,
    nx?: 'NX'
  ): Promise<unknown>
  /** `DEL key` */
  del(key: string): Promise<unknown>
}

/** Options shared by every store */
export interface RedisStoreOptions {
  /**
   * Put in front of every key, so several apps can share one Redis database.
   * Default `exis:`
   */
  prefix?: string
}

export const DEFAULT_PREFIX = 'exis:'

const shas = new Map<string, string>()

function sha1(script: string): string {
  let sha = shas.get(script)
  if (!sha) {
    sha = crypto.createHash('sha1').update(script).digest('hex')
    shas.set(script, sha)
  }
  return sha
}

/**
 * Runs a Lua script, by hash when the client has `evalsha`, falling back to
 * `eval` (which also loads the script) when Redis does not know it yet.
 */
export async function runScript(
  client: RedisClientLike,
  script: string,
  keys: string[],
  args: RedisArg[]
): Promise<unknown> {
  if (client.evalsha) {
    try {
      return await client.evalsha(sha1(script), keys.length, ...keys, ...args)
    } catch (err: any) {
      if (!String(err?.message ?? err).includes('NOSCRIPT')) throw err
    }
  }
  return client.eval(script, keys.length, ...keys, ...args)
}

/** Whether a `SET ... NX` reply means the value was written */
export function setSucceeded(reply: unknown): boolean {
  return reply === 'OK'
}
