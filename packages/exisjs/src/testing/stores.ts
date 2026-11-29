// Conformance suites for store implementations. A Redis or database store
// passes these to show it behaves like the built-in memory store, including
// under concurrent calls from several instances.
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import type { RateLimitStore } from '../middleware/rate-limit'
import type {
  IdempotencyStore,
  IdempotencyRecord,
} from '../middleware/idempotency'
import type { CronLock } from '../cron/types'
import type { CacheStore } from '../middleware/cache-store'

export interface StoreConformanceOptions<S> {
  /**
   * Returns the store under test. Called once per suite. Every test uses
   * its own random keys, so the store may point at a shared backend.
   */
  create: () => S | Promise<S>
  /** Closes what `create` opened (connections, timers) */
  destroy?: (store: S) => void | Promise<void>
  /**
   * TTL used by the expiry tests, in milliseconds. Each waits a little over
   * twice this long. Raise it for a backend with coarse expiry. Default 100
   */
  ttlMs?: number
  /** Parallel calls in the concurrency tests. Default 20 */
  concurrency?: number
}

export interface StoreConformanceSuites {
  rateLimit?: StoreConformanceOptions<RateLimitStore>
  idempotency?: StoreConformanceOptions<IdempotencyStore>
  cronLock?: StoreConformanceOptions<CronLock>
  cache?: StoreConformanceOptions<CacheStore>
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const uniqueKey = (label: string) =>
  `exis-conformance:${label}:${crypto.randomUUID()}`

// One store per suite, created lazily so a failing `create` fails the test
function useStore<S>(options: StoreConformanceOptions<S>): () => Promise<S> {
  let store: Promise<S> | undefined
  after(async () => {
    if (store && options.destroy) await options.destroy(await store)
  })
  return () => (store ??= Promise.resolve(options.create()))
}

/** Checks a `RateLimitStore`: counting, windows, `get`/`reset` if present, atomic increments. */
export function testRateLimitStore(
  name: string,
  options: StoreConformanceOptions<RateLimitStore>
): void {
  const ttlMs = options.ttlMs ?? 100
  const n = options.concurrency ?? 20

  describe(`RateLimitStore conformance: ${name}`, () => {
    const store = useStore(options)

    it('counts hits in a window and reports when it ends', async () => {
      const s = await store()
      const key = uniqueKey('rl')
      const before = Date.now()
      const first = await s.increment(key, 60_000)
      const second = await s.increment(key, 60_000)
      assert.equal(first.count, 1)
      assert.equal(second.count, 2)
      assert.ok(first.resetTime > before, 'resetTime is in the future')
      assert.ok(
        first.resetTime <= Date.now() + 60_000 + 1000,
        'resetTime is at most one window away'
      )
      assert.ok(
        Math.abs(second.resetTime - first.resetTime) <= 1000,
        'a hit does not move the window'
      )
    })

    it('keeps keys apart', async () => {
      const s = await store()
      const a = uniqueKey('rl')
      const b = uniqueKey('rl')
      await s.increment(a, 60_000)
      await s.increment(a, 60_000)
      assert.equal((await s.increment(b, 60_000)).count, 1)
    })

    it('starts a new window once the old one ends', async () => {
      const s = await store()
      const key = uniqueKey('rl')
      await s.increment(key, ttlMs)
      await s.increment(key, ttlMs)
      await wait(ttlMs * 2 + 50)
      assert.equal((await s.increment(key, ttlMs)).count, 1)
    })

    it('counts concurrent hits exactly once each', async () => {
      const s = await store()
      const key = uniqueKey('rl')
      const hits = await Promise.all(
        Array.from({ length: n }, () => s.increment(key, 60_000))
      )
      const counts = hits.map((h) => h.count).sort((x, y) => x - y)
      assert.deepEqual(
        counts,
        Array.from({ length: n }, (_, i) => i + 1)
      )
    })

    it('get() reads without counting (when implemented)', async (t) => {
      const s = await store()
      if (!s.get) return t.skip('store has no get()')
      const key = uniqueKey('rl')
      assert.equal(await s.get(key), undefined)
      await s.increment(key, 60_000)
      assert.equal((await s.get(key))?.count, 1)
      assert.equal((await s.get(key))?.count, 1)
      assert.equal((await s.increment(key, 60_000)).count, 2)
    })

    it('reset() forgets the key (when implemented)', async (t) => {
      const s = await store()
      if (!s.reset) return t.skip('store has no reset()')
      const key = uniqueKey('rl')
      await s.increment(key, 60_000)
      await s.increment(key, 60_000)
      await s.reset(key)
      assert.equal((await s.increment(key, 60_000)).count, 1)
    })
  })
}

/** Checks an `IdempotencyStore`: records, expiry, and an atomic `claim`/`release`. */
export function testIdempotencyStore(
  name: string,
  options: StoreConformanceOptions<IdempotencyStore>
): void {
  const ttlMs = options.ttlMs ?? 100
  const n = options.concurrency ?? 20
  const record: IdempotencyRecord = {
    statusCode: 201,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: { id: 7, items: ['a', 'b'], paid: true, note: null },
    fingerprint: 'abc123',
  }

  describe(`IdempotencyStore conformance: ${name}`, () => {
    const store = useStore(options)

    it('returns null for an unknown key', async () => {
      const s = await store()
      assert.equal((await s.get(uniqueKey('idem'))) ?? null, null)
    })

    it('returns a stored record unchanged', async () => {
      const s = await store()
      const key = uniqueKey('idem')
      await s.set(key, record, 60_000)
      assert.deepEqual(await s.get(key), record)

      const text = uniqueKey('idem')
      const plain = { statusCode: 200, headers: {}, body: 'a,b\n1,2' }
      await s.set(text, plain, 60_000)
      assert.deepEqual(await s.get(text), plain)
    })

    it('forgets a record after its TTL', async () => {
      const s = await store()
      const key = uniqueKey('idem')
      await s.set(key, record, ttlMs)
      await wait(ttlMs * 2 + 50)
      assert.equal((await s.get(key)) ?? null, null)
    })

    it('implements claim() and release()', async () => {
      const s = await store()
      assert.equal(typeof s.claim, 'function', 'claim() is required')
      assert.equal(typeof s.release, 'function', 'release() is required')
    })

    it('gives a key to the first claim only', async () => {
      const s = await store()
      const key = uniqueKey('idem')
      assert.equal(await s.claim!(key, 60_000), true)
      assert.equal(await s.claim!(key, 60_000), false)
      assert.equal(await s.claim!(uniqueKey('idem'), 60_000), true)
    })

    it('gives exactly one of many concurrent claims', async () => {
      const s = await store()
      const key = uniqueKey('idem')
      const results = await Promise.all(
        Array.from({ length: n }, () => s.claim!(key, 60_000))
      )
      assert.equal(results.filter(Boolean).length, 1)
    })

    it('lets the key be claimed again after release()', async () => {
      const s = await store()
      const key = uniqueKey('idem')
      assert.equal(await s.claim!(key, 60_000), true)
      await s.release!(key)
      assert.equal(await s.claim!(key, 60_000), true)
    })

    it('lets the key be claimed again after the claim expires', async () => {
      const s = await store()
      const key = uniqueKey('idem')
      assert.equal(await s.claim!(key, ttlMs), true)
      await wait(ttlMs * 2 + 50)
      assert.equal(await s.claim!(key, 60_000), true)
    })
  })
}

/** Checks a `CronLock`: one holder at a time, release, expiry. */
export function testCronLock(
  name: string,
  options: StoreConformanceOptions<CronLock>
): void {
  const ttlMs = options.ttlMs ?? 100
  const n = options.concurrency ?? 20

  describe(`CronLock conformance: ${name}`, () => {
    const lock = useStore(options)

    it('lets one caller hold a job until it releases it', async () => {
      const l = await lock()
      const job = uniqueKey('cron')
      assert.equal(await l.acquire(job, 60_000), true)
      assert.equal(await l.acquire(job, 60_000), false)
      assert.equal(await l.acquire(uniqueKey('cron'), 60_000), true)
      await l.release(job)
      assert.equal(await l.acquire(job, 60_000), true)
    })

    it('gives exactly one of many concurrent acquires', async () => {
      const l = await lock()
      const job = uniqueKey('cron')
      const results = await Promise.all(
        Array.from({ length: n }, () => l.acquire(job, 60_000))
      )
      assert.equal(results.filter(Boolean).length, 1)
    })

    it('frees a job after the TTL if never released', async () => {
      const l = await lock()
      const job = uniqueKey('cron')
      assert.equal(await l.acquire(job, ttlMs), true)
      await wait(ttlMs * 2 + 50)
      assert.equal(await l.acquire(job, 60_000), true)
    })

    it('accepts release() of a job it does not hold', async () => {
      const l = await lock()
      await l.release(uniqueKey('cron'))
    })
  })
}

/** Checks a `CacheStore`: JSON-safe round trips, `null` vs missing, expiry, delete. */
export function testCacheStore(
  name: string,
  options: StoreConformanceOptions<CacheStore>
): void {
  const ttlMs = options.ttlMs ?? 100

  describe(`CacheStore conformance: ${name}`, () => {
    const store = useStore(options)

    it('returns undefined for an unknown key', async () => {
      const s = await store()
      assert.equal(await s.get(uniqueKey('cache')), undefined)
    })

    it('round-trips JSON-safe values', async () => {
      const s = await store()
      const values: unknown[] = [
        { id: 1, name: 'Ada', tags: ['x'], nested: { ok: true, none: null } },
        [1, 'two', false],
        'text',
        0,
        42.5,
        false,
        '',
      ]
      for (const value of values) {
        const key = uniqueKey('cache')
        await s.set(key, value, 60_000)
        assert.deepEqual(await s.get(key), value)
      }
    })

    it('keeps a cached null apart from a missing key', async () => {
      const s = await store()
      const key = uniqueKey('cache')
      await s.set(key, null, 60_000)
      assert.equal(await s.get(key), null)
    })

    it('replaces a value on set', async () => {
      const s = await store()
      const key = uniqueKey('cache')
      await s.set(key, { v: 1 }, 60_000)
      await s.set(key, { v: 2 }, 60_000)
      assert.deepEqual(await s.get(key), { v: 2 })
    })

    it('stores without a TTL argument', async () => {
      const s = await store()
      const key = uniqueKey('cache')
      await s.set(key, 'kept')
      assert.equal(await s.get(key), 'kept')
    })

    it('forgets a value after its TTL', async () => {
      const s = await store()
      const key = uniqueKey('cache')
      await s.set(key, 'soon gone', ttlMs)
      await wait(ttlMs * 2 + 50)
      assert.equal(await s.get(key), undefined)
    })

    it('deletes a key, and accepts deleting a missing one', async () => {
      const s = await store()
      const key = uniqueKey('cache')
      await s.set(key, 'x', 60_000)
      await s.delete(key)
      assert.equal(await s.get(key), undefined)
      await s.delete(uniqueKey('cache'))
    })
  })
}

/**
 * Runs the conformance suite for each store given.
 *
 * @example
 * ```ts
 * import { runStoreConformance } from 'exisjs/testing'
 *
 * runStoreConformance('redis', {
 *   rateLimit: { create: () => new RedisRateLimitStore(redis) },
 *   idempotency: { create: () => new RedisIdempotencyStore(redis) },
 *   cronLock: { create: () => new RedisCronLock(redis) },
 *   cache: { create: () => new RedisCacheStore(redis) },
 * })
 * ```
 */
export function runStoreConformance(
  name: string,
  suites: StoreConformanceSuites
): void {
  if (suites.rateLimit) testRateLimitStore(name, suites.rateLimit)
  if (suites.idempotency) testIdempotencyStore(name, suites.idempotency)
  if (suites.cronLock) testCronLock(name, suites.cronLock)
  if (suites.cache) testCacheStore(name, suites.cache)
}
