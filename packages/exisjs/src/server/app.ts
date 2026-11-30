import { IncomingMessage, ServerResponse } from 'node:http'
import type { Server as HttpServer } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import type { Http2SecureServer } from 'node:http2'
import { Router } from '../router/router'
import { cors, helmet, compress, requestLogger } from '../middleware/middleware'
import {
  backpressureMiddleware,
  resolveQueueConfig,
} from '../middleware/backpressure'
import {
  MetricsRegistry,
  listenAsWorker,
  render as renderMetrics,
} from './metrics'
import { createErrorHandler } from '../error/errors'
import { defaultConfig, mergeConfig } from '../config/config'
import type { ResolvedConfig } from '../config/config'
import { createLogger, resolveLoggerConfig } from '../utils/logger'
import { getLoggerInstance, isLoggerConfigured } from '../logger'
import { Container } from '../di/container'
import type {
  ProviderToken,
  ProviderDefinition,
  CustomProvider,
} from '../di/container'
import { intercept } from '../middleware/interceptor'

import type {
  Handler,
  ErrorHandler,
  ExisConfig,
  ListenOptions,
  Logger,
  ExisPlugin,
  ExisPluginInstance,
  HookReady,
  HookClose,
  HookRequest,
  HookResponse,
  HookError,
  HookRoute,
} from '../types'

import { ServerBootstrapper } from './bootstrapper'
import { PluginManager } from '../plugin/manager'
import { RouteScanner } from '../router/route-scanner'
import { RequestHandler } from './request-handler'
import { ControllerRegistrar } from '../router/controller-registrar'
import { CronManager } from '../cron/manager'
import { withTimeout, DatabaseManager } from '../database/lifecycle'
import { resolveTrustProxySetting } from './helpers/ip'
import { setCacheStore } from '../middleware/cache-store'

// Same-origin resources only, no plugins, cannot be framed. Pages that need
// more (the /docs UI, the dev error page) send their own policy.
export const DEFAULT_CSP =
  "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'"

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export class App<TRoutes extends Record<string, any> = {}> {
  public bootstrapper!: ServerBootstrapper
  get server() {
    return this.bootstrapper.getServer()
  }
  get redirectServer() {
    return (this.bootstrapper.engine as any).redirectServer
  }
  public router: Router
  public options: ResolvedConfig
  public globalMiddleware: Handler[] = []
  private errorHandlers: ErrorHandler[] = []
  private _configured = false
  private _routesMounted = false
  private _loggerCreated = false

  // ─── Component Managers ───────────────────────────────────────────────────
  public pluginManager: PluginManager
  public routeScanner: RouteScanner
  public requestHandler: RequestHandler
  public controllerRegistrar: ControllerRegistrar
  public cron: CronManager

  get onStartHook() {
    return this.pluginManager.onStartHook
  }
  set onStartHook(cb) {
    this.pluginManager.onStartHook = cb
  }

  get onReadyHook() {
    return this.pluginManager.onReadyHook
  }
  set onReadyHook(cb) {
    this.pluginManager.onReadyHook = cb
  }

  /**
   * The start order every entry point shares: `onStart`, then the databases
   * registered so far connect, then `onReady`. Work that needs a connected
   * database (indexes, cache warm-up) belongs in `onReady`.
   */
  async runStartHooks(): Promise<void> {
    if (typeof this.onStartHook === 'function') await this.onStartHook(this)
    const { DatabaseManager } = await import('../database/lifecycle')
    if (DatabaseManager.size > 0) await DatabaseManager.connectAll(this.log)
    if (typeof this.onReadyHook === 'function') await this.onReadyHook(this)
  }

  get onListenHook() {
    return this.pluginManager.onListenHook
  }
  set onListenHook(cb) {
    this.pluginManager.onListenHook = cb
  }

  get onCloseHook() {
    return this.pluginManager.onCloseHook
  }
  set onCloseHook(cb) {
    this.pluginManager.onCloseHook = cb
  }

  // ─── Lifecycle Hooks Registry ───────────────────────────────────────────────
  get hooks() {
    return this.pluginManager.hooks
  }

  // ─── Public Logger ──────────────────────────────────────────────────────────
  public log!: Logger
  public explicitOptions: ExisConfig = {}

  // ─── Validation ─────────────────────────────────────────────────────────────
  public validatorCompiler?: (req: {
    schema: any
    httpPart: string
  }) => (data: any) => any

  public setValidatorCompiler(
    compiler: (req: { schema: any; httpPart: string }) => (data: any) => any
  ) {
    this.validatorCompiler = compiler
    this.router.validatorCompiler = compiler
    return this
  }

  // ─── Dependency Injection ───────────────────────────────────────────────────
  public container = new Container()

  public get apiDir(): string | null {
    return this.routeScanner.apiDir
  }
  public set apiDir(val: string | null) {
    this.routeScanner.apiDir = val
  }

  constructor(options: ExisConfig = {}) {
    this.explicitOptions = options
    this.options = mergeConfig(defaultConfig, options)
    this.options.trustProxy = resolveTrustProxySetting(options.trustProxy).value
    this.applyCacheStore()
    this.router = new Router()
    this.ensureLogger()

    this.pluginManager = new PluginManager(this)
    this.bootstrapper = new ServerBootstrapper(this)
    this.routeScanner = new RouteScanner(this)
    this.requestHandler = new RequestHandler(this)
    this.controllerRegistrar = new ControllerRegistrar(this)
    this.cron = new CronManager(this)

    this.bootstrapper.onShutdown(() => this.cron.drain())
    this.bootstrapper.onShutdown((signal) =>
      this.container.destroyLifecycle(signal)
    )
  }

  // @Cacheable is a decorator with no app at hand, so the configured store
  // is set for the whole process. Only an explicit store replaces it.
  private applyCacheStore() {
    const store = this.options.cache && this.options.cache.store
    if (store) setCacheStore(store)
  }

  private ensureLogger() {
    if (this._loggerCreated) return
    this._loggerCreated = true

    // If the developer already called configureLogger() or setLogger(),
    // use their instance so everything shares the same output.
    if (isLoggerConfigured()) {
      this.log = getLoggerInstance()
      return
    }

    const loggerOptions = resolveLoggerConfig(this.options.logger)
    if (process.env.__EXIS_REPL || process.env.__EXIS_TEST) {
      loggerOptions.level = 'warn'
    }
    this.log = createLogger(loggerOptions)
  }

  // _initServer logic has been moved to ServerBootstrapper

  // ─── Lifecycle Hooks Registration ───────────────────────────────────────────
  onReady(cb: HookReady): this {
    this.pluginManager.onReady(cb)
    return this
  }
  onClose(cb: HookClose): this {
    this.pluginManager.onClose(cb)
    return this
  }
  onRequest(cb: HookRequest): this {
    this.pluginManager.onRequest(cb)
    return this
  }
  onResponse(cb: HookResponse): this {
    this.pluginManager.onResponse(cb)
    return this
  }
  onError(cb: HookError): this {
    this.pluginManager.onError(cb)
    return this
  }
  onRoute(cb: HookRoute): this {
    this.pluginManager.onRoute(cb)
    return this
  }

  // ─── Introspection ──────────────────────────────────────────────────────────

  getRoutes(): import('../types').Route[] {
    return this.router.getRoutes()
  }

  // ─── Plugin System ──────────────────────────────────────────────────────────

  public hasPlugin(name: string): boolean {
    return this.pluginManager.hasPlugin(name)
  }

  public async register<TOptions = Record<string, unknown>>(
    pluginOrInstance: ExisPlugin<TOptions> | ExisPluginInstance | any,
    legacyOptions?: TOptions
  ): Promise<this> {
    await this.pluginManager.register(pluginOrInstance, legacyOptions)
    return this
  }

  // ─── Middleware ─────────────────────────────────────────────────────────────

  use(...handlers: (Handler | ErrorHandler)[]): this {
    for (const h of handlers) {
      if (h.length === 4) {
        this.errorHandlers.push(h as ErrorHandler)
      } else {
        this.globalMiddleware.push(h as Handler)
      }
    }
    return this
  }

  get<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { get: Record<Path, Schema> }> {
    this.router.get(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'GET', path }))
    return this as any
  }

  post<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { post: Record<Path, Schema> }> {
    this.router.post(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'POST', path }))
    return this as any
  }

  put<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { put: Record<Path, Schema> }> {
    this.router.put(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'PUT', path }))
    return this as any
  }

  patch<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { patch: Record<Path, Schema> }> {
    this.router.patch(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'PATCH', path }))
    return this as any
  }

  delete<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { delete: Record<Path, Schema> }> {
    this.router.delete(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'DELETE', path }))
    return this as any
  }

  httpOptions<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { options: Record<Path, Schema> }> {
    this.router.options(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'OPTIONS', path }))
    return this as any
  }

  all<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { all: Record<Path, Schema> }> {
    this.router.all(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'ALL', path }))
    return this as any
  }

  head<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { head: Record<Path, Schema> }> {
    this.router.head(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'HEAD', path }))
    return this as any
  }

  connect<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { connect: Record<Path, Schema> }> {
    this.router.connect(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'CONNECT', path }))
    return this as any
  }

  trace<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { trace: Record<Path, Schema> }> {
    this.router.trace(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'TRACE', path }))
    return this as any
  }

  query<
    Path extends string,
    Schema extends import('../types').RouteSchema<any, any, any, any>,
  >(
    path: Path,
    ...handlers:
      | [
          ...import('../types').Handler<any, any, any>[],
          Schema,
          import('../types').Handler<any, any, any>,
        ]
      | import('../types').RouteHandler<any, any, any, any>[]
  ): App<TRoutes & { query: Record<Path, Schema> }> {
    this.router.query(path, ...(handlers as any))
    this.hooks.route.forEach((hook) => hook({ method: 'QUERY', path }))
    return this as any
  }

  // ─── Mount Sub-Router ─────────────────────────────────────────────────────────

  mount(prefix: string, subRouter: Router): this {
    // copy routes from sub-router with prefix prepended
    for (const route of subRouter.getRoutes()) {
      const newRouter = new Router()
      const method = route.method.toLowerCase() as Lowercase<
        import('../types').HttpMethod
      >
      if (method === 'all') {
        newRouter.all(prefix + route.path, ...(route.handlers as any[]))
      } else {
        ;(newRouter as any)[method](
          prefix + route.path,
          ...(route.handlers as any[])
        )
      }
      for (const r of newRouter.getRoutes()) {
        this.router.addRawRoute(r)
      }
      this.hooks.route.forEach((hook) =>
        hook({ method: route.method, path: prefix + route.path })
      )
    }
    return this
  }

  // ─── Class-Based Controllers Registration ──────────────────────────────────

  public registerControllers(
    controllers: any[],
    basePath = '',
    prefixMiddlewares: any[] = []
  ): this {
    this.controllerRegistrar.registerControllers(
      controllers,
      basePath,
      prefixMiddlewares
    )
    return this
  }

  public getScanner(): RouteScanner {
    return this.routeScanner
  }

  // ─── Functional Controllers Registration ──────────────────────────────────

  public registerFunctionalController(
    config: any,
    basePath = '',
    prefixMiddlewares: any[] = []
  ): this {
    const compiledRouter = this.routeScanner.compileFunctionalController(config)
    this.routeScanner.mountRouteWithSource(
      basePath,
      compiledRouter,
      'functional:controller',
      prefixMiddlewares
    )
    return this
  }

  // ─── Dependency Injection ───────────────────────────────────────────────────

  provide<T>(customProvider: CustomProvider<T>): this
  provide<T>(token: ProviderToken<T>, provider: ProviderDefinition<T>): this
  provide<T>(
    tokenOrProvider: ProviderToken<T> | CustomProvider<T>,
    provider?: ProviderDefinition<T>
  ): this {
    if (
      provider === undefined &&
      tokenOrProvider &&
      typeof tokenOrProvider === 'object' &&
      'provide' in tokenOrProvider
    ) {
      this.container.provide(tokenOrProvider as any)
      const targetClass = (tokenOrProvider as any).useClass
      if (targetClass) {
        this._scheduleProviderCronJobs(targetClass)
      }
      return this
    }

    this.container.provide(tokenOrProvider as any, provider as any)

    // Auto-schedule @Cron, @Interval, @TimeoutTask if present on provider class
    const targetClass =
      typeof tokenOrProvider === 'function'
        ? tokenOrProvider
        : typeof provider === 'function'
          ? provider
          : (provider as any)?.useClass
    if (targetClass) {
      this._scheduleProviderCronJobs(targetClass)
    }
    return this
  }

  private _scheduleProviderCronJobs(targetClass: any): void {
    const CRON_REGISTRY = Symbol.for('exisjs:cron_jobs')
    if (targetClass && targetClass.prototype?.[CRON_REGISTRY]) {
      const decoratedJobs = targetClass.prototype[CRON_REGISTRY]
      if (Array.isArray(decoratedJobs)) {
        for (const jobMeta of decoratedJobs) {
          const jobName =
            jobMeta.options.name || `${targetClass.name}.${jobMeta.methodName}`
          this.cron.schedule({
            ...jobMeta.options,
            name: jobName,
            run: async () => {
              let instance: any
              try {
                instance = this.resolve(targetClass)
              } catch {
                instance = this.container.instantiateClass(targetClass)
              }
              return instance[jobMeta.methodName]()
            },
          })
        }
      }
    }
  }

  resolve<T>(token: ProviderToken<T>, requestCache?: Map<any, any>): T {
    return this.container.resolve(token, requestCache)
  }

  // ─── Built-in Feature Toggles ─────────────────────────────────────────────────

  public applyBuiltins(): void {
    if (this._configured) return
    this._configured = true
    this.ensureLogger()

    const {
      cors: corsOpt,
      helmet: helmetOpt,
      logger: logOpt,
      compression: compressionOpt,
    } = this.options

    // Request ID is always on; RequestHandler applies it inline

    // queue: { maxConcurrent, maxQueue, timeoutMs } limits concurrent requests
    // for the whole app; checked here so a wrong setting stops the start
    const queueOptions = resolveQueueConfig(this.options.queue)
    const queue = queueOptions
      ? backpressureMiddleware(queueOptions)
      : undefined
    if (queue) this.globalMiddleware.unshift(queue)

    if (this.options.blockProbes || this.options.blockSuspiciousProbes) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { blockSuspiciousProbes } = require('../middleware/security')
      const probeOpts =
        typeof this.options.blockProbes === 'object'
          ? this.options.blockProbes
          : typeof this.options.blockSuspiciousProbes === 'object'
            ? this.options.blockSuspiciousProbes
            : {}
      this.globalMiddleware.unshift(blockSuspiciousProbes(probeOpts))
    }

    if (logOpt !== false) {
      const hc = this.options.healthcheck
      const builtInProbes =
        hc && typeof hc === 'object' && hc.enabled
          ? [
              hc.path || '/_health',
              ...(hc.readyPath === false ? [] : [hc.readyPath ?? '/_ready']),
            ]
          : []
      const quietPaths =
        (typeof logOpt === 'object' && logOpt?.quietPaths) || []
      // `/health` is the project template's route
      this.globalMiddleware.push(
        requestLogger(this.log, ['/health', ...builtInProbes, ...quietPaths])
      )
    }

    if (compressionOpt) {
      this.globalMiddleware.push(compress())
    }

    const helmetCfg =
      typeof helmetOpt === 'object' && helmetOpt !== null ? helmetOpt : {}
    if (helmetOpt !== false && helmetCfg.enabled !== false) {
      const { enabled: _enabled, xFrameOptions, ...rest } = helmetCfg
      this.globalMiddleware.push(
        helmet({
          ...rest,
          // On by default; `contentSecurityPolicy: false` turns it off
          contentSecurityPolicy:
            rest.contentSecurityPolicy === false
              ? undefined
              : typeof rest.contentSecurityPolicy === 'string'
                ? rest.contentSecurityPolicy
                : DEFAULT_CSP,
          ...(xFrameOptions && { frameguard: { action: xFrameOptions } }),
        })
      )
    }

    if (corsOpt) {
      this.globalMiddleware.push(cors(corsOpt === true ? {} : corsOpt))
    }

    if (this.options.transformResponse) {
      const transformer =
        typeof this.options.transformResponse === 'function'
          ? this.options.transformResponse
          : (data: any, _req: any, res: any) => {
              // If already wrapped or is an error response, return as is
              if (
                data &&
                typeof data === 'object' &&
                ('success' in data || 'error' in data)
              ) {
                return data
              }
              const isSuccess = (res.statusCode || 200) < 400
              return isSuccess
                ? { success: true, data, timestamp: new Date().toISOString() }
                : data
            }
      this.globalMiddleware.push(intercept(transformer))
    }

    if (this.options.plugins) {
      for (const plugin of this.options.plugins) {
        const pluginName =
          (plugin as any).name || (plugin as any).id || 'anonymous'
        if (!this.hasPlugin(pluginName)) {
          // We can't await inside sync constructor easily, but plugins are usually sync in register.
          // For async plugins in config, they should be loaded before app starts.
          // App.register is async, so we'll push the promise and warn if it's not awaited
          this.register(plugin).catch((err) =>
            this.log.error(
              { err, plugin: pluginName },
              `Failed to register plugin ${pluginName} from config`
            )
          )
        }
      }
    }

    // rate limiting removed from core

    // default error handler
    if (this.errorHandlers.length === 0) {
      this.errorHandlers.push(
        createErrorHandler(this.options.env === 'development', {
          legacyFields: this.options.errors?.legacyFields,
        })
      )
    }

    // Healthcheck Route
    if (
      this.options.healthcheck &&
      typeof this.options.healthcheck === 'object' &&
      this.options.healthcheck.enabled
    ) {
      const hcPath = this.options.healthcheck.path || '/_health'
      const checks = this.options.healthcheck.checks || []
      // A hanging check must fail the probe, not hang it
      const runCheck = (check: () => unknown) =>
        withTimeout(check(), 5000, 'Health check timed out after 5000ms')

      this.get(hcPath as any, async (req, res) => {
        try {
          if (checks.length > 0) {
            const results = await Promise.all(checks.map(runCheck))
            if (results.some((r) => r === false)) {
              return res
                .status(503)
                .json({ status: 'error', message: 'Health check failed' })
            }
          }
          return res.status(200).json({ status: 'ok' })
        } catch (err: any) {
          return res.status(503).json({ status: 'error', message: err.message })
        }
      })

      // Readiness (Kubernetes readinessProbe, load balancer target health)
      const readyPath = this.options.healthcheck.readyPath ?? '/_ready'
      if (readyPath) {
        this.get(readyPath as any, async (req, res) => {
          if (this._shuttingDown) {
            // Intended: tells the load balancer to stop sending traffic, so
            // it isn't logged as an error on every deploy
            ;(req as any)._expectedStatus = true
            return res.status(503).json({ status: 'shutting_down' })
          }
          try {
            const { DatabaseManager } = await import('../database/lifecycle')
            const [results, db] = await Promise.all([
              Promise.all(checks.map(runCheck)),
              DatabaseManager.size > 0
                ? DatabaseManager.checkHealth()
                : { healthy: true, databases: {} },
            ])
            const ready = db.healthy && !results.some((r) => r === false)
            return res.status(ready ? 200 : 503).json({
              status: ready ? 'ready' : 'not_ready',
              databases: db.databases,
            })
          } catch (err: any) {
            return res
              .status(503)
              .json({ status: 'not_ready', message: err.message })
          }
        })
      }
    }

    // Metrics (Prometheus text format)
    const metricsOpt = this.options.metrics
    if (
      metricsOpt === true ||
      (typeof metricsOpt === 'object' && metricsOpt?.enabled)
    ) {
      // Read at scrape time only: nothing is added to the request path
      const registry = new MetricsRegistry({
        queue: queue?.stats,
        databases: () => DatabaseManager.stats(),
        cron: () => this.cron.getStats(),
      })
      listenAsWorker(registry)
      // First, so blocked, rejected and unmatched requests are counted too
      this.globalMiddleware.unshift(registry.middleware())
      const metricsPath =
        (typeof metricsOpt === 'object' && metricsOpt.path) || '/metrics'
      // A scrape must not wait in (or be rejected by) the backpressure
      // queue: an overloaded server is when its numbers matter most
      const queueIndex = queue ? this.globalMiddleware.indexOf(queue) : -1
      if (queue && queueIndex !== -1) {
        this.globalMiddleware[queueIndex] = (req, res, next) =>
          req.path === metricsPath ? next() : queue(req, res, next)
      }
      this.get(metricsPath as any, async (_req, res) => {
        const [snapshots, health] = await Promise.all([
          registry.collect(),
          DatabaseManager.size > 0
            ? DatabaseManager.checkHealth().then((h) => h.databases)
            : undefined,
        ])
        const body = renderMetrics(snapshots, health)
        res.setHeader(
          'Content-Type',
          'text/plain; version=0.0.4; charset=utf-8'
        )
        res.setHeader('Cache-Control', 'no-store')
        return res.send(body)
      })
    }
  }

  public async inject(options: {
    method?: string
    url: string
    headers?: Record<string, string>
    body?: any
    payload?: any
    /** Fail instead of waiting forever for a handler that never answers */
    timeoutMs?: number
  }): Promise<import('../testing/client').TestResponse> {
    return this.requestHandler.inject(options)
  }

  // ─── Private Internal Pipeline Handler ─────────────────────────────────────────────────────

  public getCompiledPipeline(): Handler[] {
    return this.requestHandler.getCompiledPipeline()
  }

  public handle(rawReq: IncomingMessage, rawRes: ServerResponse): void {
    this.requestHandler.handle(rawReq, rawRes)
  }

  public getErrorHandlers() {
    return this.errorHandlers
  }

  // WebSocket Upgrade logic has been moved to WsOrchestrator

  private shutdownHooks: (() => Promise<void> | void)[] = []

  // ─── Listen ───────────────────────────────────────────────────────────────────

  getServer(): HttpServer | HttpsServer | Http2SecureServer {
    return this.bootstrapper.getServer()
  }

  getConfig(): ResolvedConfig {
    return this.options
  }

  // ─── App Initialization ───────────────────────────────────────────────────────

  private _configLoaded = false

  async create(cwd?: string): Promise<this> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    activeAppInstance = this
    const root = cwd ?? process.cwd()

    if (!this._configLoaded) {
      const { loadConfig } = await import('../config/config')
      const fileConfig = await loadConfig(root)
      // File config takes precedence over defaults, but explicit options take highest precedence
      this.options = mergeConfig(defaultConfig, fileConfig)
      this.options = mergeConfig(this.options, this.explicitOptions)
      const trust = resolveTrustProxySetting(
        this.explicitOptions.trustProxy ?? fileConfig.trustProxy
      )
      this.options.trustProxy = trust.value
      this.applyCacheStore()

      // Recreate logger now that the user's config has been loaded
      this._loggerCreated = false
      this.ensureLogger()

      // The engine was picked in the constructor, before the file config
      this.bootstrapper.selectEngine()

      this._configLoaded = true

      // Said once per `exisjs dev` session, not on every reload
      if (!process.env.__EXIS_IS_RESTART) {
        if (trust.fromEnv) {
          this.log.info(
            `trustProxy: ${JSON.stringify(trust.value)} (from ${trust.fromEnv})`
          )
        } else if (trust.ignoredEnv) {
          this.log.warn(
            `${trust.ignoredEnv} is set, but exis.config sets trustProxy to ${JSON.stringify(trust.value)}; ${trust.ignoredEnv} is ignored.`
          )
        }
      }

      // `exisjs dev` picks the port once for the whole session and passes it
      // in PORT, so a reload never moves the app to another port
      if (
        this.options.env === 'development' &&
        !process.env.__EXIS_DEV_SERVER
      ) {
        const { getAvailablePort } = await import('../utils/port')
        const requestedPort = this.options.port || 3000
        const host = this.options.host || '0.0.0.0'
        const availablePort = await getAvailablePort(requestedPort, host)
        if (availablePort !== requestedPort) {
          this.log.info(
            `Port ${requestedPort} is in use, using ${availablePort} instead.`
          )
        }
        this.options.port = availablePort
      }
    }

    if (this._routesMounted) return this

    // Automatically scan and mount file-based routes
    await this.routeScanner.autoMountRoutes(root)

    // Auto-register discovered Injectables
    const { INJECTABLE_REGISTRY } = await import('../decorators/core')
    for (const injectable of INJECTABLE_REGISTRY) {
      this.container.provide(injectable, { useClass: injectable })
    }

    await this.container.initLifecycle()

    // Auto-connect registered databases during startup
    const { DatabaseManager } = await import('../database/lifecycle')
    if (DatabaseManager.size > 0) {
      await DatabaseManager.connectAll(this.log)
    }

    this._routesMounted = true

    return this
  }

  async autoMountRoutes(root?: string): Promise<this> {
    await this.routeScanner.autoMountRoutes(root ?? process.cwd())
    return this
  }

  // ─── Listen ───────────────────────────────────────────────────────────────────

  listen(
    portOrOptions?: number | ListenOptions,
    callback?: () => void
  ): HttpServer | HttpsServer | Http2SecureServer {
    return this.bootstrapper.listen(portOrOptions, callback)
  }

  // ─── Banner ───────────────────────────────────────────────────────────────────
  public async _printStartupBanner(): Promise<void> {
    return this.bootstrapper.printStartupBanner()
  }

  // ─── Graceful Shutdown ────────────────────────────────────────────────────────

  onShutdown(hook: (signal?: string) => Promise<void> | void): this {
    this.bootstrapper.onShutdown(hook)
    return this
  }

  /** Set once shutdown starts, so readiness probes stop sending traffic */
  public _shuttingDown = false

  async close(timeout = 5000, signal?: string): Promise<void> {
    if (!this._shuttingDown) {
      this._shuttingDown = true
      // Keep serving while /_ready answers 503, so load balancers stop
      // routing here before the listener closes
      // Ctrl+C in a terminal is a person, not a load balancer: no drain
      // A reload under `exisjs dev` is the CLI restarting its own child: no
      // load balancer is in front of it, whatever `drainMs` says
      const interactive = signal === 'SIGINT' && !!process.stdin.isTTY
      const delay =
        interactive || process.env.__EXIS_DEV_SERVER
          ? 0
          : this.readinessDrainMs()
      if (delay > 0) {
        this.log.info(`Not ready; closing the listener in ${delay} ms`)
        await new Promise((r) => setTimeout(r, delay))
      }
    }
    return this.bootstrapper.close(timeout, signal)
  }

  private readinessDrainMs(): number {
    const hc = this.options.healthcheck
    if (!hc || typeof hc !== 'object' || !hc.enabled || hc.readyPath === false)
      return 0
    // 2 s drain + 5 s for requests stays inside Docker's default 10 s stop period
    return hc.drainMs ?? (process.env.NODE_ENV === 'production' ? 2000 : 0)
  }

  // ─── Expose internals ─────────────────────────────────────────────────────────

  getRouter(): Router {
    return this.router
  }
}

// ─── Exports ──────────────────────────────────────────────────────────────────

export const app = new App()

export let activeAppInstance: App | null = null

export function getActiveApp(): App {
  return activeAppInstance || app
}

export function setActiveAppInstance(instance: App) {
  activeAppInstance = instance
}
