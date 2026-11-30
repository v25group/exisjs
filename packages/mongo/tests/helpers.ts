import { randomUUID } from 'node:crypto'
import { MongoClient, type Db } from 'mongodb'

/** The server under test, e.g. mongodb://localhost:27017. Unset: tests skip. */
export const MONGODB_URL = process.env.MONGODB_URL

export const SKIP_MESSAGE =
  'MONGODB_URL is not set; set it (e.g. mongodb://localhost:27017) to run the @exisjs/mongo tests'

export interface TestDb {
  client: MongoClient
  db: Db
  /** Drops the database and closes the client */
  close(): Promise<void>
}

/** A fresh database named exis_test_<random>, dropped by close() */
export async function openTestDb(): Promise<TestDb> {
  const client = new MongoClient(MONGODB_URL!, {
    serverSelectionTimeoutMS: 5000,
  })
  await client.connect()
  const db = client.db(
    `exis_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  )
  return {
    client,
    db,
    async close() {
      try {
        await db.dropDatabase()
      } finally {
        await client.close()
      }
    },
  }
}

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
