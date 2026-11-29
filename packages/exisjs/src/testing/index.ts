export * from './mocks'
export type {
  TestResponse,
  TestApp,
  TestBrowser,
  TestBrowserOptions,
  TestRoute,
  RouteAuditOptions,
  FullRouteAuditResult,
} from './client'
export {
  TestRequest,
  createTestApp,
  startTestServer,
  getRoutes,
  auditRoutes,
} from './client'
export type { TestServer } from './client'
export {
  runStoreConformance,
  testRateLimitStore,
  testIdempotencyStore,
  testCronLock,
  testCacheStore,
  type StoreConformanceOptions,
  type StoreConformanceSuites,
} from './stores'

import * as _nodeTest from 'node:test'
import _assert from 'node:assert'
import util from 'node:util'
import { createTestApp, TestApp } from './client'

export interface TestOptions {
  only?: boolean
  skip?: boolean | string
  todo?: boolean | string
  concurrency?: number | boolean
  timeout?: number
}

export interface TestContext {
  name: string
  skip(message?: string): void
  todo(message?: string): void
  test(name: string, fn?: TestFunction): void
  test(name: string, options: TestOptions, fn?: TestFunction): void
}

export type TestFunction = (t: TestContext) => void | Promise<void>
export type HookFunction = () => void | Promise<void>

const userCleanupHooks: (() => Promise<void> | void)[] = []

export function registerCleanup(fn: () => Promise<void> | void): void {
  userCleanupHooks.push(fn)
}

export interface TestApi {
  (name: string, fn?: TestFunction): void
  (name: string, options: TestOptions, fn?: TestFunction): void
  only(name: string, fn?: TestFunction): void
  only(name: string, options: TestOptions, fn?: TestFunction): void
  skip(name: string, fn?: TestFunction): void
  skip(name: string, options: TestOptions, fn?: TestFunction): void
  todo(name: string, fn?: TestFunction): void
  todo(name: string, options: TestOptions, fn?: TestFunction): void
  each<T = any>(
    cases: T[]
  ): (name: string, fn: (...args: any[]) => void | Promise<void>) => void
}

export type HookApi = (fn: HookFunction) => void

// Re-export native test runner features with top-tier TypeScript support

function applyEach(baseTestFn: any): TestApi {
  baseTestFn.each = function (cases: any[]) {
    return (name: string, fn: (...args: any[]) => void | Promise<void>) => {
      for (const c of cases) {
        const testArgs = Array.isArray(c) ? c : [c]
        const testName = util.format(name, ...testArgs)
        baseTestFn(testName, () => fn(...testArgs))
      }
    }
  }
  return baseTestFn as TestApi
}

export const test = applyEach(_nodeTest.test)
export const describe = applyEach(_nodeTest.describe)
export const it = applyEach(_nodeTest.it)
export const before = _nodeTest.before as unknown as HookApi
export const beforeAll = _nodeTest.before as unknown as HookApi
export const after = _nodeTest.after as unknown as HookApi
export const afterAll = _nodeTest.after as unknown as HookApi
export const beforeEach = _nodeTest.beforeEach as unknown as HookApi
export const afterEach = _nodeTest.afterEach as unknown as HookApi
export const mock = _nodeTest.mock

function applyMockPolyfill(fn: any) {
  if (!fn.mock) return fn
  fn.mockRestore = () => fn.mock.restore()
  fn.mockImplementation = (impl: any) => {
    fn.mock.mockImplementation(impl)
    return fn
  }
  fn.mockResolvedValue = (val: any) => {
    fn.mock.mockImplementation(async () => val)
    return fn
  }
  fn.mockReturnValue = (val: any) => {
    fn.mock.mockImplementation(() => val)
    return fn
  }
  fn.mockRejectedValue = (err: any) => {
    fn.mock.mockImplementation(async () => {
      throw err
    })
    return fn
  }
  fn.mockClear = () => fn.mock.resetCalls()
  return fn
}

export const ex = {
  fn: (impl?: any) => applyMockPolyfill(_nodeTest.mock.fn(impl)),
  spyOn: (obj: any, methodName: string) =>
    applyMockPolyfill(_nodeTest.mock.method(obj, methodName)),
  timers: _nodeTest.mock.timers,
  mock: (specifier: string, factory?: () => any) => {
    if (factory) {
      const mockExports = factory()
      const options: any = {}
      if (mockExports.default) {
        options.defaultExport = mockExports.default
        const { default: _, ...named } = mockExports
        options.namedExports = named
      } else {
        options.namedExports = mockExports
      }
      _nodeTest.mock.module(specifier, options)
    } else {
      _nodeTest.mock.module(specifier)
    }
  },
  setSystemTime: (time: number | Date) => {
    try {
      _nodeTest.mock.timers.enable({
        apis: ['Date', 'setTimeout', 'setInterval', 'setImmediate'],
      })
    } catch {
      /* ignore if already enabled */
    }
    _nodeTest.mock.timers.setTime(time.valueOf() as number)
  },
  advanceTimersByTime: (ms: number) => {
    try {
      _nodeTest.mock.timers.enable({
        apis: ['Date', 'setTimeout', 'setInterval', 'setImmediate'],
      })
    } catch {
      /* ignore */
    }
    _nodeTest.mock.timers.tick(ms)
  },
  useFakeTimers: () => {
    try {
      _nodeTest.mock.timers.enable({
        apis: ['Date', 'setTimeout', 'setInterval', 'setImmediate'],
      })
    } catch {
      /* ignore */
    }
  },
  useRealTimers: () => {
    _nodeTest.mock.timers.reset()
  },
  clearAllMocks: () => _nodeTest.mock.reset(),
}
export const assert = _nodeTest.assert || _assert
export { expect } from './expect'

import { App } from '../server/app'

export interface TestContextOptions {
  /**
   * Start the app's cron jobs during the tests. Off by default so a test run
   * never fires real jobs; run one on demand with `app.cron.trigger(name)`.
   */
  cron?: boolean
}

export function createTestContext(
  appInput: any,
  options: TestContextOptions = {}
): TestApp {
  let app = appInput

  // Handle plain ExisConfig or options object
  if (
    app &&
    typeof app === 'object' &&
    !(app instanceof App) &&
    !(app as any).isApp &&
    !(app as any).__isAppDefinition &&
    // exis({...}) definitions: boot() below runs create() and onStart
    !(app as any)._isExisAppDefinition &&
    typeof (app as any).inject !== 'function' &&
    !app.prototype?.[Symbol.for('exisjs:server_config')]
  ) {
    app = new App(app)
  }

  // Handle @Server decorated classes natively
  if (
    app &&
    typeof app === 'function' &&
    app.prototype &&
    app.prototype[Symbol.for('exisjs:server_config')]
  ) {
    const serverConfig = app.prototype[Symbol.for('exisjs:server_config')]
    const instance = new App({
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
        await serverInstance.onClose(instance)
      }
    }

    app = instance
  }

  process.on('unhandledRejection', (reason) => {
    console.error('UNHANDLED REJECTION DETECTED:', reason)
  })

  before(async () => {
    // boot() already runs onStart, the database connect and onReady
    const booted = typeof (app as any).boot === 'function'
    if (booted) {
      // Share one boot with the request client (it reads _bootPromise), so
      // the app is created once and the instance closed below is the one used
      const definition = app as any
      if (!definition._bootPromise) definition._bootPromise = definition.boot()
      const bootedApp = await definition._bootPromise
      if (bootedApp) app = bootedApp
    } else {
      if (typeof app.create === 'function') {
        await app.create()
      }
      if (typeof app.onStartHook === 'function') {
        await app.onStartHook(app)
      }
    }

    if (options.cron && app?.cron) {
      app.cron.autoStart = true
      app.cron.startAll()
    }

    // Same rule as the server: a required database that can't connect fails
    // the tests with its error, instead of failing them later one by one
    const { DatabaseManager } = await import('../database/lifecycle')
    if (DatabaseManager.size > 0) {
      await DatabaseManager.connectAll(app?.log)
    }
    if (!booted && typeof app?.onReadyHook === 'function') {
      await app.onReadyHook(app)
    }

    // Wait for Mongoose to finish connecting to prevent node:test race conditions
    // where tests finish faster than the DB connection, causing node:test to cancel them.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createRequire } = require('node:module')
      const requireFromCwd = createRequire(process.cwd() + '/package.json')
      const mongoose = requireFromCwd('mongoose')
      if (mongoose.__connectionPromise) {
        await mongoose.__connectionPromise
      } else if (mongoose.connection && mongoose.connection.readyState === 2) {
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        await mongoose.connection.asPromise().catch(() => {})
      }
    } catch {
      // noop
    }

    // Flush the microtask queue so that background promises (like mongoose.connect)
    // fully resolve before the test suite starts.
    await new Promise((r) => setTimeout(r, 50))
  })

  after(async () => {
    // Attempt graceful shutdown of database connections to let event loop exit
    // Mongoose
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createRequire } = require('node:module')
      const requireFromCwd = createRequire(process.cwd() + '/package.json')
      const mongoose = requireFromCwd('mongoose')
      if (mongoose.connection && mongoose.connection.readyState !== 0) {
        if (mongoose.connection.readyState === 2) {
          // 2 = connecting
          // eslint-disable-next-line @typescript-eslint/no-empty-function
          await mongoose.connection.asPromise().catch(() => {})
        }
        await mongoose.disconnect()
      }
    } catch {
      // mongoose not installed or used
    }

    // Prisma
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { prisma } = require('../integrations/prisma') as any
      if (prisma && typeof prisma.$disconnect === 'function') {
        await prisma.$disconnect()
      }
    } catch {
      // Prisma not used
    }

    // User-registered cleanups (e.g. Prisma $disconnect)
    for (const hook of userCleanupHooks) {
      try {
        await hook()
      } catch (err) {
        console.error('Testing: user cleanup hook failed', err)
      }
    }

    // Redis
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { redis } = require('../integrations/redis') as any
      if (redis && typeof redis.quit === 'function') {
        await redis.quit()
      }
    } catch {
      // Redis not used
    }

    // Call the built-in graceful shutdown which cleans up the queue,
    // cron jobs, database connections, and running servers.
    if (typeof app.close === 'function') {
      await app.close()
    }
  })

  return createTestApp(app)
}
