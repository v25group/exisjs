import type { App } from '../server/app'
import { Router } from '../router/router'
import { cors } from '../middleware/middleware'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Handler } from '../types'
import { formatDevError } from '../error/overlay'
import {
  scanDirectory,
  isBoundaryFile,
  isRouteFile,
  loadActiveBoundaries,
  compileFunctionalController,
  mountCronJobs,
  mountCronJobsFromEntries,
  mountErrorHandler,
  mountErrorHandlerFromModule,
  importFile,
  ROUTE_CONFLICT,
  assertNoRouteConflicts,
  assertOneRouteFilePerFolder,
} from './scanner'

/** Which controller style a route module exports, if any. */
export function routeParadigm(mod: any): 'oop' | 'functional' | null {
  const unwrapped =
    mod && mod.default && mod.default.default
      ? mod.default.default
      : mod && mod.default
        ? mod.default
        : mod
  if (unwrapped && unwrapped.__isController) return 'functional'
  if (
    unwrapped &&
    unwrapped.prototype &&
    unwrapped.prototype[Symbol.for('exisjs:controller_prefix')] !== undefined
  ) {
    return 'oop'
  }
  return null
}

export function mixedParadigmMessage(
  oopFiles: string[],
  functionalFiles: string[]
): string {
  const cwd = process.cwd()
  const formatFiles = (files: string[]) =>
    files
      .map((f) => `    → ${path.relative(cwd, f).replace(/\\/g, '/')}`)
      .join('\n')
  return (
    `Mixed Paradigm Error: A project can only use one controller paradigm (OOP or Functional). Mixing them is not supported.\n\n` +
    `Class-Based (OOP) controllers found in:\n${formatFiles(oopFiles)}\n\n` +
    `Functional controllers found in:\n${formatFiles(functionalFiles)}\n\n` +
    `Fix: Choose one paradigm and update the files to match.`
  )
}

interface LazyRoute {
  filePath: string
  loaded: boolean
  /** Shared by every request that arrives while the file is being mounted */
  loading?: Promise<void>
  /** Module already imported by the startup paradigm check, used for the first mount */
  preloaded?: any
}

/**
 * Outside development a route that cannot load stops the start: a server
 * missing part of its API must not report healthy and take traffic.
 */
function routeLoadError(file: string, err: unknown): Error {
  const reason = err instanceof Error ? err.message : String(err)
  return Object.assign(
    new Error(
      `[ExisJS] ${file} failed to load, so the server will not start: ${reason}`
    ),
    { cause: err }
  )
}

const importModule = new Function('specifier', 'return import(specifier)') as (
  specifier: string
) => Promise<any>

/** The manifest imports every route at once; import them one by one to name the file that fails */
async function findFailingRoute(
  manifestPath: string,
  root: string,
  err: unknown
): Promise<Error> {
  try {
    const fs = await import('node:fs/promises')
    const source = await fs.readFile(manifestPath, 'utf8')
    for (const [, spec] of source.matchAll(
      /^import \* as route_\d+ from '(.+)'$/gm
    )) {
      const file = path.resolve(path.dirname(manifestPath), spec)
      try {
        await importModule(pathToFileURL(file).href)
      } catch (routeErr) {
        return routeLoadError(path.relative(root, file), routeErr)
      }
    }
  } catch {
    // unreadable manifest: report it as a whole
  }
  return routeLoadError('the routes manifest', err)
}

const asList = (v: unknown): unknown[] =>
  v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]

/**
 * Every exported `(req, res, next)` function in a boundary file runs for the
 * whole folder below it. A route that also lists one in its own `middleware`
 * almost always exported it only to share it, and doesn't expect it to run
 * for its sibling folders too (B64). Stop with the fix instead.
 */
function assertNoBoundaryExportReused(
  filePath: string,
  controllerObj: any,
  mod: any,
  exported: { fn: unknown; name: string; boundaryFile: string }[]
): void {
  if (exported.length === 0) return
  const lists: unknown[][] = [
    asList(mod?.config?.middleware ?? mod?.config?.middlewares),
  ]
  if (controllerObj && controllerObj.__isController) {
    lists.push(asList(controllerObj.middleware ?? controllerObj.middlewares))
    for (const value of Object.values(controllerObj)) {
      const rc = value as any
      if (rc && typeof rc === 'object' && rc.method && rc.handle) {
        lists.push(asList(rc.middleware ?? rc.middlewares))
      }
    }
  }
  for (const list of lists) {
    for (const fn of list) {
      const hit = exported.find((e) => e.fn === fn)
      if (!hit) continue
      const rel = (p: string) =>
        path.relative(process.cwd(), p).split(path.sep).join('/')
      const folder = rel(path.dirname(hit.boundaryFile)) + '/'
      throw Object.assign(
        new Error(
          `[ExisJS] ${rel(filePath)} lists ${hit.name} in its middleware, but ${rel(hit.boundaryFile)} exports it, ` +
            `so it already runs for every route under ${folder}, not only these. ` +
            `Move ${hit.name} to its own file (for example ${folder}${hit.name}.ts) and import it from there, ` +
            'or stop exporting it from the boundary if it is meant for the whole folder.'
        ),
        { code: 'BOUNDARY_MIDDLEWARE_REUSED', appFile: rel(filePath) }
      )
    }
  }
}

export class RouteScanner {
  public lazyRoutes = new Map<string, LazyRoute>()
  public routeMap = new Map<string, string>()
  public apiDir: string | null = null
  public _allApiDirs?: string[]
  public hasBoundaries = false
  public globalParadigm: 'oop' | 'functional' | null = null

  constructor(public app: App) {}

  async loadAllRoutes(): Promise<void> {
    for (const entry of this.lazyRoutes.values()) {
      if (entry.loaded) continue
      try {
        await this.loadLazyRoute(entry)
      } catch (e) {
        // Retrying can't help a conflict; the files themselves have to change
        if ((e as { code?: string }).code === ROUTE_CONFLICT) throw e
        // The placeholder stays, so the first request retries and reports the error
        this.app.log.error(
          { err: e, file: entry.filePath },
          'Failed to eager-load route'
        )
      }
    }
  }

  /** Mounts a lazily registered route file once; concurrent callers share the same load. */
  private loadLazyRoute(entry: LazyRoute): Promise<void> {
    entry.loading ??= (async () => {
      const router = this.app.getRouter()
      const preloaded = entry.preloaded
      entry.preloaded = undefined
      try {
        // Real routes go in before the placeholder leaves, so no request finds neither
        await this.mountRouteFile(
          entry.filePath,
          this.routeMap.get(entry.filePath)!,
          preloaded
        )
        assertNoRouteConflicts(router.getRoutes(), entry.filePath)
      } catch (err) {
        router.removeRoutesBySource(entry.filePath) // drop a partial mount
        entry.loading = undefined // the next request tries again
        throw err
      }
      router.removeRoutesBySource('lazy:' + entry.filePath)
      entry.loaded = true
    })()
    return entry.loading
  }

  public async autoMountRoutes(root: string): Promise<void> {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')

    const isProd = process.env.NODE_ENV === 'production'
    const isDev = this.app.options.env === 'development'

    try {
      const { registerPathAliasLoader } =
        await import('../lib/resolve-aliases.js')
      registerPathAliasLoader(root)
    } catch {
      // ignore
    }

    // Try to load the pre-built manifest first (O(1) boot)
    let manifest: any = undefined
    let manifestErrorHandler: any = undefined
    let manifestCronJobs: any = undefined

    // STANDALONE MODE: If the bundler statically injected the manifest, skip filesystem!
    if ((globalThis as any).__EXIS_STANDALONE_MANIFEST__) {
      manifest = (globalThis as any).__EXIS_STANDALONE_MANIFEST__
    } else if (isProd) {
      // The build manifest is a production artifact. Development and tests
      // always read the source files, so a leftover build can never make
      // them run stale code.
      const manifestPath = path.join(root, '.exis', 'routes-manifest.js')
      try {
        const stat = await fs.stat(manifestPath)
        if (stat.isFile()) {
          // Only read in production, where the built manifest never changes
          const mod: any = await importModule(pathToFileURL(manifestPath).href)
          manifest = mod.manifest
          manifestErrorHandler = mod.errorHandler
          manifestCronJobs = mod.cronJobs
        }
      } catch (err: any) {
        // The manifest imports every route; one that throws (a missing
        // environment value, say) means the app cannot run as built
        if (err.code !== 'ENOENT') {
          throw await findFailingRoute(manifestPath, root, err)
        }
      }
    }

    const searchDirs = isProd
      ? [
          path.join(root, '.exis', 'server', 'src', 'http'),
          path.join(root, 'src', 'http'),
        ]
      : [path.join(root, 'src', 'http')]

    if (Array.isArray(manifest)) {
      if (manifestErrorHandler !== undefined) {
        if (manifestErrorHandler) {
          this.mountErrorHandlerFromModule(
            manifestErrorHandler,
            'manifest:error'
          )
        }
      } else {
        for (const dir of searchDirs) {
          await this.mountErrorHandler(dir)
        }
      }

      if (Array.isArray(manifestCronJobs)) {
        this.mountCronJobsFromEntries(manifestCronJobs)
      } else {
        await this.mountCronJobs(root)
      }

      // Boundaries live next to the compiled routes
      this.apiDir = path.join(root, '.exis', 'server', 'src', 'http')
      this._allApiDirs = [this.apiDir]

      for (const entry of manifest) {
        const { routePath, module: routeMod, filePath } = entry
        const normalizedPath = path.resolve(root, filePath)
        this.routeMap.set(normalizedPath, routePath)
        try {
          // Same path as development: applies boundary guards, middleware,
          // CORS, headers and providers before mounting the route
          await this.mountRouteFile(normalizedPath, routePath, routeMod)
        } catch (err) {
          throw routeLoadError(filePath, err)
        }
      }

      assertNoRouteConflicts(this.app.getRouter().getRoutes())
      await this.mountDocs()
      return
    }

    const appDirs: string[] = []
    for (const dir of searchDirs) {
      try {
        const stat = await fs.stat(dir)
        if (stat.isDirectory()) {
          const baseName =
            path.basename(path.dirname(dir)) === 'src' ? 'src/http' : 'http'

          const alreadyHasCompiledOrRawForThisBase = appDirs.some(
            (existing) => {
              const existingBase =
                path.basename(path.dirname(existing)) === 'src'
                  ? 'src/http'
                  : 'http'
              return existingBase === baseName
            }
          )

          if (!alreadyHasCompiledOrRawForThisBase) {
            appDirs.push(dir)
          }
        }
      } catch {
        /* ignore */
      }
    }

    if (appDirs.length === 0) {
      await this.mountCronJobs(root)
      return
    }

    this.apiDir = appDirs[0] // keep property name for backwards compatibility
    this._allApiDirs = appDirs

    for (const appDir of appDirs) {
      await this.mountErrorHandler(appDir)
      const routes = await this.scanDirectory(appDir)
      assertOneRouteFilePerFolder(routes.map((r) => r.filePath))

      for (const { filePath, routePath } of routes) {
        if (isBoundaryFile(filePath)) {
          this.hasBoundaries = true
        }

        if (isRouteFile(filePath)) {
          const normalized = path.resolve(filePath)
          this.routeMap.set(normalized, routePath)

          if (isDev) {
            const lazyKey = normalized
            const entry: LazyRoute = { filePath: normalized, loaded: false }
            this.lazyRoutes.set(lazyKey, entry)

            const lazyHandler: Handler = async (req, res, next) => {
              try {
                await this.loadLazyRoute(entry)
              } catch (err) {
                formatDevError(err as Error, normalized)
                if (next) return next(err as Error)
                throw err
              }
              await this.app.getRouter().handle(req, res, next)
            }

            const lazyRouter = new Router()
            lazyRouter.all(routePath, lazyHandler)
            lazyRouter.all(routePath + '/*path', lazyHandler)
            for (const r of lazyRouter.getRoutes()) {
              r.sourceFile = 'lazy:' + lazyKey
              this.app.getRouter().addRawRoute(r)
            }
          } else {
            try {
              await this.mountRouteFile(normalized, routePath)
            } catch (err) {
              throw routeLoadError(path.relative(root, filePath), err)
            }
          }
        }
      }
    }

    // Development checks each file as it loads (see loadLazyRoute)
    if (!isDev) assertNoRouteConflicts(this.app.getRouter().getRoutes())

    await this.mountCronJobs(root)

    // ─── Eager Paradigm Validation ──────────────────────────────────────────────
    // Even in dev mode (lazy routes), pre-scan all route files at startup to
    // detect mixed paradigms (OOP + functional) and throw a fatal error immediately.
    if (isDev && this.globalParadigm === null) {
      const routeFiles = [...this.routeMap.keys()]
      const oopFiles: string[] = []
      const functionalFiles: string[] = []
      const dynamicImport = new Function(
        'specifier',
        'return import(specifier)'
      )

      for (const file of routeFiles) {
        try {
          const url = pathToFileURL(file).href
          const mod = await dynamicImport(url)
          // Reused for the first mount so the file's top level runs only once
          const entry = this.lazyRoutes.get(file)
          if (entry && !entry.loaded) entry.preloaded = mod
          const paradigm = routeParadigm(mod)
          if (paradigm === 'functional') functionalFiles.push(file)
          else if (paradigm === 'oop') oopFiles.push(file)
        } catch {
          // Skip files that fail to import (TS errors will be caught by tsc)
        }
      }

      if (oopFiles.length > 0 && functionalFiles.length > 0) {
        this.app.log.error(mixedParadigmMessage(oopFiles, functionalFiles))
        process.exit(1)
      }

      if (oopFiles.length > 0) this.globalParadigm = 'oop'
      else if (functionalFiles.length > 0) this.globalParadigm = 'functional'
    }

    if (isDev && this.app.options.dev?.lazyRoutes === false) {
      await this.loadAllRoutes()
    }

    if (!this.hasBoundaries && !isProd) {
      this.app.log.warn(
        'No boundary.ts found — applying default security headers.'
      )
    }

    await this.mountDocs()
  }

  // The config alone decides whether docs are served, in every environment
  private async mountDocs(): Promise<void> {
    const docsConfig = this.app.options.docs || this.app.options.swagger
    if (
      docsConfig &&
      (typeof docsConfig === 'boolean'
        ? docsConfig
        : docsConfig.enabled !== false)
    ) {
      const { mountDocumentation } = await import('../swagger/mounter.js')
      mountDocumentation(
        this.app,
        typeof docsConfig === 'object' ? docsConfig : {}
      )
    }
  }

  // ─── Route File Mounting (shared by autoMount and HotReloader) ──────────────

  async mountRouteFile(
    filePath: string,
    routePath: string,
    preloaded?: any
  ): Promise<void> {
    // The production manifest hands over modules it already imported
    let mod: any = preloaded
    if (mod === undefined) {
      mod = await importFile(filePath)
    }

    const {
      activeBoundaries,
      boundaryMiddlewares,
      boundaryFilters,
      boundaryGuards,
      boundaryInterceptors,
      boundaryMetadata,
      boundaryCors,
      boundaryHeaders,
      hasBoundaries,
      exportedMiddleware,
    } = await loadActiveBoundaries(
      filePath,
      this.apiDir || path.dirname(filePath),
      this.app
    )

    if (hasBoundaries) {
      this.hasBoundaries = true
    }

    const allMiddlewares = [...boundaryMiddlewares]
    let allCors = boundaryCors
    let allHeaders = { ...boundaryHeaders }

    const currentMod =
      mod && mod.default && mod.default.default
        ? mod.default.default
        : mod && mod.default
          ? mod.default
          : mod

    const isControllerObj = currentMod && currentMod.__isController === true
    const routeConfig: any = {
      ...(isControllerObj ? currentMod : {}),
      ...(mod.config || {}),
    }

    // Fallback to global app.options.cors if neither boundary nor route specify it
    if (routeConfig.cors !== undefined) allCors = routeConfig.cors
    else if (allCors === undefined && this.app.options.cors !== undefined)
      allCors = this.app.options.cors

    assertNoBoundaryExportReused(filePath, currentMod, mod, exportedMiddleware)

    const rMiddleware = routeConfig.middleware || routeConfig.middlewares
    if (rMiddleware) {
      allMiddlewares.push(
        ...(Array.isArray(rMiddleware) ? rMiddleware : [rMiddleware])
      )
    }
    if (routeConfig.headers) {
      allHeaders = { ...allHeaders, ...routeConfig.headers }
    }
    if (routeConfig.plugins) {
      for (const plugin of routeConfig.plugins) {
        await this.app.pluginManager.register(plugin)
      }
    }

    // Pass boundary features to controllers via metadata if necessary
    const combinedFilters = [
      ...boundaryFilters,
      ...(routeConfig.filters
        ? Array.isArray(routeConfig.filters)
          ? routeConfig.filters
          : [routeConfig.filters]
        : []),
    ]
    const combinedGuards = [
      ...boundaryGuards,
      ...(routeConfig.guards
        ? Array.isArray(routeConfig.guards)
          ? routeConfig.guards
          : [routeConfig.guards]
        : []),
    ]
    const combinedInterceptors = [
      ...boundaryInterceptors,
      ...(routeConfig.interceptors
        ? Array.isArray(routeConfig.interceptors)
          ? routeConfig.interceptors
          : [routeConfig.interceptors]
        : []),
    ]

    // Inject into the default export if it's a functional controller
    if (mod.default && typeof mod.default === 'object') {
      try {
        if (!mod.default.filters) mod.default.filters = []
        mod.default.filters.push(...combinedFilters)

        if (!mod.default.guards) mod.default.guards = []
        mod.default.guards.push(...combinedGuards)

        if (!mod.default.interceptors) mod.default.interceptors = []
        mod.default.interceptors.push(...combinedInterceptors)

        if (!mod.default.metadata) mod.default.metadata = {}
        Object.assign(mod.default.metadata, {
          ...boundaryMetadata,
          ...(routeConfig.metadata || {}),
        })
      } catch {
        // If mod.default is frozen, ignore
      }
    }

    const prefixMiddlewares: any[] = []

    if (this.app.options.debugRouting) {
      const relFile = path.relative(process.cwd(), filePath).replace(/\\/g, '/')
      const boundaryStr =
        activeBoundaries.length > 0
          ? activeBoundaries
              .map((g: string) =>
                path.relative(process.cwd(), g).replace(/\\/g, '/')
              )
              .join(' -> ') + ' -> '
          : ''

      prefixMiddlewares.push((req: any, res: any, next: any) => {
        this.app.log.debug(
          `[Request] ${req.method} ${req.path} -> ${boundaryStr}${relFile}`
        )
        next()
      })
    }

    if (allCors !== undefined) {
      if (allCors === true) prefixMiddlewares.push(cors({}))
      else if (allCors !== false) prefixMiddlewares.push(cors(allCors))
    }

    if (Object.keys(allHeaders).length > 0) {
      prefixMiddlewares.push((req: any, res: any, next: any) => {
        for (const [k, v] of Object.entries(allHeaders))
          res.setHeader(k, v as string)
        next()
      })
    }
    prefixMiddlewares.push(...allMiddlewares)

    const isRouter = (obj: unknown) =>
      obj && 'handle' in (obj as object) && 'get' in (obj as object)

    const CONTROLLER_PREFIX = Symbol.for('exisjs:controller_prefix')
    const isController = (obj: any) =>
      obj && obj.prototype && obj.prototype[CONTROLLER_PREFIX] !== undefined

    const unwrappedMod =
      mod && mod.default && mod.default.default
        ? mod.default.default
        : mod && mod.default
          ? mod.default
          : mod
    const functionalControllerObj =
      unwrappedMod && unwrappedMod.__isController ? unwrappedMod : null

    if (functionalControllerObj) {
      if (this.globalParadigm === 'oop') {
        this.app.log.error(
          `Mixed Paradigm Error: File ${filePath} uses a Functional controller, but the app is already using Class-Based (OOP) controllers. Please use a single paradigm for the entire project.`
        )
        process.exit(1)
      }
      this.globalParadigm = 'functional'
      // ─── THE NEW PERFECT FUNCTIONAL CONTROLLER ───
      const compiledRouter = this.compileFunctionalController(
        functionalControllerObj
      )
      this.mountRouteWithSource(
        routePath,
        compiledRouter,
        filePath,
        prefixMiddlewares
      )
    } else if (mod.router && isRouter(mod.router)) {
      this.mountRouteWithSource(
        routePath,
        mod.router,
        filePath,
        prefixMiddlewares
      )
    } else if (unwrappedMod && isController(unwrappedMod)) {
      if (this.globalParadigm === 'functional') {
        this.app.log.error(
          `Mixed Paradigm Error: File ${filePath} uses a Class-Based (OOP) controller, but the app is already using Functional controllers. Please use a single paradigm for the entire project.`
        )
        process.exit(1)
      }
      this.globalParadigm = 'oop'
      const router = this.app.getRouter()
      const mounted = router.getRoutes().length
      this.app.registerControllers([unwrappedMod], routePath, prefixMiddlewares)
      for (const r of router.getRoutes().slice(mounted)) {
        r.sourceFile = filePath
      }
    } else if (unwrappedMod && isRouter(unwrappedMod)) {
      this.mountRouteWithSource(
        routePath,
        unwrappedMod,
        filePath,
        prefixMiddlewares
      )
    } else if (isRouter(mod)) {
      this.mountRouteWithSource(routePath, mod, filePath, prefixMiddlewares)
    } else {
      this.app.log.warn(
        `\n[WARN] Route file \x1b[36m${filePath}\x1b[0m does not export a recognized router or controller.\n`
      )
    }
  }

  public compileFunctionalController(config: any): Router {
    return compileFunctionalController(config, this.app)
  }

  public mountRouteWithSource(
    prefix: string,
    subRouter: Router,
    sourceFile: string,
    prefixMiddlewares: any[] = []
  ): this {
    for (const route of subRouter.getRoutes()) {
      const fullPath = (prefix + route.path).replace(/\/+/g, '/')
      const r = { ...route, path: fullPath, sourceFile }
      if (prefixMiddlewares.length > 0) {
        r.handlers = [...prefixMiddlewares, ...r.handlers]
      }
      this.app.getRouter().addRawRoute(r)

      if (this.app.pluginManager.hooks.route.length > 0) {
        // eslint-disable-next-line @typescript-eslint/prefer-for-of
        for (let i = 0; i < this.app.pluginManager.hooks.route.length; i++) {
          this.app.pluginManager.hooks.route[i]({
            method: route.method,
            path: fullPath,
          })
        }
      }
    }
    return this
  }

  public mountErrorHandlerFromModule(mod: any, errorFile = 'error.ts'): void {
    mountErrorHandlerFromModule(mod, this.app, errorFile)
  }

  private async mountErrorHandler(dir: string): Promise<void> {
    await mountErrorHandler(dir, this.app)
  }

  private async scanDirectory(
    dir: string,
    baseRoute = '/'
  ): Promise<{ filePath: string; routePath: string }[]> {
    return scanDirectory(dir, baseRoute)
  }

  public async mountCronJobs(root: string): Promise<void> {
    await mountCronJobs(root, this.app, this._allApiDirs)
  }

  public mountCronJobsFromEntries(
    entries: { filePath: string; module: any }[]
  ): void {
    mountCronJobsFromEntries(entries, this.app)
  }
}
