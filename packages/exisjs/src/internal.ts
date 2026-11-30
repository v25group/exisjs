/**
 * Runtime pieces used by `@exisjs/cli` (`exisjs/internal`).
 *
 * Not part of the public API: names and signatures may change in any
 * release. The CLI is versioned together with this package.
 */
import path from 'node:path'

import { canonicalPath } from './lib/canonical-path'
export { canonicalPath, canonicalizeCwd } from './lib/canonical-path'
export { loadConfig } from './config/config'
export { loadEnv, parseEnv } from './config/env'
export { App, setActiveAppInstance } from './server/app'
export {
  RouteScanner,
  routeParadigm,
  mixedParadigmMessage,
} from './router/route-scanner'
export {
  ROUTE_CONFLICT,
  assertOneBoundaryFilePerFolder,
  assertOneRouteFilePerFolder,
  isBoundaryFile,
  isRouteFile,
} from './router/scanner'
export { describeAccess } from './router/authorize'
export {
  ROUTE_AUDIT_FILE,
  auditRouteTable,
  loadRouteAudit,
} from './router/route-audit'
export { formatCliError, formatDevError } from './error/overlay'
export {
  registerPathAliasLoader,
  resolvePathAliases,
} from './lib/resolve-aliases'
export { getFormattedTime } from './utils/time'
export { startBuiltServer, type StartOptions } from './lib/start-command'
export {
  DB_TASK_PATH,
  DB_TASKS,
  dbTaskEnv,
  findDbTaskFiles,
  runBuiltDbTask,
  type DbTaskFiles,
} from './lib/db-command'

/** The production server entry (`exisjs/start`) */
export const START_SERVER_PATH = canonicalPath(
  path.join(__dirname, 'lib', 'start-server.js')
)

/** The `node:test` reporter used by `exisjs test` */
export const TEST_REPORTER_PATH = path.join(
  __dirname,
  'testing',
  'reporter.mjs'
)

/** Preloaded into each test process: fails a file whose process doesn't exit */
export const TEST_EXIT_WATCH_PATH = path.join(
  __dirname,
  'testing',
  'exit-watch.mjs'
)

/** The installed runtime version, which the CLI must match */
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const RUNTIME_VERSION: string = require('../package.json').version
