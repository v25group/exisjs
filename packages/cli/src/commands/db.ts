import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  DB_TASK_PATH,
  DB_TASKS,
  dbTaskEnv,
  findDbTaskFiles,
} from 'exisjs/internal'
import { error } from '../utils'

export interface DbOptions {
  /** Run the `exisjs build` output (.exis/server) instead of the source */
  built?: boolean
  mode?: string
}

type DbTask = (typeof DB_TASKS)[number]

/**
 * `exisjs db sync` / `exisjs db seed`: runs src/database/<task>.ts once, as a
 * deploy step, with the app's env, config and registered databases.
 *
 * From the source (TypeScript, through tsx) by default; from the build
 * output with `--built`, or when there is no source (a production image).
 */
export async function dbCommand(
  task: string,
  options: DbOptions = {},
  cwd: string = process.cwd()
): Promise<void> {
  if (!DB_TASKS.includes(task as DbTask)) {
    error(
      `Unknown step "exisjs db ${task}". Use: exisjs db sync | exisjs db seed`
    )
    process.exit(1)
  }

  const built =
    options.built ||
    // No source next to the build: a production image that ships .exis only
    (!hasSource(cwd) && fs.existsSync(path.join(cwd, '.exis', 'server')))
  const files = findDbTaskFiles(cwd, task as DbTask, !!built)
  if ('error' in files) {
    error(`exisjs db ${task}: ${files.error}`)
    process.exit(1)
  }

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...dbTaskEnv(task as DbTask, files, options.mode),
  }
  // The same default as `exisjs start` for built output; the source runs
  // with whatever NODE_ENV the shell has, like `exisjs run`
  if (built && !env.NODE_ENV) env.NODE_ENV = 'production'

  const args = built
    ? [DB_TASK_PATH]
    : [require.resolve('tsx/cli'), DB_TASK_PATH]

  const code = await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: 'inherit',
      windowsHide: true,
    })
    child.on('error', (err) => {
      error(`Failed to run exisjs db ${task}: ${err.message}`)
      resolve(1)
    })
    child.on('exit', (exitCode, signal) =>
      resolve(exitCode ?? (signal ? 1 : 0))
    )
  })
  process.exit(code)
}

function hasSource(cwd: string): boolean {
  return ['src/http', 'http'].some((dir) =>
    ['server.ts', 'server.mts', 'server.js', 'server.mjs'].some((file) =>
      fs.existsSync(path.join(cwd, dir, file))
    )
  )
}
