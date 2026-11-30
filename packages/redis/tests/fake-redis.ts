// An in-memory stand-in for a Redis server, implementing RedisClientLike
// with Redis semantics: PX expiry by wall-clock time, SET NX, and EVAL /
// EVALSHA of the package's Lua scripts. Each script is run by a JavaScript
// twin, picked by the exact script text, in one synchronous step, so it is
// as atomic as the Lua version is inside Redis. Every command yields to the
// event loop first, so concurrent callers interleave like network clients.
import crypto from 'node:crypto'
import type { RedisArg, RedisClientLike } from '../src/client'
import {
  HOLD_SCRIPT,
  INCREMENT_SCRIPT,
  PEEK_SCRIPT,
  RELEASE_SCRIPT,
} from '../src/scripts'

interface Entry {
  value: string
  /** Epoch ms, or null for no expiry */
  expiresAt: number | null
}

type Script = (keys: string[], args: string[]) => unknown

export class FakeRedis implements RedisClientLike {
  private data = new Map<string, Entry>()
  private loaded = new Set<string>()
  private scripts = new Map<string, Script>()
  /** Command names in the order received, for assertions */
  readonly commands: string[] = []

  constructor() {
    this.scripts.set(INCREMENT_SCRIPT, ([key], [windowMs]) => {
      const count = this.incr(key)
      let ttl = this.pttl(key)
      if (ttl < 0) {
        this.pexpire(key, Number(windowMs))
        ttl = Number(windowMs)
      }
      return [count, ttl]
    })
    this.scripts.set(PEEK_SCRIPT, ([key]) => {
      const entry = this.read(key)
      if (!entry) return null
      return [Number(entry.value), this.pttl(key)]
    })
    this.scripts.set(RELEASE_SCRIPT, ([key], [token]) => {
      if (this.read(key)?.value !== token) return 0
      this.data.delete(key)
      return 1
    })
    this.scripts.set(HOLD_SCRIPT, ([key], [token, keepMs]) => {
      if (this.read(key)?.value !== token) return 0
      const ttl = this.pttl(key)
      if (ttl < 0 || ttl > Number(keepMs)) this.pexpire(key, Number(keepMs))
      return 1
    })
  }

  async eval(
    script: string,
    numKeys: number,
    ...args: RedisArg[]
  ): Promise<unknown> {
    await yieldToLoop()
    this.commands.push('eval')
    const run = this.scripts.get(script)
    if (!run) throw new Error('ERR fake Redis does not know this script')
    this.loaded.add(sha1(script))
    return this.runScript(run, numKeys, args)
  }

  async evalsha(
    sha: string,
    numKeys: number,
    ...args: RedisArg[]
  ): Promise<unknown> {
    await yieldToLoop()
    this.commands.push('evalsha')
    if (!this.loaded.has(sha)) {
      throw new Error('NOSCRIPT No matching script. Please use EVAL.')
    }
    const script = [...this.scripts.keys()].find((s) => sha1(s) === sha)!
    return this.runScript(this.scripts.get(script)!, numKeys, args)
  }

  async get(key: string): Promise<string | null> {
    await yieldToLoop()
    this.commands.push('get')
    return this.read(key)?.value ?? null
  }

  async set(
    key: string,
    value: string,
    px: 'PX',
    ttlMs: number,
    nx?: 'NX'
  ): Promise<'OK' | null> {
    await yieldToLoop()
    this.commands.push(nx ? 'set nx' : 'set')
    if (px !== 'PX' || !Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new Error('ERR invalid expire time in set')
    }
    if (nx === 'NX' && this.read(key)) return null
    this.data.set(key, { value: String(value), expiresAt: Date.now() + ttlMs })
    return 'OK'
  }

  async del(key: string): Promise<number> {
    await yieldToLoop()
    this.commands.push('del')
    const existed = this.read(key) !== undefined
    this.data.delete(key)
    return existed ? 1 : 0
  }

  /** Keys currently stored (expired ones dropped), for assertions */
  keys(): string[] {
    return [...this.data.keys()].filter((k) => this.read(k))
  }

  /** Remaining time to live in ms, like PTTL */
  pttl(key: string): number {
    const entry = this.read(key)
    if (!entry) return -2
    if (entry.expiresAt === null) return -1
    return Math.max(0, entry.expiresAt - Date.now())
  }

  /** Forgets every loaded script, like SCRIPT FLUSH */
  flushScripts(): void {
    this.loaded.clear()
  }

  private runScript(run: Script, numKeys: number, args: RedisArg[]): unknown {
    const strings = args.map(String)
    return run(strings.slice(0, numKeys), strings.slice(numKeys))
  }

  private read(key: string): Entry | undefined {
    const entry = this.data.get(key)
    if (!entry) return undefined
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.data.delete(key)
      return undefined
    }
    return entry
  }

  private incr(key: string): number {
    const entry = this.read(key)
    const next = (entry ? Number(entry.value) : 0) + 1
    if (!Number.isInteger(next)) {
      throw new Error('ERR value is not an integer or out of range')
    }
    this.data.set(key, {
      value: String(next),
      expiresAt: entry?.expiresAt ?? null,
    })
    return next
  }

  private pexpire(key: string, ms: number): void {
    const entry = this.read(key)
    if (entry) entry.expiresAt = Date.now() + ms
  }
}

function sha1(script: string): string {
  return crypto.createHash('sha1').update(script).digest('hex')
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}
