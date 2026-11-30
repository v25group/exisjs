# @exisjs/mongo

[![npm @exisjs/mongo package](https://img.shields.io/npm/v/@exisjs/mongo.svg)](https://npmjs.org/package/@exisjs/mongo)
[![npm license](https://img.shields.io/npm/l/@exisjs/mongo.svg)](https://github.com/v25group/exisjs/blob/main/LICENSE)

MongoDB stores for [ExisJS](https://github.com/v25group/exisjs), so every instance of an app shares one set of rate limits, idempotency keys, cron locks and `@Cacheable` results. Built on the native `mongodb` driver (6.x or 7.x); works with Mongoose.

## Installation

```bash
npm install @exisjs/mongo mongodb
```

## Usage

```typescript
import { MongoClient } from 'mongodb'
import { mongoStores } from '@exisjs/mongo'
import { rateLimit, idempotent } from 'exisjs/middleware'

const client = new MongoClient(process.env.MONGODB_URL!)
const stores = mongoStores(client.db('app')) // collections named exis_*

rateLimit({ max: 100, windowMs: 60_000, store: stores.rateLimit })
idempotent({ store: stores.idempotency })
app.cron.lock = stores.cronLock
// exis.config.ts: defineConfig({ cache: { store: stores.cache } })
```

| Export                      | Implements                                            | Default collection(s)                         |
| --------------------------- | ----------------------------------------------------- | --------------------------------------------- |
| `MongoRateLimitStore`       | `RateLimitStore` (`increment`, `get`, `reset`)        | `exis_rate_limits`                            |
| `MongoIdempotencyStore`     | `IdempotencyStore` (`get`, `set`, `claim`, `release`) | `exis_idempotency`, `exis_idempotency_claims` |
| `MongoCronLock`             | `CronLock` (`acquire`, `release`)                     | `exis_cron_locks`                             |
| `MongoCacheStore`           | `CacheStore` (`get`, `set`, `delete`)                 | `exis_cache`                                  |
| `mongoStores(db, options?)` | all four on one `Db`, plus `ensureIndexes()`          | prefix `exis_`                                |

Every constructor takes `(db, options?)` with `prefix`, `collection` and `autoIndex`. `MongoIdempotencyStore` also takes `claimsCollection` and `ttlMs` (default 24 h), `MongoCacheStore` takes `ttlMs` (default 5 min), and `MongoCronLock` takes `instance` (a label saved with the lock).

### Mongoose

Pass the native database after connecting:

```typescript
await mongoose.connect(process.env.MONGODB_URL!)
const stores = mongoStores(mongoose.connection.db!)
```

### Indexes

Each collection gets a TTL index on `expiresAt` (`exis_ttl`), created on first use. Call `await stores.ensureIndexes()` to create them up front, or pass `autoIndex: false` and run it from a migration. Expired documents are ignored at once, without waiting for MongoDB's TTL monitor.

### Atomicity

Rate limit hits, idempotency claims and cron lock acquires are each one atomic `findOneAndUpdate` with upsert, timed by the database server's clock. Each class passes the `runStoreConformance` suites from `exisjs/testing`.

For money, a domain-level unique key (a unique index on your payments) is still the strongest guard; use idempotency keys on top of it.

## Documentation

See [Shared stores with MongoDB](https://github.com/v25group/exisjs/blob/main/docs/content/mongo.mdx).

## License

MIT
