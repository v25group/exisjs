import type { ExisConfig } from '../types'
import path from 'node:path'
import fs from 'node:fs'
import { logger } from '../logger'
import { DEFAULT_JSON_DEPTH_LIMIT } from '../server/helpers/json'

// ─── defineConfig ─────────────────────────────────────────────────────────────

export function defineConfig(config: ExisConfig): ExisConfig {
  return config
}

// ─── Default Config ───────────────────────────────────────────────────────────

export type ResolvedConfig = Omit<
  Required<ExisConfig>,
  | 'ssl'
  | 'queue'
  | 'watch'
  | 'dev'
  | 'transformResponse'
  | 'blockProbes'
  | 'blockSuspiciousProbes'
  | 'authorization'
  | 'errors'
  | 'cache'
> & {
  cache?: ExisConfig['cache']
  ssl?: ExisConfig['ssl']
  queue?: ExisConfig['queue']
  watch?: ExisConfig['watch']
  dev?: ExisConfig['dev']
  transformResponse?: ExisConfig['transformResponse']
  blockProbes?: ExisConfig['blockProbes']
  blockSuspiciousProbes?: ExisConfig['blockSuspiciousProbes']
  authorization?: ExisConfig['authorization']
  errors?: ExisConfig['errors']
}

export const defaultConfig: ResolvedConfig = {
  port: 4000,
  host: '0.0.0.0',

  http2: true,
  redirectHttp: false,
  etag: false,
  telemetry: {
    enabled: false,
    exporter: 'console',
  },
  metrics: {
    enabled: false,
    path: '/metrics',
  },
  healthcheck: {
    enabled: false,
    path: '/_health',
    checks: [],
  },
  docs: {
    enabled: false,
    path: '/docs',
    specPath: '/docs/json',
    title: 'ExisJS API Documentation',
    version: '1.0.0',
    description:
      'Auto-generated API documentation with native schema validation',
  },
  swagger: undefined as any,
  // Off until an app lists its origins: '*' would let any site read whatever a
  // visitor's network can reach, such as an API limited by ipFilter or a VPN
  cors: false,
  logger: false,
  helmet: { enabled: true },
  trustProxy: false,
  bodyLimit: 10 * 1024 * 1024,
  jsonDepthLimit: DEFAULT_JSON_DEPTH_LIMIT as number | false,
  requestTimeout: 60_000,
  validation: { blankStrings: 'keep' },
  // Only an explicit NODE_ENV=development exposes error details; `exisjs dev` sets it
  env: (process.env.NODE_ENV as ExisConfig['env']) ?? 'production',
  compression: false,
  keepAlive: false,
  server: 'auto' as 'auto' | 'node' | 'bun' | 'uws', // Auto-detect backend

  test: undefined as any,
  plugins: [],
  workers: 1,
  cluster: { workers: 1 },
  debugRouting: false,
  asyncContext: false,
  transformResponse: false,
  memoryStoreWarning: true,
}

// ─── Deep merge ───────────────────────────────────────────────────────────────

export function mergeConfig(
  base: ResolvedConfig,
  override: ExisConfig
): ResolvedConfig {
  const result = { ...base }

  for (const key of Object.keys(override) as (keyof ExisConfig)[]) {
    const val = override[key]
    if (val === null) {
      logger.warn(
        `Config override for '${key}' is null. Treating as false (disabled).`
      )
      ;(result as Record<string, unknown>)[key] = false
    } else if (val === false) {
      // user explicitly disabled this feature
      ;(result as Record<string, unknown>)[key] = false
    } else if (typeof val === 'object' && !Array.isArray(val) && val !== null) {
      const baseVal = (base as Record<string, unknown>)[key]
      if (typeof baseVal === 'object' && baseVal !== null) {
        ;(result as Record<string, unknown>)[key] = {
          ...(baseVal as object),
          ...(val as object),
        }
      } else {
        ;(result as Record<string, unknown>)[key] = val
      }
    } else if (key === 'plugins' && Array.isArray(val)) {
      // Plugins accumulate: those from exis.config.ts and those passed to
      // exis({ plugins }) are all registered, instead of one list replacing
      // the other
      const existing = Array.isArray(base.plugins) ? base.plugins : []
      result.plugins = [
        ...existing,
        ...val.filter((p) => !existing.includes(p)),
      ]
    } else {
      ;(result as Record<string, unknown>)[key] = val
    }
  }

  result.port =
    typeof result.port === 'number' && !isNaN(result.port) ? result.port : 4000

  // Fail loudly: a limit that silently does nothing is worse than none
  const depth = result.jsonDepthLimit
  if (depth !== false && !(Number.isInteger(depth) && depth > 0)) {
    throw new Error(
      `[ExisJS Config] jsonDepthLimit must be a whole number above 0, or false to turn the check off. Got ${JSON.stringify(depth)}.`
    )
  }

  return result
}

// ─── Config Loader (reads exis.config.ts at runtime) ───────────────────────
// ─── Config Loader (reads exis.config.ts at runtime) ───────────────────────
import { pathToFileURL } from 'node:url'
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_SERVER,
  PHASE_TEST,
} from '../config/constants'

export async function loadConfig(
  cwd: string = process.cwd()
): Promise<ResolvedConfig> {
  const isProd = process.env.NODE_ENV === 'production'
  const candidates = isProd
    ? [
        path.join(cwd, '.exis', 'server', 'exis.config.js'),
        path.join(cwd, 'dist', 'exis.config.js'),
        path.join(cwd, 'exis.config.js'),
        path.join(cwd, 'exis.config.ts'),
      ]
    : [
        path.join(cwd, 'exis.config.ts'),
        path.join(cwd, 'exis.config.js'),
        path.join(cwd, '.exis', 'server', 'exis.config.js'),
        path.join(cwd, 'dist', 'exis.config.js'),
      ]

  async function fileExists(p: string): Promise<boolean> {
    try {
      await fs.promises.access(p)
      return true
    } catch {
      return false
    }
  }

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      try {
        // use Function to bypass TypeScript's import() -> require() transpilation in CommonJS
        const dynamicImport = new Function(
          'specifier',
          'return import(specifier)'
        )
        const mod = await dynamicImport(pathToFileURL(candidate).href)
        const userConfigRaw = mod.default ?? mod
        let userConfig: ExisConfig

        if (typeof userConfigRaw === 'function') {
          const phase =
            process.env.NODE_ENV === 'test'
              ? PHASE_TEST
              : process.env.NODE_ENV === 'production'
                ? PHASE_PRODUCTION_SERVER
                : PHASE_DEVELOPMENT_SERVER
          userConfig = await userConfigRaw(phase, { defaultConfig })
        } else {
          userConfig = userConfigRaw
        }

        if (typeof userConfig !== 'object' || userConfig === null) {
          logger.warn(
            'Invalid config file — expected an object. Using defaults.'
          )
          return defaultConfig
        }

        return mergeConfig(defaultConfig, userConfig)
      } catch (err: any) {
        if (err?.code === 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG') {
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const mod = require(candidate)
            const userConfigRaw = mod.default ?? mod
            let userConfig: ExisConfig

            if (typeof userConfigRaw === 'function') {
              const phase =
                process.env.NODE_ENV === 'test'
                  ? PHASE_TEST
                  : process.env.NODE_ENV === 'production'
                    ? PHASE_PRODUCTION_SERVER
                    : PHASE_DEVELOPMENT_SERVER
              userConfig = await userConfigRaw(phase, { defaultConfig })
            } else {
              userConfig = userConfigRaw
            }
            return mergeConfig(defaultConfig, userConfig)
          } catch {
            // fallback failed, continue to standard error logging
          }
        }
        logger.warn(
          { err, candidate },
          `Failed to load config from ${candidate}`
        )
      }
    }
  }

  return defaultConfig
}
