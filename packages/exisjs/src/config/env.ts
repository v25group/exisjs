import * as fs from 'node:fs'
import * as path from 'node:path'
import * as dotenv from 'dotenv'
import { expand as dotenvExpand } from 'dotenv-expand'
import { logger } from '../logger'

export type Env = Record<string, string | undefined>
export type LoadedEnvFiles = {
  path: string
  contents: string
  env: Env
}[]

export let initialEnv: Env | undefined = undefined
let combinedEnv: Env | undefined = undefined
let parsedEnv: Env | undefined = undefined
let cachedLoadedEnvFiles: LoadedEnvFiles = []
let _previousLoadedEnvFiles: LoadedEnvFiles = []
// Keys (and values) taken from .env files by the last load
const fileKeys = new Map<string, string>()

/**
 * True when `EXIS_NO_ENV_FILE` is set (`1` or `true`): no `.env*` file is
 * read, for containers whose environment comes from the platform.
 * `exisjs start --no-env-file` sets it.
 */
export function isEnvFileDisabled(): boolean {
  const value = process.env.EXIS_NO_ENV_FILE
  return value === '1' || value === 'true'
}

function replaceProcessEnv(sourceEnv: Env) {
  Object.keys(process.env).forEach((key) => {
    if (key.startsWith('__EXIS_') || key.startsWith('EXIS_')) {
      return
    }
    // A key present in the source stays, even with an empty value: a variable
    // that is set always wins over the .env files, as in dotenv and Next.js
    if (sourceEnv[key] === undefined) {
      delete process.env[key]
    }
  })
  Object.entries(sourceEnv).forEach(([key, value]) => {
    if (value !== undefined) {
      process.env[key] = value
    }
  })
}

export function processEnv(
  loadedEnvFiles: LoadedEnvFiles,
  dir?: string,
  forceReload = false
) {
  if (forceReload) {
    delete process.env.__EXIS_PROCESSED_ENV
  }

  if (!initialEnv) {
    initialEnv = Object.assign({}, process.env)
  }

  if (
    !forceReload &&
    (process.env.__EXIS_PROCESSED_ENV || loadedEnvFiles.length === 0)
  ) {
    return [process.env as Env]
  }

  process.env.__EXIS_PROCESSED_ENV = 'true'

  // Everything in process.env that did not come from a .env file wins over
  // the files, even a variable set to an empty string
  const origEnv = Object.assign({}, process.env)
  const parsed: dotenv.DotenvParseOutput = {}
  // dotenv-expand writes every parsed key into the env object it is given
  // (and treats '' as unset), so give it a copy: the real process.env must
  // keep a variable that is set, even to an empty string
  const expandEnv: Env = Object.assign({}, process.env)
  for (const envFile of loadedEnvFiles) {
    try {
      let result: any = {}
      result.parsed = dotenv.parse(envFile.contents)
      result = dotenvExpand({ ...result, processEnv: expandEnv })
      for (const key of Object.keys(result.parsed || {})) {
        if (
          typeof parsed[key] === 'undefined' &&
          typeof origEnv[key] === 'undefined'
        ) {
          parsed[key] = result.parsed[key]
        }
      }
      envFile.env = result.parsed || {}
    } catch (err) {
      logger.error(
        { err, file: path.join(dir || '', envFile.path) },
        'Failed to load env'
      )
    }
  }

  for (const [key, value] of Object.entries(parsed)) {
    fileKeys.set(key, value)
  }
  return [Object.assign(process.env, parsed), parsed]
}

/**
 * Removes the keys a previous load took from .env files, so a reload sees
 * edited values. A key the user set (in the shell, a parent process or code)
 * was never recorded, and a file key the code changed since is left alone.
 */
function unloadFileKeys() {
  for (const [key, value] of fileKeys) {
    if (process.env[key] === value) delete process.env[key]
  }
  fileKeys.clear()
}

export function resetEnv() {
  if (initialEnv) {
    replaceProcessEnv(initialEnv)
  }
  fileKeys.clear()
}
/**
 * Automatically loads .env files into process.env.
 *  * Looks for .env in the current working directory, expanding variables
 * and respecting environment overrides (.env.[mode].local > .env.local > .env.[mode] > .env).
 */

export function loadEnv(
  dir: string = process.cwd(),
  mode?: string,
  forceReload = false
): {
  combinedEnv: Env
  parsedEnv: Env | undefined
  loadedEnvFiles: LoadedEnvFiles
} {
  if (!initialEnv) {
    initialEnv = Object.assign({}, process.env)
  }
  if (combinedEnv && !forceReload) {
    return { combinedEnv, parsedEnv, loadedEnvFiles: cachedLoadedEnvFiles }
  }
  unloadFileKeys()
  _previousLoadedEnvFiles = cachedLoadedEnvFiles
  cachedLoadedEnvFiles = []
  const currentMode = mode || process.env.NODE_ENV || 'development'

  // Same files and order as Next.js. Only the current mode's files are read:
  // production never reads .env.development*, and test skips .env.local
  const dotenvFiles = isEnvFileDisabled()
    ? []
    : ([
        `.env.${currentMode}.local`,
        currentMode !== 'test' && `.env.local`,
        `.env.${currentMode}`,
        '.env',
      ].filter(Boolean) as string[])
  for (const envFile of dotenvFiles) {
    const dotEnvPath = path.join(dir, envFile)
    try {
      if (!fs.existsSync(dotEnvPath)) {
        continue
      }

      const stats = fs.statSync(dotEnvPath)
      if (!stats.isFile() && !stats.isFIFO()) {
        continue
      }
      const contents = fs.readFileSync(dotEnvPath, 'utf8')
      cachedLoadedEnvFiles.push({
        path: envFile,
        contents,
        env: {},
      })
    } catch (err: any) {
      if (err.code !== 'ENOENT') {
        logger.error({ err, file: envFile }, 'Failed to load env')
      }
    }
  }
  const results = processEnv(cachedLoadedEnvFiles, dir, forceReload)
  combinedEnv = results[0] as Env
  parsedEnv = results[1] as Env
  return { combinedEnv, parsedEnv, loadedEnvFiles: cachedLoadedEnvFiles }
}
/**
 * Parses a string containing .env formatted content natively for simple use-cases.
 * This does NOT expand variables. Use `loadEnv` for standard behavior.
 */
export function parseEnv(src: string): Record<string, string> {
  return dotenv.parse(src)
}
