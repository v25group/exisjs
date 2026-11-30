import crypto from 'node:crypto'
import type { CronLock } from 'exisjs/cron'
import {
  DEFAULT_PREFIX,
  runScript,
  setSucceeded,
  type RedisClientLike,
  type RedisStoreOptions,
} from './client'
import { HOLD_SCRIPT, RELEASE_SCRIPT } from './scripts'

export interface RedisCronLockOptions extends RedisStoreOptions {
  /**
   * Keeps a lock for at least this long after it was acquired, in ms, even
   * when it is released sooner. Rarely needed: ExisJS locks each tick and
   * does not release the lock after a run. Default 0.
   */
  minHoldMs?: number
}

/**
 * A lock for `app.cron.lock`, so one instance runs each scheduled job.
 * `acquire` is `SET NX PX` with a random token, and `release` deletes the
 * key only while it still holds that token, so an instance whose lock
 * expired mid-run never frees another instance's lock.
 *
 * Keys: `<prefix>cron:<job name>`
 *
 * @example
 * ```ts
 * app.cron.lock = new RedisCronLock(redis)
 * ```
 */
export class RedisCronLock implements CronLock {
  private readonly prefix: string
  private readonly minHoldMs: number
  private readonly held = new Map<string, { token: string; at: number }>()

  constructor(
    private readonly client: RedisClientLike,
    options: RedisCronLockOptions = {}
  ) {
    this.prefix = `${options.prefix ?? DEFAULT_PREFIX}cron:`
    this.minHoldMs = Math.max(0, options.minHoldMs ?? 0)
  }

  async acquire(jobName: string, ttlMs: number): Promise<boolean> {
    const token = crypto.randomUUID()
    const at = Date.now()
    const reply = await this.client.set(
      this.prefix + jobName,
      token,
      'PX',
      Math.max(1, Math.ceil(ttlMs)),
      'NX'
    )
    if (!setSucceeded(reply)) return false
    this.held.set(jobName, { token, at })
    return true
  }

  async release(jobName: string): Promise<void> {
    const lock = this.held.get(jobName)
    if (!lock) return
    this.held.delete(jobName)
    const key = this.prefix + jobName
    const keepMs = Math.ceil(lock.at + this.minHoldMs - Date.now())
    if (keepMs > 0) {
      await runScript(this.client, HOLD_SCRIPT, [key], [lock.token, keepMs])
    } else {
      await runScript(this.client, RELEASE_SCRIPT, [key], [lock.token])
    }
  }
}
