// `exisjs db sync` / `exisjs db seed`: the deploy steps that create indexes
// and insert default data once per release, instead of in every instance's
// `onStart`. The built variant lives in the runtime, like `exisjs start`, so
// a production install without @exisjs/cli can run it after `exisjs build`.
import path from 'node:path'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import type { DatabaseTaskName } from '../database/task'
import { canonicalPath } from './canonical-path'

/** The process script that boots the app and runs one step */
export const DB_TASK_PATH = canonicalPath(path.join(__dirname, 'db-task.js'))

export const DB_TASKS: readonly DatabaseTaskName[] = ['sync', 'seed']

export interface DbTaskFiles {
  /** The server entry: src/http/server.ts, or its build output */
  entry: string
  /** src/database/<task>.ts, or its build output */
  task: string
}

const SOURCE_EXTENSIONS = ['.ts', '.mts', '.js', '.mjs']
const BUILT_EXTENSIONS = ['.js', '.mjs']

/**
 * Finds the server entry and `database/<task>` next to its `http/` folder.
 * `built` looks in the `exisjs build` output (.exis/server) instead of the
 * source. Returns a message instead of files when one is missing.
 */
export function findDbTaskFiles(
  cwd: string,
  task: DatabaseTaskName,
  built: boolean
): DbTaskFiles | { error: string } {
  cwd = canonicalPath(cwd)
  const base = built ? path.join(cwd, '.exis', 'server') : cwd
  const extensions = built ? BUILT_EXTENSIONS : SOURCE_EXTENSIONS
  const find = (stem: string) =>
    extensions
      .map((ext) => path.join(base, stem + ext))
      .find((file) => fs.existsSync(file))

  const rootDir = ['src', '.'].find((dir) =>
    find(path.join(dir, 'http', 'server'))
  )
  if (!rootDir) {
    return {
      error: built
        ? 'No build output found (.exis/server/src/http/server.js). Run `exisjs build` first.'
        : 'Could not find the server entry (src/http/server.ts).',
    }
  }
  const entry = find(path.join(rootDir, 'http', 'server'))!
  const taskFile = find(path.join(rootDir, 'database', task))
  if (!taskFile) {
    const expected = path
      .join(rootDir, 'database', `${task}.${built ? 'js' : 'ts'}`)
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
    return {
      error: built
        ? `No .exis/server/${expected} in the build output. Create src/database/${task}.ts with a default-exported function, then run \`exisjs build\`.`
        : `No ${expected} found. Create it with a default-exported async function; see \`exisjs db --help\`.`,
    }
  }
  return { entry, task: taskFile }
}

/** Environment for the process that runs `DB_TASK_PATH` */
export function dbTaskEnv(
  task: DatabaseTaskName,
  files: DbTaskFiles,
  mode?: string
): Record<string, string> {
  const env: Record<string, string> = {
    EXIS_DB_TASK: task,
    EXIS_DB_TASK_FILE: files.task,
    EXIS_ENTRY_FILE: files.entry,
  }
  if (mode) env.EXIS_DB_MODE = mode
  return env
}

export interface DbCommandOptions {
  mode?: string
}

// tsc compiles import() to require() for CommonJS; the build may be ESM
const importModule = new Function('specifier', 'return import(specifier)') as (
  specifier: string
) => Promise<unknown>

/**
 * Runs a step against the built app in this process (the runtime's
 * `exisjs db <task>`, when @exisjs/cli is not installed).
 */
export async function runBuiltDbTask(
  task: string,
  options: DbCommandOptions = {}
): Promise<void> {
  if (!DB_TASKS.includes(task as DatabaseTaskName)) {
    console.error(
      `\x1b[31m✗\x1b[0m Unknown step "exisjs db ${task}". Use: exisjs db sync | exisjs db seed`
    )
    process.exit(1)
  }
  const files = findDbTaskFiles(process.cwd(), task as DatabaseTaskName, true)
  if ('error' in files) {
    console.error(`\x1b[31m✗\x1b[0m exisjs db ${task}: ${files.error}`)
    process.exit(1)
  }
  if (!process.env.NODE_ENV) process.env.NODE_ENV = 'production'
  Object.assign(
    process.env,
    dbTaskEnv(task as DatabaseTaskName, files, options.mode)
  )
  await importModule(pathToFileURL(DB_TASK_PATH).href)
}
