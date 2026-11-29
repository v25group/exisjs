import v8 from 'node:v8'
import { pathToFileURL } from 'node:url'
import { runInCluster } from '../server/cluster.js'
import { DatabaseManager } from '../database/lifecycle.js'

async function start() {
  // ─── Memory threshold monitor (only runs on worker processes) ───────────
  const memMonitor = setInterval(() => {
    const stats = v8.getHeapStatistics()
    if (stats.used_heap_size > 0.8 * stats.heap_size_limit) {
      console.error(
        '\x1b[33m[exis]\x1b[0m Server is approaching memory threshold, restarting...'
      )
      process.exit(143) // exit with SIGTERM equivalent
    }
  }, 10000).unref() // don't block the event loop

  const entryFile = process.env.EXIS_ENTRY_FILE

  if (!entryFile) {
    console.error('EXIS_ENTRY_FILE environment variable is missing.')
    process.exit(1)
  }

  try {
    const { ProcessLifecycle } = await import('../server/lifecycle.js')
    ProcessLifecycle.startTracking()
  } catch {
    /* ignore */
  }

  try {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const cwd = process.cwd()

    const dynamicImport = new Function('specifier', 'return import(specifier)')

    // 1. Load .env files so process.env is populated
    const { loadEnv } = await import('../config/env.js')
    loadEnv(cwd)

    // Register path aliases loader
    try {
      const { registerPathAliasLoader } = await import('./resolve-aliases.js')
      registerPathAliasLoader(cwd)
    } catch {
      // ignore
    }

    // Check the config before any app code runs, so a wrong setting can't
    // open database connections or schedule cron jobs first
    const { loadConfig } = await import('../config/config.js')
    const { resolveQueueConfig } = await import('../middleware/backpressure.js')
    resolveQueueConfig((await loadConfig(cwd)).queue)

    // 2. Auto-load Environment variables validation file if it exists
    const envFiles = [
      path.join(cwd, 'src', 'config', 'env.ts'),
      path.join(cwd, 'src', 'config', 'env.js'),
    ]

    for (const envFile of envFiles) {
      if (fs.existsSync(envFile)) {
        await dynamicImport(pathToFileURL(envFile).href)
        break // Load only the first one found
      }
    }

    const url = pathToFileURL(entryFile).href
    const mod = await dynamicImport(url)

    // Support declarative `export default exis({ ... })` or `@Server` classes
    let app = mod.default || mod.app
    if (
      app &&
      !app._isExisAppDefinition &&
      typeof app.create !== 'function' &&
      app.default
    ) {
      app = app.default
    }
    let instance: import('../server/app.js').App | null = null
    const { setActiveAppInstance } = await import('../server/app.js')

    if (app && app._isExisAppDefinition) {
      // It's a functional ExisAppDefinition from exis({})
      const AppClass = (await import('../server/app.js')).App
      instance = new AppClass(app.options)
      if (app.options.onStart) {
        instance.onStartHook = app.options.onStart
      }
      if (app.options.onReady) {
        instance.onReadyHook = app.options.onReady
      }
      if (app.options.onClose) {
        instance.onCloseHook = app.options.onClose
      }
      app = instance
      setActiveAppInstance(instance)
    }
    // Check if it's a class decorated with @Server
    else if (
      app &&
      typeof app === 'function' &&
      app.prototype &&
      app.prototype[Symbol.for('exisjs:server_config')]
    ) {
      const serverConfig = app.prototype[Symbol.for('exisjs:server_config')]
      const AppClass = (await import('../server/app.js')).App
      instance = new AppClass({
        plugins: serverConfig.plugins,
      })

      const serverInstance = new app()
      if (serverConfig.providers) {
        for (const p of serverConfig.providers) {
          if (Array.isArray(p)) {
            instance.provide(p[0], p[1])
          } else {
            instance.provide(p, p)
          }
        }
      }

      instance.onStartHook = async () => {
        if (typeof serverInstance.onStart === 'function') {
          await serverInstance.onStart(instance)
        }
      }
      if (typeof serverInstance.onReady === 'function') {
        instance.onReadyHook = () => serverInstance.onReady(instance)
      }

      instance.onCloseHook = async () => {
        if (typeof serverInstance.onClose === 'function') {
          await serverInstance.onClose(instance!)
        }
      }

      app = instance
      setActiveAppInstance(instance)
    }

    if (
      app &&
      typeof app.create === 'function' &&
      typeof app.listen === 'function'
    ) {
      await app.create()

      // ─── Boot Telemetry (if configured) ───────────────────────────────────────
      if (
        app &&
        app.options &&
        app.options.telemetry &&
        app.options.telemetry.enabled
      ) {
        try {
          const telemetry = await import('../telemetry/index.js')
          await telemetry.initTelemetry(app.options.telemetry)
        } catch (err: any) {
          console.error('[ExisJS] Failed to initialize telemetry:', err)
        }
      }

      // onStart, then databases registered there or by plugins connect, then
      // onReady, all before listening. A required database that fails stops
      // the start (the error is printed below); an optional one is logged and
      // `/_ready` answers 503 until it connects
      await app.runStartHooks()

      await app.listen()

      // ─── Graceful Shutdown ───────────────────────────────────────────────────
      // On SIGTERM (Kubernetes, Docker stop) or SIGINT (Ctrl+C), close the
      // server cleanly rather than hard-killing it — this allows in-flight
      // requests to complete and prevents data loss.
      let isShuttingDown = false
      const shutdown = async (signal: string) => {
        if (isShuttingDown) return
        isShuttingDown = true
        clearInterval(memMonitor)
        // The dev server's parent prints its own messages; `exisjs start`
        // and main.js run the server themselves, so it reports here
        const isCLI = process.env.__EXIS_DEV_SERVER
        if (!isCLI) {
          console.error(
            `\n[exis] ${signal} received. Shutting down gracefully...`
          )
        }

        // Prevent write EPIPE crashes on Windows if parent closes stdio pipe before child finishes
        process.stdout?.on('error', (err: any) => {
          if (err?.code === 'EPIPE') return
        })
        process.stderr?.on('error', (err: any) => {
          if (err?.code === 'EPIPE') return
        })

        try {
          if (typeof app.close === 'function') {
            await app.close(undefined, signal)
          }
          if (!isCLI) console.error('[exis] Server closed cleanly.')

          // Disconnect IPC if still connected
          if (
            typeof process.disconnect === 'function' &&
            (process as any).connected
          ) {
            try {
              process.disconnect()
            } catch {
              /* ignore */
            }
          }

          process.exit(0)
        } catch (err) {
          if (!isCLI) console.error('[exis] Error during shutdown:', err)
          process.exit(1)
        }
      }

      // app.close() disconnects databases after requests have drained; stop
      // DatabaseManager's own signal handlers from closing pools first
      DatabaseManager.deferShutdownToApp()

      process.once('SIGTERM', () => shutdown('SIGTERM'))
      process.once('SIGINT', () => shutdown('SIGINT'))

      process.on('message', (msg: any) => {
        if (
          msg === 'shutdown' ||
          (typeof msg === 'object' && msg?.type === 'exis:shutdown')
        ) {
          shutdown('IPC')
        }
      })

      // ─── Dev Server Error Boundary ───────────────────────────────────────────
      // Prevent dev server from fatally crashing on strict unhandled errors (e.g. Postgres disconnected)
      if (process.env.__EXIS_DEV_SERVER) {
        process.on('unhandledRejection', async (reason: any) => {
          const { formatDevError } = await import('../error/overlay.js')
          if (reason instanceof Error) {
            formatDevError(reason)
          } else {
            console.error(
              '\n\x1b[31m[exis] Unhandled Rejection:\x1b[0m',
              reason
            )
          }
        })
        process.on('uncaughtException', async (error: Error) => {
          const { formatDevError } = await import('../error/overlay.js')
          formatDevError(error)
        })
      }
    }
  } catch (err: any) {
    try {
      const error = err instanceof Error ? err : new Error(String(err))
      const { formatDevError, errorLogRecord } =
        await import('../error/overlay.js')
      // A deploy log is read by machines and people: one JSON line with the
      // same title, cause and hint, without colours or source code
      if (process.env.NODE_ENV === 'production') {
        console.error(JSON.stringify(errorLogRecord(error)))
      } else {
        formatDevError(error)
      }
    } catch {
      console.error(err)
    }
    process.exit(1)
  }
}

// ─── Multi-core cluster mode ────────────────────────────────────────────────────
// The primary process forks workers across all CPU cores.
// Each worker independently runs start() to boot its own HTTP server instance.
// If a worker crashes, the cluster manager automatically respawns it.
async function bootstrap() {
  let workers: number | 'safe' | 'max' = 1
  try {
    const { loadEnv } = await import('../config/env.js')
    loadEnv(process.cwd())

    const { loadConfig } = await import('../config/config.js')
    const config = await loadConfig(process.cwd())
    if (config.cluster && config.cluster.workers) {
      workers =
        config.cluster.workers === 'auto' ? 'max' : config.cluster.workers
    } else if (config.workers) {
      // Fallback for legacy workers config
      workers = config.workers
    }
  } catch {
    // Ignore config load error for primary process. The worker process will
    // throw it properly with full trace if it actually fails.
  }

  runInCluster(
    () => {
      start()
    },
    { workers }
  )
}

bootstrap()
