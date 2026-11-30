// Records which in-process stores the app relies on, so a production start
// can say that their state is not shared between instances.

export type MemoryStoreKind =
  'rate limit' | 'idempotency' | 'cron lock' | 'cache'

const used = new Set<MemoryStoreKind>()

export function noteMemoryStore(kind: MemoryStoreKind): void {
  used.add(kind)
}

export function notedMemoryStores(): ReadonlySet<MemoryStoreKind> {
  return used
}

let warned = false

/** For tests: forget what was noted and warned */
export function resetMemoryStoreNotes(): void {
  used.clear()
  warned = false
}

/** Logs the warning once per process, and only when some store is listed */
export function warnMemoryStoresOnce(
  log: { warn: (msg: string) => void },
  kinds: MemoryStoreKind[]
): void {
  if (warned || kinds.length === 0) return
  warned = true
  log.warn(memoryStoreWarning(kinds))
}

const EFFECTS: Record<MemoryStoreKind, string> = {
  'rate limit': 'rate limits multiply by the instance count',
  'cron lock': 'cron jobs run on every instance',
  idempotency: 'idempotency keys are not shared, so a retry can run twice',
  cache: 'each instance caches separately and @CacheEvict clears only its own',
}

export function memoryStoreWarning(kinds: MemoryStoreKind[]): string {
  return (
    `[exis] In-memory stores in use: ${kinds.join(', ')}. ` +
    `They live in this process only. With more than one instance, ${kinds.map((k) => EFFECTS[k]).join('; ')}. ` +
    'Use shared stores such as @exisjs/redis or @exisjs/mongo, or set memoryStoreWarning: false in exis.config.ts if the app runs as one instance.'
  )
}
