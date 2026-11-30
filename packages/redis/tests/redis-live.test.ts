// Runs the stores against a real Redis. Needs REDIS_URL (CI sets
// redis://localhost:6379) and the ioredis package; skipped otherwise.
import crypto from 'node:crypto'
import { describe, it } from 'node:test'
import { runStoreConformance } from 'exisjs/testing'
import {
  RedisCacheStore,
  RedisCronLock,
  RedisIdempotencyStore,
  RedisRateLimitStore,
  type RedisClientLike,
} from '../src'
import { twoInstanceAcceptance } from './acceptance'

const url = process.env.REDIS_URL

function ioredisInstalled(): boolean {
  try {
    require.resolve('ioredis')
    return true
  } catch {
    return false
  }
}

const skipReason = !url
  ? 'REDIS_URL is not set; set it (e.g. redis://localhost:6379) to run the real-Redis tests'
  : !ioredisInstalled()
    ? 'ioredis is not installed; run npm install to run the real-Redis tests'
    : undefined

interface Connection extends RedisClientLike {
  quit(): Promise<unknown>
}

// A variable module name keeps TypeScript from needing ioredis's types
const moduleName = 'ioredis'

async function connect(): Promise<Connection> {
  const mod: any = await import(moduleName)
  const Redis = mod.Redis ?? mod.default
  return new Redis(url, { maxRetriesPerRequest: 1 })
}

if (skipReason) {
  describe('real Redis', () => {
    it('is skipped', (t) => {
      t.skip(skipReason)
    })
  })
} else {
  // Keys of this run only, so a shared Redis is left as it was found
  const prefix = `exis-test:${crypto.randomUUID()}:`
  const clients = new WeakMap<object, Connection>()

  function suite<S extends object>(make: (client: Connection) => S) {
    return {
      create: async () => {
        const client = await connect()
        const store = make(client)
        clients.set(store, client)
        return store
      },
      destroy: async (store: object) => {
        await clients.get(store)?.quit()
      },
    }
  }

  runStoreConformance('redis (ioredis)', {
    rateLimit: suite((c) => new RedisRateLimitStore(c, { prefix })),
    idempotency: suite((c) => new RedisIdempotencyStore(c, { prefix })),
    cronLock: suite((c) => new RedisCronLock(c, { prefix })),
    cache: suite((c) => new RedisCacheStore(c, { prefix })),
  })

  // Two connections, as two instances of an app would have
  let pair: Connection[] = []
  twoInstanceAcceptance('ioredis', {
    clients: async () => {
      pair = [await connect(), await connect()]
      return [pair[0], pair[1]]
    },
    close: async () => {
      await Promise.all(pair.map((c) => c.quit()))
    },
  })
}
