// S3 (0.11.0): /metrics also reports the backpressure queue, databases and
// cron jobs, read at scrape time so the request path stays the same
import { describe, it, expect, createTestApp } from '../src/testing'
import { App } from '../src/server/app'
import { DatabaseManager, registerDatabase } from '../src/database'
import { backpressureMiddleware } from '../src/middleware/backpressure'
import { render, type MetricsSnapshot } from '../src/server/metrics'

function metricValue(text: string, series: string): number | undefined {
  const line = text.split('\n').find((l) => l.startsWith(series + ' '))
  return line === undefined ? undefined : Number(line.slice(series.length + 1))
}

const base = (): MetricsSnapshot => ({
  requests: {},
  durations: {},
  inFlight: 0,
  rss: 0,
  heapUsed: 0,
  eventLoopLagP99: 0,
  startTime: 0,
})

describe('metrics sources', () => {
  it('reports heap usage and leaves out sections that are not configured', async () => {
    const text = (
      await createTestApp(new App({ metrics: true })).get('/metrics')
    ).text
    expect(text).toContain('nodejs_heap_used_bytes ')
    expect(text).toContain('nodejs_heap_total_bytes ')
    expect(text).not.toContain('exis_queue_')
    expect(text).not.toContain('exis_database')
    expect(text).not.toContain('exis_cron_')
  })

  it('counts waiting and rejected requests of the queue', async () => {
    const app = new App({
      metrics: true,
      queue: { maxConcurrent: 1, maxQueue: 1 },
    })
    let open!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => (open = r))
    const inside = new Promise<void>((r) => (entered = r))
    app.get('/slow', async () => {
      entered()
      await gate
      return { ok: true }
    })
    const client = createTestApp(app)
    // The test client sends a request only once it is awaited
    const first = Promise.resolve(client.get('/slow'))
    await inside
    const second = Promise.resolve(client.get('/slow'))
    await new Promise((r) => setTimeout(r, 20))
    expect((await client.get('/slow')).status).toBe(503)

    // The scrape is not queued behind the slow requests
    const during = (await client.get('/metrics')).text
    expect(metricValue(during, 'exis_queue_waiting_requests')).toBe(1)
    expect(metricValue(during, 'exis_queue_rejected_total')).toBe(1)

    open()
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(200)
    const after = (await client.get('/metrics')).text
    expect(metricValue(after, 'exis_queue_waiting_requests')).toBe(0)
    expect(metricValue(after, 'exis_queue_rejected_total')).toBe(1)
  })

  it('counts a queue timeout as rejected and frees its place', async () => {
    const mw = backpressureMiddleware({
      maxConcurrent: 1,
      maxQueue: 5,
      timeoutMs: 10,
    })
    const fakeRes = () => {
      const listeners: (() => void)[] = []
      return {
        raw: {
          once: (_e: string, fn: () => void) => listeners.push(fn),
        },
        close: () => listeners.forEach((fn) => fn()),
      }
    }
    const holder = fakeRes()
    mw({} as any, holder as any, () => {})
    const errors: unknown[] = []
    mw({} as any, fakeRes() as any, ((err: unknown) => errors.push(err)) as any)
    expect(mw.stats()).toEqual({ active: 1, waiting: 1, rejected: 0 })
    await new Promise((r) => setTimeout(r, 40))
    expect(errors.length).toBe(1)
    expect(mw.stats()).toEqual({ active: 1, waiting: 0, rejected: 1 })
    holder.close()
    expect(mw.stats().active).toBe(0)
  })

  it('reports registered, connected and healthy databases', async () => {
    DatabaseManager.clear()
    try {
      registerDatabase({
        name: 'main',
        connect: () => {},
        disconnect: () => {},
        isHealthy: () => true,
      })
      registerDatabase({
        name: 'reports',
        connect: () => {},
        disconnect: () => {},
        isHealthy: () => false,
      })
      await DatabaseManager.connectAll()
      const text = (
        await createTestApp(new App({ metrics: true })).get('/metrics')
      ).text
      expect(metricValue(text, 'exis_databases_registered')).toBe(2)
      expect(metricValue(text, 'exis_databases_connected')).toBe(2)
      expect(metricValue(text, 'exis_database_up{database="main"}')).toBe(1)
      expect(metricValue(text, 'exis_database_up{database="reports"}')).toBe(0)
      expect(text).toContain(
        'exis_database_health_check_seconds{database="main"} '
      )
    } finally {
      DatabaseManager.clear()
    }
  })

  it('counts cron runs, failures and durations per job', async () => {
    const app = new App({ metrics: true, logger: false })
    let fail = false
    app.cron.schedule({
      name: 'sync',
      schedule: '0 0 * * *',
      run: async () => {
        await new Promise((r) => setTimeout(r, 15))
        if (fail) throw new Error('boom')
      },
    })
    await app.cron.trigger('sync')
    fail = true
    await app.cron.trigger('sync')

    const text = (await createTestApp(app).get('/metrics')).text
    expect(metricValue(text, 'exis_cron_runs_total{job="sync"}')).toBe(2)
    expect(metricValue(text, 'exis_cron_failures_total{job="sync"}')).toBe(1)
    expect(metricValue(text, 'exis_cron_running{job="sync"}')).toBe(0)
    expect(
      metricValue(text, 'exis_cron_run_duration_seconds_count{job="sync"}')
    ).toBe(2)
    const sum = metricValue(
      text,
      'exis_cron_run_duration_seconds_sum{job="sync"}'
    )!
    expect(sum).toBeGreaterThan(0.02)
    expect(text).toContain('# TYPE exis_cron_run_duration_seconds summary')
  })

  it('sums queue and cron series across workers, databases per worker', () => {
    const snap = (worker: number): MetricsSnapshot => ({
      ...base(),
      worker,
      heapTotal: 10,
      queue: { waiting: worker, rejected: 2 },
      databases: { registered: 1, connected: worker - 1 },
      cron: {
        sync: {
          runs: 3,
          failures: 1,
          completed: 3,
          durationSum: 0.5,
          running: worker === 2,
        },
      },
    })
    const text = render([snap(1), snap(2)], {
      main: { name: 'main', status: 'connected', latencyMs: 4 },
    })
    expect(metricValue(text, 'exis_queue_waiting_requests')).toBe(3)
    expect(metricValue(text, 'exis_queue_rejected_total')).toBe(4)
    expect(metricValue(text, 'exis_databases_connected{worker="1"}')).toBe(0)
    expect(metricValue(text, 'exis_databases_connected{worker="2"}')).toBe(1)
    expect(metricValue(text, 'exis_database_up{database="main"}')).toBe(1)
    expect(
      metricValue(text, 'exis_database_health_check_seconds{database="main"}')
    ).toBe(0.004)
    expect(metricValue(text, 'exis_cron_runs_total{job="sync"}')).toBe(6)
    expect(metricValue(text, 'exis_cron_failures_total{job="sync"}')).toBe(2)
    expect(metricValue(text, 'exis_cron_running{job="sync"}')).toBe(1)
    expect(
      metricValue(text, 'exis_cron_run_duration_seconds_sum{job="sync"}')
    ).toBe(1)
    expect(metricValue(text, 'nodejs_heap_total_bytes{worker="2"}')).toBe(10)
    // Every new TYPE line is followed by at least one sample
    const lines = text.trim().split('\n')
    lines.forEach((line, i) => {
      if (line.startsWith('# TYPE exis_')) {
        const name = line.split(' ')[2]
        expect(lines[i + 1]?.startsWith(name)).toBe(true)
      }
    })
  })
})
