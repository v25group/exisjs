import { getFormattedTime } from '../utils/time'
import type { ListenOptions } from '../types'
import { RequestHandler } from './request-handler'
import type { App } from './app'
import { NodeEngine } from './engines/node-engine'
import { BunEngine } from './engines/bun-engine'
import { UwsEngine } from './engines/uws-engine'
import type { HttpEngine } from './engines/engine'
import cluster from 'node:cluster'
import {
  notedMemoryStores,
  warnMemoryStoresOnce,
  type MemoryStoreKind,
} from '../utils/memory-stores'
import { cacheUsesMemoryStore } from '../middleware/cache-store'
import { releaseStartupLogs } from './startup-log'

// Only present under the Bun runtime; typed locally so the file compiles without @types/bun
declare const Bun: unknown

export class ServerBootstrapper {
  private app: App<any>
  public engine!: HttpEngine
  private shutdownHooks: ((signal?: string) => Promise<void> | void)[] = []

  constructor(app: App<any>) {
    this.app = app
    // Quiet here: the logger is still silent until app.create() loads the config
    this.selectEngine(false)
  }

  // app.create() calls this again once exis.config.ts and the logger are
  // loaded, so a `server` set in the config file takes effect and the
  // fallback warnings are actually printed
  public selectEngine(warn = true): void {
    const app = this.app
    const requestedServer = app.options.server

    if (requestedServer === 'uws') {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('uWebSockets.js')
        this.engine = new UwsEngine(app)
      } catch (err) {
        // Not on npm, so not installed with exisjs; the app installs it.
        // Installed but unloadable is common too: its binary needs glibc 2.38
        // (node:24-slim has 2.36), and its error says why
        const notInstalled =
          (err as NodeJS.ErrnoException)?.code === 'MODULE_NOT_FOUND'
        if (warn)
          app.log.warn(
            notInstalled
              ? "server: 'uws' was requested, but uWebSockets.js is not installed. " +
                  'Falling back to the Node.js HTTP server. Install it with: npm install https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.71.0.tar.gz'
              : "server: 'uws' was requested, but uWebSockets.js failed to load. " +
                  `Falling back to the Node.js HTTP server. ${(err as Error)?.message ?? err}`
          )
        this.engine = new NodeEngine(app)
      }
    } else if (
      requestedServer === 'bun' ||
      (requestedServer !== 'node' &&
        typeof Bun !== 'undefined' &&
        app.options.env !== 'test')
    ) {
      if (typeof Bun !== 'undefined') {
        this.engine = new BunEngine(app)
      } else {
        if (warn && requestedServer === 'bun') {
          app.log.warn(
            "server: 'bun' was requested, but Bun is not available. Falling back to the native Node.js HTTP server."
          )
        }
        this.engine = new NodeEngine(app)
      }
    } else {
      this.engine = new NodeEngine(app)
    }
  }

  public getServer(): any {
    // Only used externally if they really need the raw server object.
    return (
      (this.engine as any).server ||
      (this.engine as any).serverInstance ||
      (this.engine as any).uwsApp
    )
  }

  public listen(
    portOrOptions?: number | ListenOptions,
    callback?: () => void
  ): any {
    if (process.env.EXIS_CLI_MODE === '1') {
      return undefined as any
    }

    this.app.applyBuiltins()
    this.warnAboutMemoryStores()

    let port: number
    let host: string
    let onListen:
      ((address: { port: number; host: string }) => void) | undefined
    let options: ListenOptions = {}

    if (typeof portOrOptions === 'number') {
      port = portOrOptions
      host = this.app.options.host as string
      onListen = callback ? () => callback() : undefined
    } else if (typeof portOrOptions === 'object') {
      options = portOrOptions
      port = portOrOptions.port ?? this.app.options.port
      host = portOrOptions.host ?? this.app.options.host
      onListen = portOrOptions.onListen
    } else {
      port = this.app.options.port!
      host = this.app.options.host!
    }

    if (callback && !onListen) {
      onListen = callback
    }

    // "ready" and the URLs only once the port is bound: a route, onStart
    // hook or database that fails before this never shows a ready banner
    const announce =
      (process.env.__EXIS_DEV_SERVER || process.env.__EXIS_CLI) &&
      !process.env.__EXIS_REPL &&
      !process.env.__EXIS_TEST
    if (announce) {
      const userOnListen = onListen
      onListen = async (address) => {
        await this.printStartupBanner(address.port)
        // ExisJS's own startup lines (mounted cron jobs) go under the banner
        releaseStartupLogs(this.app)
        userOnListen?.(address)
      }
    }

    // The onListen hook runs last: after the port is bound and the banner
    // is printed, so what it logs sits under the banner
    if (this.app.onListenHook) {
      const previous = onListen
      const logsDefault = !previous
      onListen = async (address) => {
        if (previous) await previous(address)
        else if (
          logsDefault &&
          !process.env.__EXIS_DEV_SERVER &&
          !process.env.__EXIS_CLI
        ) {
          // The engines log this themselves when nothing listens
          const url = `http://${host === '0.0.0.0' ? 'localhost' : host}:${address.port}`
          this.app.log.info(
            { url, env: this.app.options.env },
            `Server running at ${url}`
          )
        }
        await this.runOnListenHook(address)
      }
    }

    return this.engine.listen(port, host, options, onListen as any)
  }

  /**
   * Runs `onListen(app, address)`. An error is reported (the dev error
   * output in development, one JSON line in production) and never stops the
   * server: it is already accepting requests.
   */
  private async runOnListenHook(address: {
    port: number
    host: string
  }): Promise<void> {
    const hook = this.app.onListenHook
    if (typeof hook !== 'function') return
    try {
      await hook(this.app, address)
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err))
      try {
        const { formatDevError, errorLogRecord } =
          await import('../error/overlay')
        if (process.env.NODE_ENV === 'production') {
          const record = errorLogRecord(error)
          console.error(
            JSON.stringify({
              ...record,
              level: 50,
              msg: String(record.msg).replace(
                'Server failed to start',
                'onListen hook failed (the server keeps running)'
              ),
            })
          )
        } else {
          formatDevError(error, { title: 'onListen failed' })
        }
      } catch {
        console.error('[exis] onListen failed:', error)
      }
    }
  }

  /**
   * In production, says once which stores keep their state in this process.
   * Routes and cron jobs are mounted by now, so only stores in use are named.
   */
  public warnAboutMemoryStores(): void {
    if (process.env.NODE_ENV !== 'production') return
    if (this.app.options.memoryStoreWarning === false) return
    // One cluster worker speaks for all, as with the banner
    if (cluster.isWorker && cluster.worker?.id !== 1) return

    const noted = notedMemoryStores()
    const kinds: MemoryStoreKind[] = []
    if (noted.has('rate limit')) kinds.push('rate limit')
    if (noted.has('idempotency')) kinds.push('idempotency')
    const cron = this.app.cron
    if (cron && !cron.lock && cron.getJobs().size > 0) kinds.push('cron lock')
    if (cacheUsesMemoryStore()) kinds.push('cache')
    warnMemoryStoresOnce(this.app.log, kinds)
  }

  public async printStartupBanner(boundPort?: number): Promise<void> {
    const port = boundPort ?? this.app.options.port ?? 3000
    const host = this.app.options.host ?? 'localhost'
    const c = {
      cyan: '\x1b[36m',
      green: '\x1b[32m',
      gray: '\x1b[90m',
      dim: '\x1b[2m',
      bold: '\x1b[1m',
      reset: '\x1b[0m',
      magenta: '\x1b[35m',
      bgMagenta: '\x1b[45m',
      white: '\x1b[37m',
      primary: '\x1b[38;2;160;70;255m',
      blue: '\x1b[38;2;41;169;206m',
    }

    let fwVersion = '0.0.0'
    try {
      const fs = await import('node:fs')
      const path = await import('node:path')
      const pkgPath = path.join(__dirname, '../../package.json')
      fwVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version
    } catch {
      /* ignore */
    }

    const displayHost =
      host === '0.0.0.0' || host === '127.0.0.1' ? 'localhost' : host

    let localIp = '<YOUR_IP>'
    try {
      const os = await import('node:os')
      const nets = os.networkInterfaces()
      for (const name of Object.keys(nets)) {
        for (const net of nets[name] || []) {
          if (net.family === 'IPv4' && !net.internal) {
            localIp = net.address
            break
          }
        }
        if (localIp !== '<YOUR_IP>') break
      }
    } catch {
      /* ignore */
    }

    const networkHost =
      host === '0.0.0.0'
        ? `http://${localIp}:${port}`
        : 'use --host 0.0.0.0 to expose'

    const readyMs = Math.round(process.uptime() * 1000)
    const displayEnv =
      this.app.options.env || process.env.NODE_ENV || 'production'
    const workerCount = process.env.__EXIS_CLUSTER_WORKERS

    const cluster = await import('node:cluster')
    // In cluster mode, ONLY let Worker #1 print the banner so we don't spam the console 12 times
    if (cluster.default.isWorker && cluster.default.worker?.id !== 1) {
      return
    }

    if (process.env.__EXIS_IS_RESTART) {
      const time = getFormattedTime()
      console.log(
        `${c.dim}${time}${c.reset} ${c.primary}[exis]${c.reset} ${c.dim}restarted in ${readyMs} ms${c.reset}`
      )
      return
    }

    console.log(
      `\n  ${c.primary}${c.bold}EXIS v${fwVersion}${c.reset}  ready in ${c.bold}${readyMs} ms${c.reset}\n`
    )
    console.log(
      `  ${c.white}→${c.reset}  ${c.bold}Local:${c.reset}   ${c.blue}http://${displayHost}:${port}/${c.reset}`
    )
    console.log(
      `  ${c.white}→${c.reset}  ${c.dim}Network:${c.reset} ${c.blue}${networkHost}/${c.reset}`
    )
    console.log(
      `  ${c.white}→${c.reset}  ${c.dim}Environ:${c.reset} ${c.green}${displayEnv}${c.reset}`
    )
    if (workerCount && Number(workerCount) > 1) {
      console.log(
        `  ${c.white}→${c.reset}  ${c.dim}Workers:${c.reset} ${c.magenta}${workerCount}${c.reset}`
      )
    }
    console.log(
      `  ${c.white}→${c.reset}  press ${c.bold}h + enter${c.reset} ${c.dim}to show help${c.reset}\n`
    )
  }

  public onShutdown(hook: (signal?: string) => Promise<void> | void): this {
    this.shutdownHooks.push(hook)
    return this
  }

  public close(timeout = 5000, signal?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const isCLI = process.env.__EXIS_DEV_SERVER || process.env.__EXIS_CLI
      if (!isCLI) this.app.log.info('Initiating graceful shutdown')

      let finishCalled = false
      const finish = async () => {
        if (finishCalled) return
        finishCalled = true

        try {
          // Close engine listener
          if (this.engine) {
            try {
              await this.engine.close()
            } catch {
              // ignore engine close error
            }
          }

          const runHookSafely = async (
            hook: () => Promise<void> | void,
            hookName: string,
            hookTimeoutMs: number
          ) => {
            let timer: NodeJS.Timeout | undefined
            const timeoutPromise = new Promise((_, rejectTimeout) => {
              timer = setTimeout(() => {
                rejectTimeout(
                  new Error(
                    `[exis] ${hookName} exceeded timeout of ${hookTimeoutMs}ms`
                  )
                )
              }, hookTimeoutMs)
              timer.unref?.()
            })
            try {
              await Promise.race([Promise.resolve(hook()), timeoutPromise])
            } catch (err: any) {
              this.app.log.error({ err }, `Error executing ${hookName}`)
            } finally {
              if (timer) clearTimeout(timer)
            }
          }

          const perHookTimeout = Math.max(1000, Math.floor(timeout / 2))

          // Execute shutdown hooks
          for (let i = 0; i < this.shutdownHooks.length; i++) {
            await runHookSafely(
              () => this.shutdownHooks[i](signal),
              `shutdownHook[${i}]`,
              perHookTimeout
            )
          }

          // Also execute onClose hooks
          for (let i = 0; i < this.app.hooks.close.length; i++) {
            await runHookSafely(
              () => this.app.hooks.close[i](),
              `onClose hook[${i}]`,
              perHookTimeout
            )
          }

          if (this.app.onCloseHook) {
            await runHookSafely(
              () => this.app.onCloseHook!(this.app),
              'app.onClose',
              perHookTimeout
            )
          }

          // Disconnect all registered databases (Neon, Postgres, Mongo, Prisma, Drizzle, etc.)
          try {
            const { DatabaseManager } = await import('../database/lifecycle')
            if (DatabaseManager.size > 0) {
              await runHookSafely(
                () => DatabaseManager.disconnectAll(),
                'DatabaseManager.disconnectAll',
                perHookTimeout
              )
            }
          } catch {
            /* ignore */
          }

          // Stop all active background cron jobs
          try {
            if (this.app.cron && typeof this.app.cron.stopAll === 'function') {
              this.app.cron.stopAll()
            }
          } catch {
            /* ignore */
          }

          // Automatically unregister process-level listeners registered during App lifetime
          try {
            const { ProcessLifecycle } = await import('./lifecycle')
            ProcessLifecycle.cleanup()
          } catch {
            // ignore
          }

          if (!isCLI) this.app.log.info('Graceful shutdown completed')
          resolve()
        } catch (err) {
          this.app.log.error({ err }, 'Error executing shutdown hooks')
          reject(err)
        }
      }

      if (!this.engine) {
        finish()
        return
      }

      // Stop accepting new incoming requests immediately
      try {
        if ('server' in this.engine && (this.engine as any).server) {
          ;(this.engine as any).server.close?.()
        }
      } catch {
        // ignore
      }

      // Close idle keep-alive connections immediately
      if ('closeIdleConnections' in this.engine) {
        try {
          ;(this.engine as any).closeIdleConnections?.()
        } catch {
          // ignore
        }
      }

      let timer: NodeJS.Timeout | null = null
      let done = false

      const finishOnce = async () => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        clearInterval(checkIdle)
        await finish()
      }

      const checkIdle = setInterval(() => {
        if (RequestHandler.activeRequests === 0) {
          finishOnce()
        }
      }, 50)
      // Not unref'd: once the server stops listening, this interval is what
      // keeps the process alive until the last request ends and the onClose
      // hooks and database disconnects have run

      // Set timeout to force close active connections
      timer = setTimeout(() => {
        this.app.log.warn(
          `Shutdown timeout of ${timeout}ms exceeded, forcefully terminating active connections`
        )
        if ('closeAllConnections' in this.engine) {
          try {
            ;(this.engine as any).closeAllConnections?.()
          } catch {
            // ignore
          }
        }
        finishOnce()
      }, timeout)
      timer.unref()

      // Initial check in case activeRequests is already 0
      if (RequestHandler.activeRequests === 0) {
        finishOnce()
      }
    })
  }
}
