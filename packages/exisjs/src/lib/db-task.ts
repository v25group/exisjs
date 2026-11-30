// Runs one database deploy step (`exisjs db sync` / `exisjs db seed`) in this
// process: boots the app the way `exisjs start` does, without listening,
// runs the step, disconnects and exits (0 on success, 1 on failure).
//
// Start order here: config, `app.create()`, `onStart`, the step's module is
// imported, the registered databases connect, the step runs. `onReady` does
// not run: it is per-instance start work, and an app that still creates
// indexes there would otherwise do it twice. Cron jobs are not started.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { canonicalPath, canonicalizeCwd } from './canonical-path.js'
import { DatabaseManager } from '../database/lifecycle.js'
import type { DatabaseTaskContext, DatabaseTaskName } from '../database/task.js'

const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string
) => Promise<any>

const red = (s: string) => `\x1b[31m${s}\x1b[0m`
const green = (s: string) => `\x1b[32m${s}\x1b[0m`
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`

async function run(): Promise<void> {
  const task = process.env.EXIS_DB_TASK as DatabaseTaskName
  const rawTaskFile = process.env.EXIS_DB_TASK_FILE
  const rawEntryFile = process.env.EXIS_ENTRY_FILE
  if (!task || !rawTaskFile || !rawEntryFile) {
    throw new Error(
      'EXIS_DB_TASK, EXIS_DB_TASK_FILE and EXIS_ENTRY_FILE must be set'
    )
  }
  // Every app file below is imported under its real spelling
  const cwd = canonicalizeCwd()
  const taskFile = canonicalPath(rawTaskFile)
  const entryFile = canonicalPath(rawEntryFile)
  const rel = path.relative(cwd, taskFile).replace(/\\/g, '/')

  const { loadEnv } = await import('../config/env.js')
  loadEnv(cwd, process.env.EXIS_DB_MODE || undefined)

  try {
    const { registerPathAliasLoader } = await import('./resolve-aliases.js')
    registerPathAliasLoader(cwd)
  } catch {
    // the build output has its aliases rewritten already
  }

  // A wrong setting fails here, before any app code runs
  const { loadConfig } = await import('../config/config.js')
  await loadConfig(cwd)

  // src/config/env next to src/http, the same file `exisjs start` loads
  const rootDir = path.dirname(path.dirname(entryFile))
  for (const ext of ['.ts', '.js']) {
    const envFile = path.join(rootDir, 'config', 'env' + ext)
    if (fs.existsSync(envFile)) {
      await dynamicImport(pathToFileURL(envFile).href)
      break
    }
  }

  const { resolveAppFromModule } = await import('../server/resolve-app.js')
  const app = await resolveAppFromModule(
    await dynamicImport(pathToFileURL(entryFile).href)
  )
  if (!app) {
    throw new Error(
      `${path.relative(cwd, entryFile).replace(/\\/g, '/')} does not export an app (export default exis({ ... }))`
    )
  }

  // A one-off process: scheduled jobs must not fire while the step runs
  app.cron.autoStart = false
  await app.create()
  if (typeof app.onStartHook === 'function') await app.onStartHook(app)

  // Imported before connecting: a database registered when this module (or
  // a file it imports) loads connects with the rest
  const mod = await dynamicImport(pathToFileURL(taskFile).href)
  const step =
    typeof mod?.default === 'function'
      ? mod.default
      : typeof mod?.default?.default === 'function'
        ? mod.default.default
        : null
  if (!step) {
    throw new Error(
      `${rel} must export a default function: export default async function ${task}(ctx) { ... }`
    )
  }

  if (DatabaseManager.size > 0) {
    await DatabaseManager.connectAll(app.log)
  } else {
    console.warn(
      dim(
        `[exis] No databases are registered (registerDatabase()); running ${rel} anyway.`
      )
    )
  }

  console.log(dim(`[exis] db ${task}: running ${rel}`))
  const started = Date.now()
  const context: DatabaseTaskContext = { app, log: app.log, task }
  await step(context)
  console.log(green(`✓ db ${task} finished in ${Date.now() - started} ms`))
}

async function main(): Promise<void> {
  let code = 0
  try {
    await run()
  } catch (err: any) {
    code = 1
    const error = err instanceof Error ? err : new Error(String(err))
    const task = process.env.EXIS_DB_TASK ?? 'task'
    console.error(red(`✗ exisjs db ${task} failed: ${error.message}`))
    if (process.env.NODE_ENV !== 'production' && error.stack) {
      console.error(dim(error.stack.split('\n').slice(1).join('\n')))
    }
  }
  try {
    await DatabaseManager.disconnectAll()
  } catch (err: any) {
    console.error(red(`✗ Failed to disconnect: ${err?.message ?? err}`))
    code = 1
  }
  // Drivers and timers the app started may keep the event loop alive
  process.exit(code)
}

main()
