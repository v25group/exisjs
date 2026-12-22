import type { ExisPlugin, ExisPluginInstance } from '../plugin/types'
import type { SslConfig } from '../types'

// ─── Config Types ─────────────────────────────────────────────────────────────

export type CorsOriginCallback = (err: Error | null, allow?: boolean) => void

export type CorsOriginFn = (
  origin: string,
  callback?: CorsOriginCallback
) => boolean | Promise<boolean> | void

export interface CorsConfig {
  origin?: boolean | string | RegExp | (string | RegExp)[] | CorsOriginFn
  methods?: string[]
  allowedHeaders?: string[]
  exposedHeaders?: string[]
  credentials?: boolean
  maxAge?: number
  preflightContinue?: boolean
}

export interface LoggerConfig {
  level?: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'
  pretty?: boolean
  redact?: string[]
  /**
   * Paths whose successful requests log at `debug`, like the built-in health
   * probes: a custom probe, an uptime monitor's URL
   */
  quietPaths?: string[]
}

// ─── Logger Types ─────────────────────────────────────────────────────────────

export interface LogFn {
  (msg: string, ...args: unknown[]): void
  (obj: Record<string, unknown>, msg?: string, ...args: unknown[]): void
}

export interface Logger {
  fatal: LogFn
  error: LogFn
  warn: LogFn
  info: LogFn
  debug: LogFn
  trace: LogFn
  silent: LogFn
  child(bindings: Record<string, unknown>): Logger
  level: string
}

export interface HelmetConfig {
  enabled?: boolean
  /** On by default (same-origin policy). A string is used verbatim (may contain `{nonce}`); `false` sends none. */
  contentSecurityPolicy?: boolean | string
  xFrameOptions?: 'DENY' | 'SAMEORIGIN'
  hsts?: boolean | { maxAge: number; includeSubDomains: boolean }
  noSniff?: boolean
  xssFilter?: boolean
  hidePoweredBy?: boolean
  /** Default `'same-origin'`; `false` sends none. */
  crossOriginOpenerPolicy?:
    false | 'same-origin' | 'same-origin-allow-popups' | 'unsafe-none'
  /**
   * Default `'same-site'`. Use `'cross-origin'` for files other sites embed;
   * `false` sends none.
   */
  crossOriginResourcePolicy?:
    false | 'same-origin' | 'same-site' | 'cross-origin'
}

/** What a blank string in an optional or nullable field of a JSON body becomes */
export type BlankStrings = 'keep' | 'null' | 'omit'

export interface ValidationConfig {
  /**
   * `'keep'` (default): a blank string (`""` or whitespace only) stays as
   * sent. `'null'`: it becomes `null` when the field is nullable, else it is
   * left out. `'omit'`: it is left out, as if not sent. Required fields are
   * never changed. Applies to object fields at every depth, not to array
   * items. A route can override it with its own `blankStrings`. Query
   * strings, forms and environment variables always treat a blank as left out.
   */
  blankStrings?: BlankStrings
}

export interface KeepAliveConfig {
  timeoutMs?: number
  headersTimeoutMs?: number
  maxRequests?: number
}

export interface TelemetryConfig {
  enabled: boolean
  serviceName?: string
  exporter?: 'otlp' | 'console'
  endpoint?: string
}

export interface MetricsConfig {
  enabled: boolean
  path?: string // default '/metrics'
}

export interface HealthCheckConfig {
  enabled: boolean
  /** Liveness: the process answers. Default '/_health' */
  path?: string
  /**
   * Readiness: `checks` pass, registered databases are healthy and the app is
   * not shutting down; 503 otherwise. Default '/_ready'; `false` disables it.
   */
  readyPath?: string | false
  /**
   * On shutdown, how long `/_ready` answers 503 while the server still
   * accepts requests, before it closes the listener. Set it to at least
   * your load balancer's or readinessProbe's check interval. Default 2000
   * in production, 0 otherwise.
   */
  drainMs?: number
  checks?: (() => Promise<boolean>)[]
}

import type { SwaggerConfig } from '../swagger/types'

export type { SwaggerConfig } from '../swagger/types'

export interface WatchConfig {
  /** Directories or files to watch for hot reloads (e.g. ['src', '.env']) */
  paths?: string[]
  /** Additional files, directories, or regex patterns to ignore */
  ignore?: (string | RegExp)[]
  /** Explicit allowed file extensions that trigger reloads (defaults to ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']) */
  extensions?: string[]
  /** Debounce interval in milliseconds before reloading the server (default: 250ms) */
  debounceMs?: number
}

export interface DevConfig {
  /** Directories or files to watch during development */
  watch?: string[]
  /** Additional files, directories, or regex patterns to ignore */
  ignored?: (string | RegExp)[]
  /** Enables filesystem polling for cross-platform/Windows NTFS reliability */
  usePolling?: boolean
  /** Polling interval in milliseconds */
  interval?: number
  /** Polling binary interval in milliseconds */
  binaryInterval?: number
  /** Explicit allowed file extensions that trigger reloads */
  extensions?: string[]
  /** Debounce interval in milliseconds before reloading the server */
  debounceMs?: number
  /**
   * Load each route file on its first request (default `true`). Set to `false`
   * to load every route at startup, as `exisjs start` does.
   */
  lazyRoutes?: boolean
  /**
   * When the port is taken at start, stop with an error that names the
   * program holding it, instead of using the next free port (default `false`).
   * Either way the port never changes on a reload.
   */
  strictPort?: boolean
}

export interface ExisConfig {
  port?: number
  host?: string
  cors?: CorsConfig | boolean
  logger?: LoggerConfig | boolean
  telemetry?: TelemetryConfig | boolean
  metrics?: MetricsConfig | boolean
  healthcheck?: HealthCheckConfig | boolean
  docs?: SwaggerConfig | boolean
  swagger?: SwaggerConfig | boolean
  helmet?: HelmetConfig | boolean
  /**
   * Which proxy headers to believe for `req.ip`, `req.protocol` and `req.host`:
   * `'cloudflare'` behind Cloudflare, a hop count behind your own proxies,
   * `{ header: 'x-real-ip' }` for a proxy that sets one named header
   */
  trustProxy?: import('../server/helpers/ip').TrustProxy
  /** Route access rules (`@Roles`, `@Permissions`, functional `roles` / `permissions`) */
  authorization?: import('../router/authorize').AuthorizationConfig
  /** Error response options */
  errors?: import('../error/errors').ErrorHandlerOptions
  bodyLimit?: number // bytes, default 10mb
  /**
   * How deeply arrays and objects may nest in a JSON body. Default `100`,
   * MongoDB's own limit for a document. A deeper body is refused with `400`
   * (`JSON_TOO_DEEP`) before it is parsed, so a small body nested thousands
   * of levels deep can't overflow the stack in a recursive walk (validation,
   * sanitizers, an app's own deep clone). `false` turns the check off.
   */
  jsonDepthLimit?: number | false
  /**
   * Milliseconds a client has to send the whole request, headers and body.
   * Default `60_000`. A client that sends a body a few bytes at a time is
   * cut off after this, instead of holding a connection for Node's default
   * 5 minutes. Raise it for large uploads over slow links; `0` turns it off.
   */
  requestTimeout?: number
  /** How request bodies are validated */
  validation?: ValidationConfig
  env?: 'development' | 'production' | 'test'
  compression?: boolean
  blockProbes?: boolean | import('../middleware/security').BlockProbesOptions
  blockSuspiciousProbes?:
    boolean | import('../middleware/security').BlockProbesOptions
  keepAlive?: KeepAliveConfig | boolean
  ssl?: SslConfig
  http2?: boolean // Default true when SSL is provided
  redirectHttp?: boolean | number // If true, redirects port 80 to HTTPS port. If number, redirects that specific port.
  etag?: boolean // Default false. Set to true to enable ETag generation for all responses.
  workers?: number | 'safe' | 'max' // @deprecated Use cluster.workers instead
  cluster?: {
    workers?: number | 'auto' | 'safe' | 'max' // Number of CPU workers for cluster. 'auto' or 'max' uses all cores.
  }
  debugRouting?: boolean // Enables detailed logging of the resolved route file and applied boundaries for every incoming request
  asyncContext?: boolean // Enables AsyncLocalStorage for global getContext() (adds ~10% overhead). Default false.
  transformResponse?: boolean | ((data: any, req: any, res: any) => any) // Optional global envelope format (e.g. { success: true, data, timestamp })
  /**
   * Defines the HTTP server backend.
   * 'node' uses the native Node.js HTTP module.
   * 'bun' uses Bun's native HTTP module for significantly higher throughput.
   * 'auto' will use Bun if detected, otherwise Node.
   */
  server?: 'auto' | 'node' | 'bun' | 'uws'

  /**
   * Limits how many requests the app handles at once. Requests over
   * `maxConcurrent` wait in this process (up to `maxQueue`, for at most
   * `timeoutMs`), then get 503. Unknown keys and drivers stop the start.
   */
  queue?: {
    /** Only `'memory'`: waiting requests live in this process */
    driver?: 'memory'
    /** Requests handled at once. Default 1000 */
    maxConcurrent?: number
    /** Requests allowed to wait. Default 500 */
    maxQueue?: number
    /** How long a request may wait, in ms. Default 10000 */
    timeoutMs?: number
  }
  /**
   * Where `@Cacheable` keeps results. Default: an in-memory cache per
   * process. Pass a shared store (for example from `@exisjs/redis`) so every
   * instance sees the same cache and `@CacheEvict` reaches all of them.
   */
  cache?: {
    store?: import('../middleware/cache-store').CacheStore
  }
  /**
   * Under `NODE_ENV=production`, one warning at start lists the in-memory
   * stores in use (rate limit, idempotency, cron lock, cache), since their
   * state is not shared between instances. Default true; set false when the
   * app runs as a single instance.
   */
  memoryStoreWarning?: boolean
  watch?: WatchConfig
  dev?: DevConfig
  plugins?: (ExisPlugin | ExisPluginInstance)[]
  test?: {
    include?: string[]
    exclude?: string[]
    setupFiles?: string[]
    concurrency?: boolean | number
    coverage?: boolean
  }
}
