import type { App } from '../server/app'

/** The deploy steps `exisjs db sync` and `exisjs db seed` run */
export type DatabaseTaskName = 'sync' | 'seed'

/**
 * What `exisjs db sync` passes to the default export of
 * `src/database/sync.ts`, and `exisjs db seed` to `src/database/seed.ts`:
 *
 *     import type { DatabaseTaskContext } from 'exisjs/database'
 *
 *     export default async function sync({ log }: DatabaseTaskContext) {
 *       await users.createIndex({ email: 1 }, { unique: true })
 *       log.info('indexes in sync')
 *     }
 *
 * When it runs, the app's `onStart` has run and every database registered
 * with `registerDatabase()` is connected. `onReady` has not run, and the
 * server is not listening.
 */
export interface DatabaseTaskContext {
  /** The app, booted without listening */
  app: App
  /** The app's logger */
  log: App['log']
  /** Which step is running */
  task: DatabaseTaskName
}
