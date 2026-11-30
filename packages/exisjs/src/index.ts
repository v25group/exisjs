import './config/env'

// ─── Core ─────────────────────────────────────────────────────────────────────
export { defineApp as exis } from './server/define'
export { type App, getActiveApp } from './server/app'
export { defineConfig } from './config/config'
export { isDevReload } from './server/dev-reload'
export { parseEnv, loadEnv } from './config/env'

// ─── Response Utilities ───────────────────────────────────────────────────────
export {
  success,
  created,
  accepted,
  noContent,
  error,
  problem,
  paginate,
  getPaginationSkip,
  json,
  redirect,
  HttpStatus,
  getStatusText,
  isSuccessStatus,
  isRedirectStatus,
  isClientError,
  isServerError,
  ExisResponse,
  SSEStream,
  formatSSEEvent,
  type SuccessResponse,
  type ErrorResponse,
  type ApiResponse,
  type PaginationMeta,
  type PaginatedResponse,
  type ProblemDetails,
  type ResponseHeaders,
  type HttpStatusCode,
  type SSEMessage,
  type SSEOptions,
  type CookieOptions,
} from './response'

// ─── Circuit Breaker ───────────────────────────────────────────────────────

export {
  CircuitBreaker,
  CircuitBreakerError,
  CircuitState,
} from './utils/circuit-breaker'

// ─── Types ────────────────────────────────────────────────────────────────────
export type {
  ExisConfig,
  ExisPlugin,
  ExisPluginInstance,
  Logger,
  CorsConfig,
  LoggerConfig,
  HookRequest,
} from './types'

/**
 * The authenticated user on `req.user`. Describe your own with module
 * augmentation:
 *
 * ```ts
 * declare module 'exisjs' {
 *   interface ExisUser { id: string; roles: string[]; permissions: string[] }
 * }
 * ```
 */
export type { ExisUser, ExisTypeOptions, RequestUser } from './router/types'
export { requireUser } from './router/authorize'
