import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { runStoreConformance } from 'exisjs/testing'
import {
  MongoCacheStore,
  MongoCronLock,
  MongoIdempotencyStore,
  MongoRateLimitStore,
  mongoStores,
} from '../src'
import {
  MONGODB_URL,
  SKIP_MESSAGE,
  openTestDb,
  wait,
  type TestDb,
} from './helpers'

if (!MONGODB_URL) {
  it('@exisjs/mongo store conformance', { skip: SKIP_MESSAGE }, () => {})
} else {
  let opened: Promise<TestDb> | undefined
  const testDb = () => (opened ??= openTestDb())
  const db = async () => (await testDb()).db
  after(async () => {
    if (opened) await (await opened).close()
  })

  // TTLs well under the TTL monitor's minute: expiry must not depend on it
  runStoreConformance('mongo', {
    rateLimit: {
      create: async () => new MongoRateLimitStore(await db()),
      ttlMs: 200,
    },
    idempotency: {
      create: async () => new MongoIdempotencyStore(await db()),
      ttlMs: 200,
    },
    cronLock: { create: async () => new MongoCronLock(await db()), ttlMs: 200 },
    cache: { create: async () => new MongoCacheStore(await db()), ttlMs: 200 },
  })

  describe('mongoStores()', () => {
    it('names collections with the prefix and creates TTL indexes once', async () => {
      const stores = mongoStores(await db(), { prefix: 'custom_' })
      await stores.ensureIndexes()
      await stores.ensureIndexes()
      const names = (await (await db()).listCollections().toArray())
        .map((c) => c.name)
        .filter((n) => n.startsWith('custom_'))
        .sort()
      assert.deepEqual(names, [
        'custom_cache',
        'custom_cron_locks',
        'custom_idempotency',
        'custom_idempotency_claims',
        'custom_rate_limits',
      ])
      for (const name of names) {
        const indexes = await (await db()).collection(name).indexes()
        const ttl = indexes.find((i) => i.name === 'exis_ttl')
        assert.ok(ttl, `${name} has the TTL index`)
        assert.deepEqual(ttl.key, { expiresAt: 1 })
        assert.equal(ttl.expireAfterSeconds, 0)
      }
    })

    it('creates indexes lazily on first use, and not with autoIndex: false', async () => {
      const lazy = new MongoCacheStore(await db(), { prefix: 'lazy_' })
      await lazy.set('k', 1)
      const lazyIndexes = await (await db()).collection('lazy_cache').indexes()
      assert.ok(lazyIndexes.some((i) => i.name === 'exis_ttl'))

      const manual = new MongoCacheStore(await db(), {
        prefix: 'manual_',
        autoIndex: false,
      })
      await manual.set('k', 1)
      const manualIndexes = await (
        await db()
      )
        .collection('manual_cache')
        .indexes()
      assert.ok(!manualIndexes.some((i) => i.name === 'exis_ttl'))
    })
  })

  describe('MongoIdempotencyStore claims', () => {
    it('lets an expired claim be taken before the TTL monitor deletes it', async () => {
      const a = new MongoIdempotencyStore(await db(), { prefix: 'claims_' })
      const b = new MongoIdempotencyStore(await db(), { prefix: 'claims_' })
      assert.equal(await a.claim('order-1', 100), true)
      assert.equal(await b.claim('order-1', 60_000), false)
      await wait(200)
      // The expired document is still there; it is taken over in place
      assert.equal(await a.claims.countDocuments({ _id: 'order-1' }), 1)
      assert.equal(await b.claim('order-1', 60_000), true)
      // a's late release must not drop b's claim
      await a.release('order-1')
      assert.equal(await a.claim('order-1', 60_000), false)
      await b.release('order-1')
      assert.equal(await a.claim('order-1', 60_000), true)
    })
  })

  describe('MongoCronLock', () => {
    it('releases only a lock this instance holds', async () => {
      const a = new MongoCronLock(await db(), {
        prefix: 'locks_',
        instance: 'a',
      })
      const b = new MongoCronLock(await db(), {
        prefix: 'locks_',
        instance: 'b',
      })
      assert.equal(await a.acquire('report', 60_000), true)
      await b.release('report')
      assert.equal(await b.acquire('report', 60_000), false)
      const doc = await a.collection.findOne({ _id: 'report' })
      assert.equal(doc?.instance, 'a')
      await a.release('report')
      assert.equal(await b.acquire('report', 60_000), true)
    })
  })

  describe('MongoCacheStore', () => {
    it('keeps user data with $ and . in field names', async () => {
      const cache = new MongoCacheStore(await db())
      const value = { $where: 'x', 'a.b': { $gt: 1 }, list: [{ $in: [1] }] }
      await cache.set('odd', value)
      assert.deepEqual(await cache.get('odd'), value)
    })
  })
}
