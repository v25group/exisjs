// Two App instances in one process, sharing one Redis: the behaviour a
// deployment with several instances relies on. Run against the fake client
// always, and against a real Redis when REDIS_URL is set.
import crypto from 'node:crypto'
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { exis, type App } from 'exisjs'
import { createTestApp } from 'exisjs/testing'
import { rateLimit } from 'exisjs/middleware'
import { Controller, Get, Post, Body, Idempotent } from 'exisjs/decorators'
import type { RedisClientLike } from '../src'
import { redisStores } from '../src'

export interface AcceptanceBackend {
  /** One client per instance; may be the same object */
  clients: () => Promise<[RedisClientLike, RedisClientLike]>
  close?: () => Promise<void>
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function twoInstanceAcceptance(
  label: string,
  backend: AcceptanceBackend
): void {
  describe(`two App instances sharing one Redis (${label})`, () => {
    // A fresh prefix per run, so a shared Redis keeps runs apart
    const prefix = `exis-test:${crypto.randomUUID()}:`
    const apps: App[] = []
    let clients: Promise<[RedisClientLike, RedisClientLike]> | undefined
    const getClients = () => (clients ??= backend.clients())

    after(async () => {
      for (const app of apps) app.cron.stopAll()
      if (clients && backend.close) await backend.close()
    })

    async function boot(
      client: RedisClientLike,
      setup: (app: App, stores: ReturnType<typeof redisStores>) => void
    ): Promise<App> {
      const stores = redisStores(client, {
        prefix,
      })
      const app = await exis({
        memoryStoreWarning: false,
        onStart: (a) => setup(a, stores),
      }).boot()
      apps.push(app)
      return app
    }

    it('enforces one rate limit across both instances', async () => {
      const [ca, cb] = await getClients()
      @Controller('/ping')
      class PingController {
        @Get('/')
        ping() {
          return { ok: true }
        }
      }
      const setup = (app: App, stores: ReturnType<typeof redisStores>) => {
        app.use(
          rateLimit({
            max: 4,
            windowMs: 60_000,
            store: stores.rateLimit,
            keyGenerator: () => 'shared-client',
          })
        )
        app.registerControllers([PingController])
      }
      const a = createTestApp(await boot(ca, setup))
      const b = createTestApp(await boot(cb, setup))

      const responses = await Promise.all(
        Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).get('/ping'))
      )
      const statuses = responses.map((r) => r.status)
      assert.equal(statuses.filter((s) => s === 200).length, 4)
      assert.equal(statuses.filter((s) => s === 429).length, 6)
    })

    it('runs a handler once for one Idempotency-Key sent to both at once', async () => {
      const [ca, cb] = await getClients()
      let runs = 0
      const setup = (app: App, stores: ReturnType<typeof redisStores>) => {
        @Controller('/pay')
        class PaymentController {
          @Post('/')
          @Idempotent({ store: stores.idempotency })
          async pay(@Body() body: { amount: number }) {
            runs++
            await wait(50)
            return { charged: body.amount }
          }
        }
        app.registerControllers([PaymentController])
      }
      const a = createTestApp(await boot(ca, setup))
      const b = createTestApp(await boot(cb, setup))
      const pay = (client: typeof a) =>
        client.post('/pay', {
          headers: { 'idempotency-key': 'order-42' },
          body: { amount: 5 },
        })

      const [first, second] = await Promise.all([pay(a), pay(b)])
      assert.equal(runs, 1)
      assert.deepEqual([first.status, second.status].sort(), [200, 409])

      // Once finished, both instances replay the stored response
      await wait(20)
      for (const client of [a, b]) {
        const replay = await pay(client)
        assert.equal(replay.status, 200)
        assert.deepEqual(replay.body, { charged: 5 })
        assert.equal(replay.headers['idempotent-replayed'], 'true')
      }
      assert.equal(runs, 1)
    })

    it('runs a cron job once per tick across both instances', async () => {
      const [ca, cb] = await getClients()
      const ticks: number[] = []
      const jobName = `tick-${crypto.randomUUID()}`
      const setup = (app: App, stores: ReturnType<typeof redisStores>) => {
        app.cron.lock = stores.cronLock
        app.cron.autoStart = true
        app.cron.schedule({
          name: jobName,
          schedule: '* * * * * *',
          run: async () => {
            ticks.push(Math.floor(Date.now() / 1000))
            await wait(1)
          },
        })
      }
      await boot(ca, setup)
      await wait(300) // the second instance boots later
      await boot(cb, setup)
      await wait(3200)
      for (const app of apps) app.cron.stopAll()

      assert.ok(ticks.length >= 2, `expected at least 2 ticks, got ${ticks}`)
      assert.equal(
        new Set(ticks).size,
        ticks.length,
        `a tick ran more than once: ${ticks}`
      )
    })
  })
}
