# @exisjs/redis

[![npm @exisjs/redis package](https://img.shields.io/npm/v/@exisjs/redis.svg)](https://npmjs.org/package/@exisjs/redis)
[![npm license](https://img.shields.io/npm/l/@exisjs/redis.svg)](https://github.com/v25group/exisjs/blob/main/LICENSE)

Redis stores for [ExisJS](https://github.com/v25group/exisjs). With them, several instances of one app share their rate limits, idempotency keys, cron locks and `@Cacheable` results.

## Install

```bash
npm install @exisjs/redis ioredis
```

`ioredis` is an optional peer dependency. Any client that has the commands in `RedisClientLike` works, including node-redis through a short adapter.

## Usage

```ts
import Redis from 'ioredis'
import { redisStores } from '@exisjs/redis'

export const stores = redisStores(new Redis(process.env.REDIS_URL!), {
  prefix: 'exis:', // the default
  cronLock: { minHoldMs: 1000 },
})
```

| Store                                          | Wire it with                                                            |
| :--------------------------------------------- | :---------------------------------------------------------------------- |
| `stores.rateLimit` (`RedisRateLimitStore`)     | `rateLimit({ max, windowMs, store: stores.rateLimit })`                 |
| `stores.idempotency` (`RedisIdempotencyStore`) | `idempotent({ store: stores.idempotency })` or `@Idempotent({ store })` |
| `stores.cronLock` (`RedisCronLock`)            | `app.cron.lock = stores.cronLock` in `onStart`                          |
| `stores.cache` (`RedisCacheStore`)             | `cache: { store: stores.cache }` in `exis.config.ts`                    |

Every class also takes `(client, options?)` directly.

- **Rate limit:** fixed windows, one atomic Lua script per hit (`INCR` and `PEXPIRE`). Implements `increment`, `get` and `reset`.
- **Idempotency:** responses as JSON with a `PX` TTL. `claim` is `SET NX PX` with a token, `release` deletes that claim only.
- **Cron lock:** `SET NX PX` with a random token, released with a compare-and-delete script. `minHoldMs` keeps the lock briefly after a short run, so an instance whose timer fires a few milliseconds later does not run the same tick again.
- **Cache:** JSON values with a `PX` TTL (default 5 minutes). A cached `null` stays `null`; a miss is `undefined`.

Keys: `<prefix>rl:<key>`, `<prefix>idem:<key>`, `<prefix>idem-claim:<key>`, `<prefix>cron:<job>`, `<prefix>cache:<key>`.

For money, keep a unique key in your database too (an order or payment reference). An idempotency key only covers retries of one request.

Full guide, including the node-redis adapter: [Shared stores with Redis](https://github.com/v25group/exisjs/blob/main/docs/content/redis.mdx).

## License

MIT
