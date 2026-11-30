import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from '../src/testing/index'
import { App } from '../src/server/app'
import { cron } from '../src/cron/manager'

describe('Cron Execution, Overlap Prevention & Resilience', () => {
  let app: App

  beforeEach(() => {
    app = new App()
  })

  afterEach(() => {
    app.cron.stopAll()
  })

  describe('Scheduling & Manual Triggers', () => {
    it('executes scheduled cron job and tracks stats', async () => {
      let executed = false
      let receivedIteration = 0

      const job = app.cron.schedule({
        name: 'test-sync',
        schedule: '* * * * *',
        autoStart: false,
        run: async ({ iteration }) => {
          executed = true
          receivedIteration = iteration
          return { done: true }
        },
      })

      expect(job.name).toBe('test-sync')
      expect(job.getStatus()).toBe('idle')

      const result = await job.trigger()
      expect(result).toEqual({ done: true })
      expect(executed).toBe(true)
      expect(receivedIteration).toBe(1)

      const stats = job.getStats()
      expect(stats.executionCount).toBe(1)
      expect(stats.failureCount).toBe(0)
      expect(stats.lastDurationMs).toBeDefined()
    })

    it('supports pause and resume controls', () => {
      const job = app.cron.schedule('pause-test', '* * * * *', () => {})
      expect(job.getStatus()).toBe('idle')

      job.pause()
      expect(job.getStatus()).toBe('paused')
      expect(job.getStats().nextRun).toBeUndefined()

      job.resume()
      expect(job.getStatus()).toBe('idle')
      expect(job.getStats().nextRun).toBeDefined()
    })
  })

  describe('Concurrent Overlap Prevention (preventOverlap: true)', () => {
    it('prevents simultaneous executions when a job takes longer than its interval', async () => {
      let activeExecutions = 0
      let maxConcurrent = 0
      let totalRuns = 0

      const job = app.cron.schedule({
        name: 'overlap-job',
        schedule: '* * * * *',
        preventOverlap: true,
        autoStart: false,
        run: async () => {
          activeExecutions++
          totalRuns++
          if (activeExecutions > maxConcurrent) {
            maxConcurrent = activeExecutions
          }
          await new Promise((r) => setTimeout(r, 60))
          activeExecutions--
        },
      })

      // Trigger parallel executions simultaneously
      await Promise.all([job.trigger(), job.trigger(), job.trigger()])

      expect(maxConcurrent).toBe(1)
      expect(totalRuns).toBe(1) // overlapping triggers were skipped
    })
  })

  describe('Error Sandbox & Resilience', () => {
    it('isolates errors without crashing and records failure statistics', async () => {
      let errorHookTriggered = false
      let capturedErrorMessage = ''

      const job = app.cron.schedule({
        name: 'failing-job',
        schedule: '* * * * *',
        autoStart: false,
        run: async () => {
          throw new Error('Database disconnected')
        },
        onError: async (err) => {
          errorHookTriggered = true
          capturedErrorMessage = err.message
        },
      })

      // Trigger should safely resolve without throwing out to caller
      await job.trigger()

      expect(errorHookTriggered).toBe(true)
      expect(capturedErrorMessage).toBe('Database disconnected')

      const stats = job.getStats()
      expect(stats.executionCount).toBe(1)
      expect(stats.failureCount).toBe(1)
      expect(stats.lastError).toBe('Database disconnected')
    })

    it('supports retry logic on transient failures', async () => {
      let attempts = 0

      const job = app.cron.schedule({
        name: 'retry-job',
        schedule: '* * * * *',
        autoStart: false,
        retries: 2,
        retryDelayMs: 20,
        run: async () => {
          attempts++
          if (attempts < 3) {
            throw new Error('Temporary network glitch')
          }
          return 'success_after_retries'
        },
      })

      const result = await job.trigger()
      expect(result).toBe('success_after_retries')
      expect(attempts).toBe(3)
      expect(job.getStats().failureCount).toBe(0)
    })
  })

  describe('Interval and Timeout Task Helpers', () => {
    it('runs one-time timeout task', async () => {
      let timeoutRan = false
      // Jobs do not start under NODE_ENV=test unless asked to
      app.cron.autoStart = true
      app.cron.timeout('one-time-task', 15, async () => {
        timeoutRan = true
      })

      await new Promise((r) => setTimeout(r, 45))
      expect(timeoutRan).toBe(true)
    })

    it('runs recurring interval task', async () => {
      let tickCount = 0
      // Jobs do not start under NODE_ENV=test unless asked to
      app.cron.autoStart = true
      app.cron.interval('recurring-interval', 25, async () => {
        tickCount++
      })

      await new Promise((r) => setTimeout(r, 120))
      expect(tickCount).toBeGreaterThanOrEqual(2)
    })
  })

  describe('Functional Definition Helper (cron API)', () => {
    it('creates a typed functional cron definition object', () => {
      const def = cron('0 0 * * *', async () => {})
      expect(def.__isExisCron).toBe(true)
      expect(def.options.schedule).toBe('0 0 * * *')
      expect(typeof def.handler).toBe('function')
    })
  })
})

describe('Cron jobs under NODE_ENV=test (BUG-05)', () => {
  it('registers jobs without starting them, and trigger() runs one on demand', async () => {
    const app = new App()
    let runs = 0
    app.cron.interval('quiet', 5, () => {
      runs++
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(runs).toBe(0)
    expect(app.cron.has('quiet')).toBe(true)

    await app.cron.trigger('quiet')
    expect(runs).toBe(1)
    app.cron.stopAll()
  })
})

/** A shared lock that honours TTLs and records every decision. */
function fakeLock() {
  const expires = new Map<string, number>()
  const granted: string[] = []
  const denied: string[] = []
  const ttls: number[] = []
  let releases = 0
  return {
    granted,
    denied,
    ttls,
    get releases() {
      return releases
    },
    acquire: (key: string, ttlMs: number) => {
      ttls.push(ttlMs)
      if ((expires.get(key) ?? 0) > Date.now()) {
        denied.push(key)
        return false
      }
      expires.set(key, Date.now() + ttlMs)
      granted.push(key)
      return true
    },
    release: (key: string) => {
      releases++
      expires.delete(key)
    },
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('Distributed cron lock (ENT-1)', () => {
  it('runs a scheduled interval job once per tick across two instances', async () => {
    const lock = fakeLock()
    let runs = 0
    const instances = [new App(), new App()]
    for (const [n, app] of instances.entries()) {
      if (n === 1) await sleep(300) // second instance boots 300ms later
      app.cron.autoStart = true
      app.cron.lock = lock
      app.cron.interval('report', 500, async () => {
        runs++ // a 1ms job: finishes long before the other instance's timer
        await sleep(1)
      })
    }
    await sleep(2300)
    for (const app of instances) app.cron.stopAll()

    // Every tick ran exactly once, and the lock was never released early
    expect(runs).toBe(lock.granted.length)
    expect(new Set(lock.granted).size).toBe(lock.granted.length)
    expect(lock.releases).toBe(0)
    for (const key of lock.granted) {
      const [name, tick] = key.split(':')
      expect(name).toBe('report')
      expect(Number(tick) % 500).toBe(0)
    }
    // The lock covers the whole interval
    expect(Math.min(...lock.ttls)).toBeGreaterThanOrEqual(500)
  })

  it('runs a cron pattern once per tick across two instances', async () => {
    const lock = fakeLock()
    let runs = 0
    const instances = [new App(), new App()]
    for (const [n, app] of instances.entries()) {
      if (n === 1) await sleep(300)
      app.cron.autoStart = true
      app.cron.lock = lock
      app.cron.schedule({
        name: 'every-second',
        schedule: '* * * * * *',
        run: async () => {
          runs++
          await sleep(1)
        },
      })
    }
    await sleep(2600)
    for (const app of instances) app.cron.stopAll()

    expect(runs).toBeGreaterThanOrEqual(2)
    expect(runs).toBe(lock.granted.length)
    expect(new Set(lock.granted).size).toBe(lock.granted.length)
    for (const key of lock.granted) {
      expect(Number(key.split(':')[1]) % 1000).toBe(0)
    }
    // Both instances fire for each tick; the later one is refused
    expect(lock.denied.length).toBeGreaterThan(0)
    expect(lock.releases).toBe(0)
  })

  it('does not run a tick again after the first run finished', async () => {
    const lock = fakeLock()
    const app = new App()
    app.cron.autoStart = true
    app.cron.lock = lock
    let runs = 0
    app.cron.interval('once-per-tick', 100, () => {
      runs++
    })
    // A second instance firing for the tick of the first run
    const key = () => lock.granted[0]
    await sleep(160)
    app.cron.stopAll()
    expect(runs).toBeGreaterThanOrEqual(1)
    expect(lock.acquire(key(), 100)).toBe(false)
  })

  it('skips a run while another instance holds the lock', async () => {
    const app = new App()
    app.cron.autoStart = true
    app.cron.lock = { acquire: () => false, release: () => {} }
    let runs = 0
    app.cron.interval('report', 20, () => {
      runs++
    })
    await sleep(80)
    app.cron.stopAll()
    expect(runs).toBe(0)
  })
})
