// S1: two App instances in one process, sharing one MongoDB, behave like
// one app for rate limits, cron runs and idempotency keys.
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { App } from 'exisjs/app'
import { idempotent, rateLimit } from 'exisjs/middleware'
import { createTestApp } from 'exisjs/testing'
import { mongoStores, type MongoStores } from '../src'
import {
  MONGODB_URL,
  SKIP_MESSAGE,
  openTestDb,
  wait,
  type TestDb,
} from './helpers'

if (!MONGODB_URL) {
  it('@exisjs/mongo two-instance acceptance', { skip: SKIP_MESSAGE }, () => {})
} else {
  let opened: Promise<TestDb> | undefined
  const testDb = () => (opened ??= openTestDb())
  after(async () => {
    if (opened) await (await opened).close()
  })

  // Each instance builds its own stores, as two processes would
  const stores = async (): Promise<MongoStores> =>
    mongoStores((await testDb()).db)

  describe('two App instances sharing MongoDB', () => {
    it('allows N requests in total across both for a rate limit of N', async () => {
      const max = 5
      const bucket = `login:${randomUUID()}`
      const build = async () => {
        const app = new App()
        const { rateLimit: store } = await stores()
        app.use(
          rateLimit({
            max,
            windowMs: 60_000,
            store,
            keyGenerator: () => bucket,
          })
        )
        app.get('/login', () => ({ ok: true }))
        return createTestApp(app)
      }
      const a = await build()
      const b = await build()

      const responses = await Promise.all(
        Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).get('/login'))
      )
      const statuses = responses.map((r) => r.status)
      assert.equal(statuses.filter((s) => s === 200).length, max)
      assert.equal(statuses.filter((s) => s === 429).length, 12 - max)
    })

    it('runs a cron job once per tick across both', async () => {
      const name = `tick-${randomUUID()}`
      const runs: number[] = []
      const apps: App[] = []
      for (let i = 0; i < 2; i++) {
        const app = new App()
        app.cron.lock = (await stores()).cronLock
        app.cron.schedule({
          name,
          schedule: '* * * * * *',
          async run({ startedAt }) {
            runs.push(Math.round(startedAt.getTime() / 1000))
            // A fast job: it ends long before the other instance's timer
            await wait(1)
          },
        })
        apps.push(app)
      }
      try {
        apps[0].cron.startAll()
        await wait(300) // the second instance boots later
        apps[1].cron.startAll()
        await wait(3500)
      } finally {
        for (const app of apps) app.cron.stopAll()
      }
      await wait(400)
      assert.ok(runs.length >= 2, `ran on ${runs.length} ticks`)
      assert.equal(new Set(runs).size, runs.length, `one run per tick: ${runs}`)
    })

    it('runs the handler once for one Idempotency-Key sent to both at once', async () => {
      let runs = 0
      const build = async () => {
        const app = new App()
        const { idempotency: store } = await stores()
        app.post('/pay', idempotent({ store }), async () => {
          runs++
          await wait(150)
          return { charged: 5 }
        })
        return createTestApp(app)
      }
      const a = await build()
      const b = await build()
      const key = randomUUID()
      const pay = (client: typeof a) =>
        client.post('/pay', {
          headers: { 'idempotency-key': key },
          body: { amount: 5 },
        })

      const [first, second] = await Promise.all([pay(a), pay(b)])
      assert.equal(runs, 1)
      const statuses = [first.status, second.status].sort()
      // The loser gets 409, or the replay if the winner already finished
      assert.equal(statuses[0], 200)
      assert.ok([200, 409].includes(statuses[1]), `statuses ${statuses}`)

      // Once finished, both replay the stored response
      for (const client of [a, b]) {
        const replay = await pay(client)
        assert.equal(replay.status, 200)
        assert.deepEqual(replay.body, { charged: 5 })
        assert.equal(replay.headers['idempotent-replayed'], 'true')
      }
      assert.equal(runs, 1)
    })
  })
}
