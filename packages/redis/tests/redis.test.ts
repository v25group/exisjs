import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { runStoreConformance } from 'exisjs/testing'
import { setCacheStore, getCacheStore } from 'exisjs/middleware'
import { Cacheable } from 'exisjs/decorators'
import {
  RedisCacheStore,
  RedisCronLock,
  RedisIdempotencyStore,
  RedisRateLimitStore,
  redisStores,
  type RedisClientLike,
} from '../src'
import { FakeRedis } from './fake-redis'
import { twoInstanceAcceptance } from './acceptance'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

runStoreConformance('redis (fake client)', {
  rateLimit: { create: () => new RedisRateLimitStore(new FakeRedis()) },
  idempotency: { create: () => new RedisIdempotencyStore(new FakeRedis()) },
  cronLock: { create: () => new RedisCronLock(new FakeRedis()) },
  cache: { create: () => new RedisCacheStore(new FakeRedis()) },
})

// Two store objects on one client stand for two instances
runStoreConformance('redis (fake client, via redisStores)', {
  rateLimit: { create: () => redisStores(new FakeRedis()).rateLimit },
  idempotency: { create: () => redisStores(new FakeRedis()).idempotency },
  cronLock: { create: () => redisStores(new FakeRedis()).cronLock },
  cache: { create: () => redisStores(new FakeRedis()).cache },
})

twoInstanceAcceptance('fake client', {
  clients: async () => {
    const redis = new FakeRedis()
    return [redis, redis]
  },
})

describe('key layout', () => {
  it('puts every store under the default exis: prefix', async () => {
    const redis = new FakeRedis()
    const stores = redisStores(redis)
    await stores.rateLimit.increment('1.2.3.4', 60_000)
    await stores.idempotency.set('k', { statusCode: 200, headers: {}, body: 1 })
    await stores.idempotency.claim('k', 60_000)
    await stores.cronLock.acquire('nightly', 60_000)
    await stores.cache.set('role:1', { id: 1 })
    assert.deepEqual(redis.keys().sort(), [
      'exis:cache:role:1',
      'exis:cron:nightly',
      'exis:idem-claim:k',
      'exis:idem:k',
      'exis:rl:1.2.3.4',
    ])
  })

  it('uses a custom prefix for all stores', async () => {
    const redis = new FakeRedis()
    const stores = redisStores(redis, { prefix: 'shop:' })
    await stores.rateLimit.increment('ip', 60_000)
    await stores.cache.set('x', 1)
    assert.deepEqual(redis.keys().sort(), ['shop:cache:x', 'shop:rl:ip'])
  })

  it('keeps apps with different prefixes apart', async () => {
    const redis = new FakeRedis()
    const one = new RedisRateLimitStore(redis, { prefix: 'one:' })
    const two = new RedisRateLimitStore(redis, { prefix: 'two:' })
    await one.increment('ip', 60_000)
    assert.equal((await two.increment('ip', 60_000)).count, 1)
  })
})

describe('Lua scripts', () => {
  it('sends scripts by hash once Redis knows them, and reloads after a flush', async () => {
    const redis = new FakeRedis()
    const store = new RedisRateLimitStore(redis)
    await store.increment('a', 60_000)
    await store.increment('a', 60_000)
    assert.deepEqual(redis.commands, ['evalsha', 'eval', 'evalsha'])

    redis.flushScripts()
    assert.equal((await store.increment('a', 60_000)).count, 3)
    assert.deepEqual(redis.commands.slice(3), ['evalsha', 'eval'])
  })

  it('works with a client that has no evalsha', async () => {
    const redis = new FakeRedis()
    const client: RedisClientLike = {
      eval: (...args) => redis.eval(...args),
      get: (key) => redis.get(key),
      set: (...args) => redis.set(...args),
      del: (key) => redis.del(key),
    }
    const store = new RedisRateLimitStore(client)
    await store.increment('a', 60_000)
    assert.equal((await store.increment('a', 60_000)).count, 2)
    assert.deepEqual(redis.commands, ['eval', 'eval'])
  })

  it('passes other script errors through', async () => {
    const client: RedisClientLike = {
      eval: async () => {
        throw new Error('LOADING Redis is loading the dataset')
      },
      evalsha: async () => {
        throw new Error('LOADING Redis is loading the dataset')
      },
      get: async () => null,
      set: async () => 'OK',
      del: async () => 0,
    }
    await assert.rejects(
      new RedisRateLimitStore(client).increment('a', 1000),
      /LOADING/
    )
  })
})

describe('RedisRateLimitStore', () => {
  it('sets the window on the first hit only', async () => {
    const redis = new FakeRedis()
    const store = new RedisRateLimitStore(redis)
    const first = await store.increment('k', 1000)
    await wait(30)
    const second = await store.increment('k', 1000)
    assert.ok(redis.pttl('exis:rl:k') <= 1000 - 25)
    assert.ok(Math.abs(second.resetTime - first.resetTime) < 20)
  })

  it('rounds a fractional window up to whole milliseconds', async () => {
    const redis = new FakeRedis()
    const hit = await new RedisRateLimitStore(redis).increment('k', 0.5)
    assert.equal(hit.count, 1)
    assert.ok(redis.pttl('exis:rl:k') >= 0)
  })
})

describe('RedisIdempotencyStore', () => {
  it('round-trips a Buffer body', async () => {
    const store = new RedisIdempotencyStore(new FakeRedis())
    const body = Buffer.from([0, 1, 2, 255])
    await store.set('k', { statusCode: 200, headers: {}, body }, 60_000)
    const record = await store.get('k')
    assert.ok(Buffer.isBuffer(record?.body))
    assert.deepEqual(record?.body, body)
    assert.equal('bodyEncoding' in record!, false)
  })

  it('keeps a record for defaultTtlMs when set gets no TTL', async () => {
    const redis = new FakeRedis()
    const store = new RedisIdempotencyStore(redis, { defaultTtlMs: 5000 })
    await store.set('k', { statusCode: 200, headers: {}, body: null })
    const ttl = redis.pttl('exis:idem:k')
    assert.ok(ttl > 4000 && ttl <= 5000, `ttl ${ttl}`)
  })

  it('does not release a claim another instance took after ours expired', async () => {
    const redis = new FakeRedis()
    const a = new RedisIdempotencyStore(redis)
    const b = new RedisIdempotencyStore(redis)
    assert.equal(await a.claim('k', 30), true)
    await wait(60)
    assert.equal(await b.claim('k', 60_000), true)
    await a.release('k')
    assert.equal(await a.claim('k', 60_000), false)
  })
})

describe('RedisCronLock', () => {
  it('does not free a lock another instance took after ours expired', async () => {
    const redis = new FakeRedis()
    const a = new RedisCronLock(redis)
    const b = new RedisCronLock(redis)
    assert.equal(await a.acquire('job', 30), true)
    await wait(60)
    assert.equal(await b.acquire('job', 60_000), true)
    await a.release('job')
    assert.equal(await a.acquire('job', 60_000), false)
  })

  it('keeps the lock for minHoldMs after a short run', async () => {
    const redis = new FakeRedis()
    const a = new RedisCronLock(redis, { minHoldMs: 150 })
    const b = new RedisCronLock(redis, { minHoldMs: 150 })
    assert.equal(await a.acquire('job', 60_000), true)
    await a.release('job')
    assert.equal(await b.acquire('job', 60_000), false)
    const ttl = redis.pttl('exis:cron:job')
    assert.ok(ttl > 0 && ttl <= 150, `ttl ${ttl}`)
    await wait(200)
    assert.equal(await b.acquire('job', 60_000), true)
  })

  it('frees the lock at once when the run outlasted minHoldMs', async () => {
    const redis = new FakeRedis()
    const a = new RedisCronLock(redis, { minHoldMs: 20 })
    assert.equal(await a.acquire('job', 60_000), true)
    await wait(40)
    await a.release('job')
    assert.deepEqual(redis.keys(), [])
  })

  it('never extends a lock that has less time left than minHoldMs', async () => {
    const redis = new FakeRedis()
    const a = new RedisCronLock(redis, { minHoldMs: 10_000 })
    assert.equal(await a.acquire('job', 100), true)
    await a.release('job')
    assert.ok(redis.pttl('exis:cron:job') <= 100)
  })
})

describe('RedisCacheStore', () => {
  it('stores values as JSON with a PX TTL', async () => {
    const redis = new FakeRedis()
    const store = new RedisCacheStore(redis)
    await store.set('k', { a: [1, null] }, 2000)
    assert.equal(await redis.get('exis:cache:k'), '{"a":[1,null]}')
    assert.ok(redis.pttl('exis:cache:k') <= 2000)
  })

  it('uses defaultTtlMs when set gets no TTL', async () => {
    const redis = new FakeRedis()
    await new RedisCacheStore(redis).set('k', 1)
    const ttl = redis.pttl('exis:cache:k')
    assert.ok(ttl > 299_000 && ttl <= 300_000, `ttl ${ttl}`)
  })

  it('treats set(undefined) as removing the value', async () => {
    const redis = new FakeRedis()
    const store = new RedisCacheStore(redis)
    await store.set('k', 1)
    await store.set('k', undefined)
    assert.equal(await store.get('k'), undefined)
  })

  it('backs @Cacheable', async () => {
    const previous = getCacheStore()
    const redis = new FakeRedis()
    let loads = 0
    class Roles {
      @Cacheable({ ttl: 30, key: (id: string) => `role:${id}` })
      async find(id: string) {
        loads++
        return id === 'none' ? null : { id }
      }
    }
    try {
      setCacheStore(new RedisCacheStore(redis))
      const roles = new Roles()
      assert.deepEqual(await roles.find('1'), { id: '1' })
      assert.deepEqual(await roles.find('1'), { id: '1' })
      assert.equal(await roles.find('none'), null)
      assert.equal(await roles.find('none'), null)
      assert.equal(loads, 2)
      assert.ok(redis.keys().includes('exis:cache:role:1'))
    } finally {
      setCacheStore(previous)
    }
  })
})
