import {
  describe,
  it,
  expect,
  createTestApp,
  runStoreConformance,
} from '../src/testing'
import { App } from '../src/server/app'
import { Controller, Post, Body, Idempotent } from '../src/decorators'
import { Cacheable, CacheEvict } from '../src/decorators/caching'
import {
  MemoryIdempotencyStore,
  type IdempotencyStore,
  type IdempotencyRecord,
} from '../src/middleware/idempotency'
import { MemoryRateLimitStore, rateLimit } from '../src/middleware/rate-limit'
import {
  MemoryCacheStore,
  getCacheStore,
  setCacheStore,
  type CacheStore,
} from '../src/middleware/middleware'
import type { CronLock } from '../src/cron/types'
import { resetMemoryStoreNotes } from '../src/utils/memory-stores'

// A CronLock for the conformance run; exisjs ships none (no lock = every
// instance runs the job)
class MapCronLock implements CronLock {
  private held = new Map<string, number>()
  acquire(job: string, ttlMs: number) {
    const until = this.held.get(job)
    if (until !== undefined && until > Date.now()) return false
    this.held.set(job, Date.now() + ttlMs)
    return true
  }
  release(job: string) {
    this.held.delete(job)
  }
}

runStoreConformance('memory', {
  rateLimit: { create: () => new MemoryRateLimitStore() },
  idempotency: { create: () => new MemoryIdempotencyStore() },
  cronLock: { create: () => new MapCronLock() },
  cache: { create: () => new MemoryCacheStore() },
})

describe('MemoryIdempotencyStore.claim', () => {
  it('gives exactly one of two concurrent claims on one key', async () => {
    const store = new MemoryIdempotencyStore()
    const results = await Promise.all([
      store.claim('k', 60_000),
      store.claim('k', 60_000),
    ])
    expect(results.filter(Boolean).length).toBe(1)
  })
})

describe('idempotent() with a shared store across instances', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

  function makeInstance(store: IdempotencyStore, counter: { runs: number }) {
    @Controller('/pay')
    class PaymentController {
      @Post('/')
      @Idempotent({ store })
      async pay(@Body() body: { amount: number; fail?: boolean }) {
        counter.runs++
        await wait(50)
        if (body.fail) throw new Error('card declined')
        return { charged: body.amount }
      }
    }
    const app = new App()
    app.use((req: any, _res: any, next: any) => {
      const user = req.headers['x-user']
      if (user) req.user = { id: user }
      next()
    })
    app.registerControllers([PaymentController])
    return createTestApp(app)
  }

  const pay = (
    client: ReturnType<typeof createTestApp>,
    key: string,
    body: Record<string, unknown>,
    user = 'alice'
  ) =>
    client.post('/pay', {
      headers: { 'idempotency-key': key, 'x-user': user },
      body,
    })

  it('runs the handler once when two instances get the same request at once', async () => {
    const store = new MemoryIdempotencyStore()
    const counter = { runs: 0 }
    const a = makeInstance(store, counter)
    const b = makeInstance(store, counter)

    const [first, second] = await Promise.all([
      pay(a, 'once', { amount: 5 }),
      pay(b, 'once', { amount: 5 }),
    ])
    expect(counter.runs).toBe(1)
    expect([first.status, second.status].sort()).toEqual([200, 409])

    // Once finished, both instances replay the stored response
    const replay = await pay(b, 'once', { amount: 5 })
    expect(replay.status).toBe(200)
    expect(replay.body).toEqual({ charged: 5 })
    expect(replay.headers['idempotent-replayed']).toBe('true')
    expect(counter.runs).toBe(1)
  })

  it('releases the claim when the handler throws, so a retry runs', async () => {
    const store = new MemoryIdempotencyStore()
    const counter = { runs: 0 }
    const a = makeInstance(store, counter)
    const b = makeInstance(store, counter)

    const failed = await pay(a, 'retry', { amount: 5, fail: true })
    expect(failed.status).toBe(500)
    await wait(10)
    const retried = await pay(b, 'retry', { amount: 5, fail: true })
    expect(retried.status).toBe(500)
    expect(counter.runs).toBe(2)
  })

  it('keeps claims per user', async () => {
    const store = new MemoryIdempotencyStore()
    const counter = { runs: 0 }
    const a = makeInstance(store, counter)
    const b = makeInstance(store, counter)

    const [alice, bob] = await Promise.all([
      pay(a, 'shared', { amount: 1 }, 'alice'),
      pay(b, 'shared', { amount: 1 }, 'bob'),
    ])
    expect(alice.status).toBe(200)
    expect(bob.status).toBe(200)
    expect(counter.runs).toBe(2)
  })

  it('still works with a store that has no claim()', async () => {
    const records = new Map<string, IdempotencyRecord>()
    const legacy: IdempotencyStore = {
      async get(key) {
        return records.get(key) ?? null
      },
      async set(key, data) {
        records.set(key, data)
      },
    }
    const counter = { runs: 0 }
    const a = makeInstance(legacy, counter)
    const first = await pay(a, 'legacy', { amount: 3 })
    const again = await pay(a, 'legacy', { amount: 3 })
    expect(first.body).toEqual({ charged: 3 })
    expect(again.body).toEqual({ charged: 3 })
    expect(counter.runs).toBe(1)
  })
})

describe('@Cacheable with a configured CacheStore', () => {
  class RecordingStore implements CacheStore {
    data = new Map<string, unknown>()
    calls: string[] = []
    async get(key: string) {
      this.calls.push(`get ${key}`)
      return this.data.has(key)
        ? JSON.parse(JSON.stringify(this.data.get(key)))
        : undefined
    }
    async set(key: string, value: unknown, ttlMs?: number) {
      this.calls.push(`set ${key} ${ttlMs}`)
      this.data.set(key, value)
    }
    async delete(key: string) {
      this.calls.push(`delete ${key}`)
      this.data.delete(key)
    }
  }

  let loads = 0
  class RoleService {
    @Cacheable({ ttl: 30, key: (id: string) => `role:${id}` })
    async find(id: string) {
      loads++
      return { id, name: 'admin' }
    }

    @CacheEvict({ key: (id: string) => `role:${id}` })
    async update(id: string) {
      return id
    }
  }

  it('reads, writes and evicts through the store from the app config', async () => {
    const previous = getCacheStore()
    const store = new RecordingStore()
    try {
      new App({ cache: { store } })
      expect(getCacheStore()).toBe(store)

      const service = new RoleService()
      loads = 0
      expect(await service.find('1')).toEqual({ id: '1', name: 'admin' })
      expect(await service.find('1')).toEqual({ id: '1', name: 'admin' })
      expect(loads).toBe(1)
      expect(store.calls).toEqual([
        'get role:1',
        'set role:1 30000',
        'get role:1',
      ])

      await service.update('1')
      expect(store.calls[store.calls.length - 1]).toBe('delete role:1')
      await service.find('1')
      expect(loads).toBe(2)
    } finally {
      setCacheStore(previous)
    }
  })

  it('runs the method uncached when the store fails', async () => {
    const previous = getCacheStore()
    const broken: CacheStore = {
      get: async () => {
        throw new Error('down')
      },
      set: async () => {
        throw new Error('down')
      },
      delete: async () => undefined,
    }
    try {
      setCacheStore(broken)
      const service = new RoleService()
      loads = 0
      expect(await service.find('2')).toEqual({ id: '2', name: 'admin' })
      expect(loads).toBe(1)
    } finally {
      setCacheStore(previous)
    }
  })

  it('leaves the store alone when the config has none', () => {
    const before = getCacheStore()
    new App({})
    expect(getCacheStore()).toBe(before)
  })
})

describe('production warning for in-memory stores', () => {
  function appWithLog(options: Record<string, unknown> = {}) {
    const app = new App(options as any)
    const warnings: string[] = []
    app.log = { ...app.log, warn: (msg: any) => warnings.push(String(msg)) }
    return { app, warnings }
  }

  async function inProduction(fn: () => void) {
    const env = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      fn()
    } finally {
      process.env.NODE_ENV = env
    }
  }

  it('names the stores in use once, in production', async () => {
    resetMemoryStoreNotes()
    const { app, warnings } = appWithLog()
    app.use(rateLimit({ max: 5 }))
    app.cron.schedule({ name: 'nightly', schedule: '0 2 * * *', run() {} })

    await inProduction(() => {
      app.bootstrapper.warnAboutMemoryStores()
      app.bootstrapper.warnAboutMemoryStores()
    })
    expect(warnings.length).toBe(1)
    expect(warnings[0]).toContain('rate limit, cron lock')
    expect(warnings[0]).toContain('cron jobs run on every instance')
    expect(warnings[0]).toContain('@exisjs/redis')
    expect(warnings[0]).not.toContain('idempotency')
  })

  it('leaves out cron when a lock is set', async () => {
    resetMemoryStoreNotes()
    const { app, warnings } = appWithLog()
    app.cron.schedule({ name: 'nightly', schedule: '0 2 * * *', run() {} })
    app.cron.lock = new MapCronLock()

    await inProduction(() => app.bootstrapper.warnAboutMemoryStores())
    // @Cacheable classes in this file may still name the cache
    expect(warnings.join('\n')).not.toContain('cron lock')
  })

  it('is silenced by memoryStoreWarning: false', async () => {
    resetMemoryStoreNotes()
    const { app, warnings } = appWithLog({ memoryStoreWarning: false })
    app.use(rateLimit({ max: 5 }))

    await inProduction(() => app.bootstrapper.warnAboutMemoryStores())
    expect(warnings).toEqual([])
  })

  it('says nothing outside production', () => {
    resetMemoryStoreNotes()
    const { app, warnings } = appWithLog()
    app.use(rateLimit({ max: 5 }))

    app.bootstrapper.warnAboutMemoryStores()
    expect(warnings).toEqual([])
  })
})
