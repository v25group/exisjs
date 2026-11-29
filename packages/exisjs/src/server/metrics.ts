// Prometheus metrics for `metrics: { enabled: true }`.
//
// Requests are labelled by route pattern (`/users/:id`), never the raw URL,
// so the number of series stays bounded. In cluster mode every worker keeps
// its own numbers; a scrape that reaches any worker asks the primary to
// collect all of them, so counters never jump between workers.

import cluster from 'node:cluster'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { Handler } from '../types'
import type { BackpressureStats } from '../middleware/backpressure'
import type { CronJobStats } from '../cron/types'
import type { DatabaseHealthInfo } from '../database/lifecycle'

/** Seconds; the usual Prometheus client defaults */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
const UNMATCHED = '(unmatched)'
const SEP = '\u0000'

interface Histogram {
  buckets: number[] // per bucket, not cumulative
  sum: number
  count: number
}

interface CronSnapshot {
  runs: number // started
  failures: number
  completed: number
  durationSum: number // seconds
  running: boolean
}

/** One process's numbers, sent over IPC in cluster mode */
export interface MetricsSnapshot {
  worker?: number
  requests: Record<string, number> // method SEP route SEP status
  durations: Record<string, Histogram> // method SEP route
  inFlight: number
  rss: number
  heapUsed: number
  heapTotal?: number
  eventLoopLagP99: number // seconds
  startTime: number // seconds since epoch
  /** Present when `queue` (backpressure) is configured */
  queue?: { waiting: number; rejected: number }
  /** Present when databases are registered */
  databases?: { registered: number; connected: number }
  cron?: Record<string, CronSnapshot>
}

/**
 * Where the registry reads numbers other parts of the app already keep.
 * They are read when `/metrics` is scraped, never per request.
 */
export interface MetricsSources {
  queue?: () => BackpressureStats
  databases?: () => { registered: number; connected: number }
  cron?: () => CronJobStats[]
}

export class MetricsRegistry {
  private requests = new Map<string, number>()
  private durations = new Map<string, Histogram>()
  private inFlight = 0
  private readonly lag = monitorEventLoopDelay({ resolution: 20 })
  private readonly startTime = Date.now() / 1000

  constructor(private readonly sources: MetricsSources = {}) {
    this.lag.enable()
  }

  /** Global middleware: counts every request, matched or not */
  middleware(): Handler {
    return (req, res, next) => {
      const start = process.hrtime.bigint()
      this.inFlight++
      // 'close' fires for finished, streamed and aborted responses alike
      res.raw.once('close', () => {
        this.inFlight--
        const route = (req as any).routePath ?? UNMATCHED
        // 499: the client closed the connection before the response finished
        const status = res.raw.writableFinished ? res.raw.statusCode : 499
        const seconds = Number(process.hrtime.bigint() - start) / 1e9
        this.observe(req.method, route, status, seconds)
      })
      next?.()
    }
  }

  observe(
    method: string,
    route: string,
    status: number,
    seconds: number
  ): void {
    const key = method + SEP + route
    const countKey = key + SEP + status
    this.requests.set(countKey, (this.requests.get(countKey) ?? 0) + 1)
    let h = this.durations.get(key)
    if (!h) {
      h = { buckets: new Array(BUCKETS.length).fill(0), sum: 0, count: 0 }
      this.durations.set(key, h)
    }
    h.sum += seconds
    h.count++
    const i = BUCKETS.findIndex((b) => seconds <= b)
    if (i !== -1) h.buckets[i]++
  }

  snapshot(): MetricsSnapshot {
    const mem = process.memoryUsage()
    const snapshot: MetricsSnapshot = {
      worker: cluster.worker?.id,
      requests: Object.fromEntries(this.requests),
      durations: Object.fromEntries(this.durations),
      inFlight: this.inFlight,
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      eventLoopLagP99: this.lag.percentile(99) / 1e9,
      startTime: this.startTime,
    }
    const { queue, databases, cron } = this.sources
    if (queue) {
      const q = queue()
      snapshot.queue = { waiting: q.waiting, rejected: q.rejected }
    }
    const db = databases?.()
    if (db && db.registered > 0) snapshot.databases = db
    const jobs = cron?.()
    if (jobs && jobs.length > 0) {
      snapshot.cron = {}
      for (const job of jobs) {
        snapshot.cron[job.name] = {
          runs: job.executionCount,
          failures: job.failureCount,
          completed: job.completedCount ?? 0,
          durationSum: (job.totalDurationMs ?? 0) / 1000,
          running: job.status === 'running',
        }
      }
    }
    return snapshot
  }

  /** This process's numbers, or every worker's in cluster mode */
  async collect(): Promise<MetricsSnapshot[]> {
    if (!cluster.isWorker || !process.send) return [this.snapshot()]
    try {
      return await requestFromPrimary()
    } catch {
      return [this.snapshot()] // primary did not answer: still serve something
    }
  }

  stop(): void {
    this.lag.disable()
  }
}

// ─── Cluster ─────────────────────────────────────────────────────────────────

let nextRequest = 0
const pending = new Map<number, (s: MetricsSnapshot[]) => void>()
let workerListener = false

/** In a worker: answer the primary's snapshot requests and its replies */
export function listenAsWorker(registry: MetricsRegistry): void {
  if (!cluster.isWorker || workerListener) return
  workerListener = true
  process.on('message', (msg: any) => {
    if (msg?.type === 'exis:metrics:snapshot') {
      process.send?.({
        type: 'exis:metrics:snapshot-reply',
        id: msg.id,
        snapshot: registry.snapshot(),
      })
    } else if (msg?.type === 'exis:metrics:result') {
      pending.get(msg.id)?.(msg.snapshots)
      pending.delete(msg.id)
    }
  })
}

function requestFromPrimary(): Promise<MetricsSnapshot[]> {
  return new Promise((resolve, reject) => {
    const id = nextRequest++
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('metrics: no answer from the cluster primary'))
    }, 2000)
    timer.unref()
    pending.set(id, (snapshots) => {
      clearTimeout(timer)
      resolve(snapshots)
    })
    process.send!({ type: 'exis:metrics:collect', id })
  })
}

/**
 * In the primary: when a worker asks, collect a snapshot from every live
 * worker (waiting at most 1 s) and send them all back to it.
 */
export function handlePrimaryMessage(
  from: import('node:cluster').Worker,
  msg: any
): boolean {
  if (msg?.type !== 'exis:metrics:collect') return false
  const workers = Object.values(cluster.workers ?? {}).filter(
    (w): w is import('node:cluster').Worker => !!w && w.isConnected()
  )
  const snapshots: MetricsSnapshot[] = []
  const collectId = `${from.id}:${msg.id}`
  const listeners = new Map<import('node:cluster').Worker, (m: any) => void>()
  let done = false
  const reply = () => {
    if (done) return
    done = true
    clearTimeout(timer)
    // A worker that never answered must not keep a listener per scrape
    for (const [w, fn] of listeners) w.off('message', fn)
    if (from.isConnected()) {
      from.send({ type: 'exis:metrics:result', id: msg.id, snapshots })
    }
  }
  const timer = setTimeout(reply, 1000)
  timer.unref()
  for (const w of workers) {
    const onReply = (m: any) => {
      if (m?.type !== 'exis:metrics:snapshot-reply' || m.id !== collectId)
        return
      snapshots.push(m.snapshot)
      if (snapshots.length === workers.length) reply()
    }
    listeners.set(w, onReply)
    w.on('message', onReply)
    w.send({ type: 'exis:metrics:snapshot', id: collectId })
  }
  if (workers.length === 0) reply()
  return true
}

// ─── Prometheus text format ──────────────────────────────────────────────────

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function labels(pairs: Record<string, string | number | undefined>): string {
  const parts: string[] = []
  for (const [k, v] of Object.entries(pairs)) {
    if (v !== undefined) parts.push(`${k}="${escapeLabel(String(v))}"`)
  }
  return parts.length > 0 ? `{${parts.join(',')}}` : ''
}

/**
 * Prometheus text exposition (version 0.0.4); request, queue and cron series
 * are summed across workers. `health` is the database health check of the
 * process that answers the scrape.
 */
export function render(
  snapshots: MetricsSnapshot[],
  health?: Record<string, DatabaseHealthInfo>
): string {
  const requests = new Map<string, number>()
  const durations = new Map<string, Histogram>()
  let inFlight = 0
  for (const s of snapshots) {
    inFlight += s.inFlight
    for (const [k, v] of Object.entries(s.requests)) {
      requests.set(k, (requests.get(k) ?? 0) + v)
    }
    for (const [k, h] of Object.entries(s.durations)) {
      const total = durations.get(k)
      if (!total) {
        durations.set(k, {
          buckets: [...h.buckets],
          sum: h.sum,
          count: h.count,
        })
      } else {
        h.buckets.forEach((n, i) => (total.buckets[i] += n))
        total.sum += h.sum
        total.count += h.count
      }
    }
  }

  const out: string[] = []
  out.push(
    '# HELP http_requests_total Requests answered, by route pattern, method and status.',
    '# TYPE http_requests_total counter'
  )
  for (const [key, n] of [...requests].sort()) {
    const [method, route, status] = key.split(SEP)
    out.push(`http_requests_total${labels({ method, route, status })} ${n}`)
  }

  out.push(
    '# HELP http_request_duration_seconds Time to answer a request, by route pattern and method.',
    '# TYPE http_request_duration_seconds histogram'
  )
  for (const [key, h] of [...durations].sort()) {
    const [method, route] = key.split(SEP)
    let cumulative = 0
    BUCKETS.forEach((le, i) => {
      cumulative += h.buckets[i]
      out.push(
        `http_request_duration_seconds_bucket${labels({ method, route, le })} ${cumulative}`
      )
    })
    out.push(
      `http_request_duration_seconds_bucket${labels({ method, route, le: '+Inf' })} ${h.count}`,
      `http_request_duration_seconds_sum${labels({ method, route })} ${h.sum}`,
      `http_request_duration_seconds_count${labels({ method, route })} ${h.count}`
    )
  }

  out.push(
    '# HELP http_requests_in_flight Requests being handled now.',
    '# TYPE http_requests_in_flight gauge',
    `http_requests_in_flight ${inFlight}`
  )

  renderQueue(out, snapshots)

  // Per process: summing memory or lag across workers would mean nothing
  const gauges: [string, string, (s: MetricsSnapshot) => number | undefined][] =
    [
      [
        'process_resident_memory_bytes',
        'Resident memory size in bytes.',
        (s) => s.rss,
      ],
      [
        'nodejs_heap_used_bytes',
        'V8 heap in use, in bytes.',
        (s) => s.heapUsed,
      ],
      [
        'nodejs_heap_total_bytes',
        'V8 heap allocated, in bytes.',
        (s) => s.heapTotal,
      ],
      [
        'nodejs_eventloop_lag_p99_seconds',
        'Event-loop delay, 99th percentile since start, in seconds.',
        (s) => s.eventLoopLagP99,
      ],
      [
        'process_start_time_seconds',
        'Start time since the Unix epoch, in seconds.',
        (s) => s.startTime,
      ],
    ]
  for (const [name, help, value] of gauges) {
    const rows = snapshots.filter((s) => value(s) !== undefined)
    if (rows.length === 0) continue
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`)
    for (const s of rows) {
      out.push(`${name}${labels({ worker: s.worker })} ${value(s)}`)
    }
  }

  renderDatabases(out, snapshots, health)
  renderCron(out, snapshots)
  return out.join('\n') + '\n'
}

const byName = ([a]: [string, unknown], [b]: [string, unknown]) =>
  a < b ? -1 : a > b ? 1 : 0

function renderQueue(out: string[], snapshots: MetricsSnapshot[]): void {
  let waiting = 0
  let rejected = 0
  let configured = false
  for (const s of snapshots) {
    if (!s.queue) continue
    configured = true
    waiting += s.queue.waiting
    rejected += s.queue.rejected
  }
  if (!configured) return
  out.push(
    '# HELP exis_queue_waiting_requests Requests waiting in the backpressure queue for a free slot.',
    '# TYPE exis_queue_waiting_requests gauge',
    `exis_queue_waiting_requests ${waiting}`,
    '# HELP exis_queue_rejected_total Requests answered 503 because the backpressure queue was full or the wait timed out.',
    '# TYPE exis_queue_rejected_total counter',
    `exis_queue_rejected_total ${rejected}`
  )
}

function renderDatabases(
  out: string[],
  snapshots: MetricsSnapshot[],
  health?: Record<string, DatabaseHealthInfo>
): void {
  // Per process: each worker holds its own connections
  const rows = snapshots.filter((s) => s.databases)
  const perWorker: [string, string, 'registered' | 'connected'][] = [
    [
      'exis_databases_registered',
      'Databases registered with the DatabaseManager.',
      'registered',
    ],
    [
      'exis_databases_connected',
      'Registered databases that are connected.',
      'connected',
    ],
  ]
  if (rows.length > 0) {
    for (const [name, help, key] of perWorker) {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`)
      for (const s of rows) {
        out.push(`${name}${labels({ worker: s.worker })} ${s.databases![key]}`)
      }
    }
  }

  const checks = Object.entries(health ?? {}).sort(byName)
  if (checks.length === 0) return
  out.push(
    '# HELP exis_database_up Whether the database health check passed (1) or not (0).',
    '# TYPE exis_database_up gauge'
  )
  for (const [database, info] of checks) {
    const up = info.status === 'connected' ? 1 : 0
    out.push(`exis_database_up${labels({ database })} ${up}`)
  }
  out.push(
    '# HELP exis_database_health_check_seconds Time the database health check took.',
    '# TYPE exis_database_health_check_seconds gauge'
  )
  for (const [database, info] of checks) {
    if (info.latencyMs === undefined) continue
    out.push(
      `exis_database_health_check_seconds${labels({ database })} ${info.latencyMs / 1000}`
    )
  }
}

function renderCron(out: string[], snapshots: MetricsSnapshot[]): void {
  const jobs = new Map<string, CronSnapshot>()
  for (const s of snapshots) {
    for (const [name, c] of Object.entries(s.cron ?? {})) {
      const total = jobs.get(name)
      if (!total) {
        jobs.set(name, { ...c })
      } else {
        total.runs += c.runs
        total.failures += c.failures
        total.completed += c.completed
        total.durationSum += c.durationSum
        total.running ||= c.running
      }
    }
  }
  if (jobs.size === 0) return
  const sorted = [...jobs].sort(byName)
  const series: [string, string, string, (c: CronSnapshot) => number][] = [
    [
      'exis_cron_runs_total',
      'counter',
      'Cron job runs started; retries are part of the same run.',
      (c) => c.runs,
    ],
    [
      'exis_cron_failures_total',
      'counter',
      'Cron job runs that failed after all retries.',
      (c) => c.failures,
    ],
    [
      'exis_cron_running',
      'gauge',
      'Whether the cron job is running now (1) or not (0).',
      (c) => (c.running ? 1 : 0),
    ],
  ]
  for (const [name, type, help, value] of series) {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`)
    for (const [job, c] of sorted) {
      out.push(`${name}${labels({ job })} ${value(c)}`)
    }
  }
  out.push(
    '# HELP exis_cron_run_duration_seconds Time finished cron job runs took, successful or failed.',
    '# TYPE exis_cron_run_duration_seconds summary'
  )
  for (const [job, c] of sorted) {
    out.push(
      `exis_cron_run_duration_seconds_sum${labels({ job })} ${c.durationSum}`,
      `exis_cron_run_duration_seconds_count${labels({ job })} ${c.completed}`
    )
  }
}
