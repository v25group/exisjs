// Mongoose apps pass mongoose.connection.db; runs only where mongoose is installed
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Db } from 'mongodb'
import { MongoIdempotencyStore } from '../src'
import { MONGODB_URL, SKIP_MESSAGE } from './helpers'

function loadMongoose(): any {
  try {
    return require('mongoose')
  } catch {
    return undefined
  }
}

const mongoose = MONGODB_URL ? loadMongoose() : undefined
const skip = !MONGODB_URL
  ? SKIP_MESSAGE
  : !mongoose
    ? 'mongoose is not installed'
    : false

it('works with mongoose.connection.db', { skip }, async () => {
  await mongoose.connect(MONGODB_URL, {
    dbName: `exis_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    serverSelectionTimeoutMS: 5000,
  })
  const conn = mongoose.connection
  try {
    const store = new MongoIdempotencyStore(conn.db as Db)
    assert.equal(await store.claim('k', 60_000), true)
    assert.equal(await store.claim('k', 60_000), false)
    await store.set('k', { statusCode: 200, headers: {}, body: { ok: true } })
    assert.deepEqual((await store.get('k'))?.body, { ok: true })
    await store.release('k')
  } finally {
    await conn.db.dropDatabase()
    await mongoose.disconnect()
  }
})
