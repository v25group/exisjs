import { spawn, spawnSync, ChildProcess } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { pathToFileURL } from 'node:url'
import { error, c, warn } from '../utils'
import {
  getFormattedTime,
  loadEnv,
  loadConfig,
  START_SERVER_PATH,
} from 'exisjs/internal'

const ENV_FILES = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
]

const CLOSED_CHANNEL_CODES = [
  'EPIPE',
  'ERR_IPC_CHANNEL_CLOSED',
  'ERR_IPC_DISCONNECTED',
]

export function isClosedChannelError(
  err: NodeJS.ErrnoException | null | undefined
): boolean {
  return !!err && CLOSED_CHANNEL_CODES.includes(err.code ?? '')
}

// child.send() callback: a child that already exited is expected at shutdown
function ignoreClosedChannel(err: Error | null): void {
  if (err && !isClosedChannelError(err as NodeJS.ErrnoException)) {
    console.error(`[exis] Could not signal the server process: ${err.message}`)
  }
}

export const DEFAULT_WATCH_IGNORED: (string | RegExp)[] = [
  // Dotfiles and dotfolders (.git, .vscode, .idea, etc.) except .env
  /(^|[/\\])\.(?!env)/,
  /(^|[/\\])node_modules([/\\]|$)/,
  /(^|[/\\])\.exis([/\\]|$)/,
  /(^|[/\\])\.turbo([/\\]|$)/,
  /(^|[/\\])\.next([/\\]|$)/,
  /(^|[/\\])\.cache([/\\]|$)/,
  // Lock files
  /(^|[/\\])(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|bun\.lock)$/i,
  // Tests & Coverage
  /(^|[/\\])(__tests__|\.nyc_output)([/\\]|$)/i,
  /\.(test|spec)\.[tj]sx?$/i,
  // Generated types
  /exis\.d\.ts$/,
  /\.d\.ts$/,
  // Build output, tests and runtime data folders, at the project root only
  // (paths are relative to it). Matched anywhere, they also hid source
  // folders such as src/http/api/reports or src/http/api/uploads, whose
  // edits then never reloaded (B56). Data files inside src are still
  // ignored by their extension.
  /^(dist|build|out|tests?|coverage|downloads|storage|uploads|logs|data|fixtures|reports|artifacts|public)([/\\]|$)/i,
  // Temp folders anywhere, and one-off scripts (tmp-fix.ts, scratch-import.ts)
  /(^|[/\\])(tmp|temp)([/\\]|$)/i,
  /(^|[/\\])(tmp|scratch)-[^/\\]*$/i,
  // Non-source & runtime artifact file extensions
  /\.(rar|zip|7z|tar|gz|tgz|bz2|xz|iso)$/i, // compressed archives
  /\.(bak|tmp|temp|swp|swo|lock|pid)$/i, // temporary and lock files
  /\.(log|log\.\d+|sqlite|sqlite3|db|db-shm|db-wal|db-journal)$/i, // logs and databases
  /\.(png|jpe?g|gif|svg|ico|webp|avif|mp4|webm|mov|mp3|wav|ogg)$/i, // media files
  /\.(pdf|docx?|xlsx?|pptx?|csv|tsv)$/i, // documents & spreadsheets
  /\.(md|mdx|txt|rst|adoc)$/i, // markdown & plain text documentation
]

export const RELOADABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
])

export const RELOADABLE_CONFIG_FILES = new Set([
  'tsconfig.json',
  'package.json',
  'exis.config.ts',
  'exis.config.js',
  'exis.config.mjs',
  'exis.config.cjs',
])

/**
 * chokidar's `ignored` test. Patterns apply to the path inside the project:
 * a project under a folder such as `D:\data` or `/srv/build` must still
 * reload, which matching the absolute path prevented.
 */
export function watchIgnore(
  cwd: string,
  userIgnored: (string | RegExp)[] = []
): (file: string) => boolean {
  const patterns = [...DEFAULT_WATCH_IGNORED, ...userIgnored]
  return (file) => {
    const rel = path
      .relative(cwd, path.resolve(cwd, file))
      .split(path.sep)
      .join('/')
    if (
      rel === '' ||
      rel === '..' ||
      rel.startsWith('../') ||
      path.isAbsolute(rel)
    ) {
      return false
    }
    return patterns.some((p) =>
      typeof p === 'string'
        ? rel.includes(p) || path.basename(rel) === p
        : p.test(rel)
    )
  }
}

export function shouldReloadOnFile(
  file: string,
  userIgnored: (string | RegExp)[] = [],
  customExtensions?: string[]
): boolean {
  if (!file) return false

  const normalized = file.replace(/\\/g, '/')
  const baseName = path.basename(normalized)
  const ext = path.extname(normalized).toLowerCase()

  // 1. Check user custom ignores
  for (const pattern of userIgnored) {
    if (typeof pattern === 'string') {
      if (normalized.includes(pattern) || baseName === pattern) return false
    } else if (pattern instanceof RegExp && pattern.test(normalized)) {
      return false
    }
  }

  // 2. Check default ignored patterns
  for (const regex of DEFAULT_WATCH_IGNORED) {
    if (typeof regex !== 'string' && regex.test(normalized)) return false
  }

  // 3. Environment files (.env, .env.local, .env.development, etc.)
  if (baseName === '.env' || baseName.startsWith('.env.')) {
    return true
  }

  // 4. Reloadable config files
  if (RELOADABLE_CONFIG_FILES.has(baseName)) {
    return true
  }

  // 5. Custom allowed extensions if specified by user
  if (customExtensions && customExtensions.length > 0) {
    const extSet = new Set(
      customExtensions.map((e) =>
        e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`
      )
    )
    return extSet.has(ext)
  }

  // 6. Source file extensions
  if (RELOADABLE_EXTENSIONS.has(ext)) {
    // Avoid re-triggering for declaration files like index.d.ts
    if (normalized.endsWith('.d.ts')) return false
    return true
  }

  // Any other file (e.g. .csv, .xlsx, .md, .txt, .json data file) is ignored
  return false
}

interface DevOptions {
  port?: string
  host?: string
  entry?: string
  /** Start even if another dev server appears to use the same port */
  force?: boolean
  /** Stop when the port is taken instead of using the next free one */
  strictPort?: boolean
  _disableWatch?: boolean
}

/**
 * True when the file was written at or after `since` (ms). A file that can't
 * be read counts as changed, so a reload is never lost.
 */
export async function modifiedSince(
  file: string,
  since: number
): Promise<boolean> {
  try {
    const { mtimeMs } = await fs.promises.stat(file)
    return mtimeMs >= since - 2
  } catch {
    return true
  }
}

const CHANGE_VERBS: Record<string, string> = {
  add: 'added',
  change: 'changed',
  unlink: 'deleted',
}

/** "src/a.ts changed (+2 other files: 1 added, 1 deleted)" */
export function describeChanges(changes: [string, string][]): string {
  if (changes.length === 0) return 'file changes'
  const [[first, firstEvent], ...rest] = changes
  // One spelling on every OS: src/http/route.ts, as in the rest of the output
  let out = `${first.replace(/\\/g, '/')} ${CHANGE_VERBS[firstEvent] ?? firstEvent}`
  if (rest.length > 0) {
    const counts = new Map<string, number>()
    for (const [, e] of rest) {
      const verb = CHANGE_VERBS[e] ?? e
      counts.set(verb, (counts.get(verb) ?? 0) + 1)
    }
    const detail = [...counts].map(([v, n]) => `${n} ${v}`).join(', ')
    out += ` (+${rest.length} other file${rest.length === 1 ? '' : 's'}: ${detail})`
  }
  return out
}

/** True when this process could listen on the port now. */
function canListen(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })
}

/** Waits up to `timeoutMs` for the port to be free; false if it never is. */
export async function waitForPortFree(
  port: number,
  host: string | undefined,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await canListen(port, host)) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** The PID listening on a TCP port, or null when it can't be found. */
export function findPortOwner(port: number): number | null {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8' }).stdout
      for (const line of String(out).split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/)
        if (
          cols[0] === 'TCP' &&
          cols[3] === 'LISTENING' &&
          cols[1]?.endsWith(`:${port}`)
        ) {
          return Number(cols[4]) || null
        }
      }
      return null
    }
    const out = spawnSync(
      'lsof',
      ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
      { encoding: 'utf8' }
    ).stdout
    const pid = parseInt(String(out), 10)
    return Number.isFinite(pid) ? pid : null
  } catch {
    return null
  }
}

/** The program's name for a PID (`node.exe`, `mongod`), or null. */
export function processName(pid: number): string | null {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { encoding: 'utf8' }
      ).stdout
      const m = /^"([^"]+)"/.exec(String(out).trim())
      return m ? m[1] : null
    }
    // `comm=` is the thread name on Linux ("MainThread" for Node), so ask for
    // the command line first and fall back to `comm=` only when it is empty
    const ps = (column: string) =>
      String(
        spawnSync('ps', ['-p', String(pid), '-o', column], {
          encoding: 'utf8',
        }).stdout
      )
    return programNameFromPs(ps('args='), ps('comm='))
  } catch {
    return null
  }
}

/**
 * The program name from `ps -o args=` output (`/usr/bin/node /app/x.js` ->
 * `node`), or from `ps -o comm=` output when the command line is empty.
 * A quoted first token may contain spaces; an unquoted one ends at the first
 * space (a path with spaces can't be told from its arguments).
 */
export function programNameFromPs(args: string, comm = ''): string | null {
  const line = args.trim().split(/\r?\n/)[0]?.trim() ?? ''
  const quoted = /^(["'])(.*?)\1/.exec(line)
  const program = quoted ? quoted[2] : (line.split(/\s+/)[0] ?? '')
  const base = path.posix.basename(program.replace(/\\/g, '/'))
  if (base) return base
  const fallback = path.posix.basename(comm.trim().split(/\r?\n/)[0] ?? '')
  return fallback || null
}

/** Says who holds the port, so our own processes and another program can be told apart. */
export function describePortOwner(port: number, previousAppPid: number | null) {
  const pid = findPortOwner(port)
  if (pid === null) return 'owner unknown'
  if (pid === process.pid) return "this dev server's error page"
  if (pid === previousAppPid)
    return `the previous app process, PID ${pid}, still stopping`
  const name = processName(pid)
  return `PID ${pid}${name ? ` ${name}` : ''}, another program`
}

/**
 * Adds the server's state to `.exis/dev-status.json`: restarts, the last
 * crash and current type errors, with `status: 'error'` while either exists.
 * Other tools working in the project can read it; they can't see the terminal.
 */
export function writeDevStatusFile(
  exisDir: string,
  state: {
    port: number
    pid: number | null
    startedAt: string | null
    restarts: number
    serverError: string | null
    typeErrors: string[]
  }
): void {
  const file = path.join(exisDir, 'dev-status.json')
  let current: Record<string, unknown> = {}
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    /* first write, or the manifest is rewriting it */
  }
  const next = {
    ...current,
    status: state.serverError || state.typeErrors.length ? 'error' : 'ok',
    server: {
      port: state.port,
      pid: state.pid,
      startedAt: state.startedAt,
      restarts: state.restarts,
    },
    serverError: state.serverError,
    typeErrors: state.typeErrors,
    updatedAt: new Date().toISOString(),
  }
  try {
    fs.mkdirSync(exisDir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
    fs.renameSync(tmp, file)
  } catch {
    /* status is a convenience; never stop the dev server over it */
  }
}

/** True when something accepts connections on the port. */
function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    socket.setTimeout(500)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(false))
  })
}

/**
 * Another `exisjs dev` holds this lock when its PID is alive AND it still
 * serves the port it recorded. A PID alone is not enough: after a crash the
 * OS may hand the same number to an unrelated process.
 */
export async function isDevLockHeld(lockFile: string): Promise<boolean> {
  let lock: { pid?: number; port?: number }
  try {
    lock = JSON.parse(fs.readFileSync(lockFile, 'utf-8'))
  } catch {
    return false
  }
  if (!lock.pid || lock.pid === process.pid || !lock.port) return false
  try {
    process.kill(lock.pid, 0)
  } catch {
    return false
  }
  return isPortInUse(lock.port)
}

export async function devCommand(options: DevOptions = {}): Promise<void> {
  const cwd = process.cwd()
  const startServerPath = START_SERVER_PATH

  // Detect entry file
  const entryFile = resolveEntry(cwd, options.entry)
  if (!entryFile) {
    error(
      'Could not find entry file. Expected src/http/server.ts or http/server.ts'
    )
    error('Run this command from your Exis JS project root.')
    process.exit(1)
  }

  const exisDir = path.join(cwd, '.exis')

  // 2. Load .env files early so process.env.PORT is available
  loadEnv(cwd)

  // 3. Read exis.config.ts to pick up user-defined port
  const userConfig = await loadConfig(cwd)

  // 4. Automatic Port Finding — priority: CLI flag > env > config > default(4000)
  const startPort = parseInt(
    options.port || process.env.PORT || String(userConfig.port) || '4000',
    10
  )

  // The address the app itself binds (ExisJS's default is 0.0.0.0). A probe
  // without a host binds IPv6 `::`, which Windows allows even while another
  // program holds 0.0.0.0 on the same port, so it found taken ports free
  const bindHost =
    options.host || process.env.HOST || userConfig.host || '0.0.0.0'
  async function findAvailablePort(port: number): Promise<number> {
    for (let p = port; p < port + 50; p++) {
      if ((await canListen(p, bindHost)) && findPortOwner(p) === null) return p
    }
    return port
  }

  // 1. One dev server per port: a second instance on another port (for
  // example pointed at a test database) is allowed
  const pidFile = path.join(exisDir, `dev-${startPort}.pid`)
  if (!options.force && (await isDevLockHeld(pidFile))) {
    console.error(
      `\n\x1b[31m[ExisJS] A development server for port ${startPort} is already running in another terminal.\x1b[0m\n` +
        'Stop it, start this one on another port (--port), or pass --force.'
    )
    process.exit(1)
  }

  // Chosen once for the session: the app process uses PORT as given, so a
  // reload never moves it to another port
  const actualPort = await findAvailablePort(startPort)
  if (actualPort !== startPort) {
    const owner = describePortOwner(startPort, null)
    if (options.strictPort || userConfig.dev?.strictPort) {
      error(
        `Port ${startPort} is already in use (${owner}). Stop that program, or start on another port with --port.`
      )
      process.exit(1)
    }
    warn(
      `Port ${startPort} is in use (${owner}), so this session uses port ${actualPort}. ` +
        'Anything pointed at the old port reaches that program instead. ' +
        'To stop instead, pass --strict-port or set dev.strictPort: true.'
    )
  }
  if (!fs.existsSync(exisDir)) fs.mkdirSync(exisDir, { recursive: true })
  fs.writeFileSync(
    pidFile,
    JSON.stringify({ pid: process.pid, port: actualPort })
  )

  // Check for tsconfig (only warn for TypeScript projects)
  const tsconfigPath = path.join(cwd, 'tsconfig.json')
  if (!fs.existsSync(tsconfigPath) && entryFile.endsWith('.ts')) {
    warn('No tsconfig.json found — using default TypeScript settings.')
  }

  process.env.PORT = String(actualPort)
  if (options.host) {
    process.env.HOST = options.host
  }

  // Built for every start of the app process, so edits to .env files apply
  // on the next reload instead of only after restarting `exisjs dev`
  const buildChildEnv = (): Record<string, string> => {
    loadEnv(cwd, undefined, true)
    process.env.PORT = String(actualPort)
    if (options.host) process.env.HOST = options.host
    return {
      ...(process.env as Record<string, string>),
      NODE_ENV: 'development',
      FORCE_COLOR: '1',
    }
  }

  let version = '0.0.0'
  try {
    const pkgPath = path.join(__dirname, '..', '..', 'package.json')
    version = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version
  } catch {
    /* ignore */
  }

  const primary = '\x1b[38;2;160;70;255m'
  const time = getFormattedTime()
  console.log(
    `\n${c.dim}${time}${c.reset} ${primary}[exis]${c.reset} ${c.dim}starting development server (v${version})...${c.reset}`
  )

  // Hardcode Esbuild (tsx) as the Native HMR runner
  let tsxArgs = [require.resolve('tsx/cli')]
  try {
    const resolved = require.resolve('tsx', { paths: [cwd, __dirname] })
    tsxArgs = ['--import', pathToFileURL(resolved).href]
  } catch {
    /* fallback to tsx/cli if resolve fails */
  }

  const runner = {
    name: 'tsx',
    bin: process.execPath,
    args: tsxArgs,
    needsManualWatch: true,
  }

  let child: ChildProcess | null = null
  let isShuttingDown = false
  let watcher: any = null

  function cleanupPid() {
    try {
      if (fs.existsSync(pidFile)) {
        fs.unlinkSync(pidFile)
      }
    } catch {
      /* ignore */
    }
  }

  let forceExitTriggered = false

  async function handleSessionStop(_signal: string) {
    if (isShuttingDown) {
      if (!forceExitTriggered) {
        forceExitTriggered = true
        cleanupPid()
        if (child && child.pid) {
          try {
            if (process.platform === 'win32') {
              spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], {
                stdio: 'ignore',
              })
            } else {
              child.kill('SIGKILL')
            }
          } catch {
            /* ignore */
          }
        }
        process.exit(0)
      }
      return
    }

    isShuttingDown = true
    cleanupPid()

    const time = getFormattedTime()
    const primary = '\x1b[38;2;160;70;255m'
    console.log(
      `\n${c.dim}${time}${c.reset} ${primary}[exis]${c.reset} ${c.dim}gracefully shutting down server...${c.reset}`
    )

    if (watcher) {
      try {
        watcher.close()
      } catch {
        /* ignore */
      }
      watcher = null
    }

    if ((global as any)._tscProcess) {
      try {
        ;(global as any)._tscProcess.kill()
      } catch {
        /* ignore */
      }
    }

    if (
      child &&
      child.pid &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      try {
        if (child.connected) {
          // The callback receives the error if the child already closed its end
          child.send({ type: 'exis:shutdown' }, ignoreClosedChannel)
          child.disconnect()
        }
      } catch {
        /* ignore */
      }

      try {
        if (process.platform !== 'win32') {
          child.kill('SIGTERM')
        }
      } catch {
        /* ignore */
      }

      const exitTimeout = setTimeout(() => {
        try {
          if (child && !child.killed) {
            if (process.platform === 'win32') {
              spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], {
                stdio: 'ignore',
              })
            } else {
              child.kill('SIGKILL')
            }
          }
        } catch {
          /* ignore */
        }
        process.exit(0)
      }, 2000)

      const onChildDone = () => {
        clearTimeout(exitTimeout)
        process.exit(0)
      }

      child.once('close', onChildDone)
      child.once('exit', onChildDone)
    } else {
      process.exit(0)
    }
  }

  process.on('SIGINT', () => handleSessionStop('SIGINT'))
  process.on('SIGTERM', () => handleSessionStop('SIGTERM'))

  let fallbackServer: http.Server | null = null

  /** Resolves once the fallback has released the port. */
  function closeFallbackServer(): Promise<void> {
    const server = fallbackServer
    fallbackServer = null
    if (!server) return Promise.resolve()
    return new Promise((resolve) => {
      try {
        server.close(() => resolve())
        server.closeAllConnections?.()
      } catch {
        resolve()
      }
    })
  }

  let configuredPort: number | null = null
  try {
    const configTs = path.join(cwd, 'exis.config.ts')
    const configJs = path.join(cwd, 'exis.config.js')
    const configFile = fs.existsSync(configTs)
      ? configTs
      : fs.existsSync(configJs)
        ? configJs
        : null
    if (configFile) {
      const content = fs.readFileSync(configFile, 'utf8')
      const match = content.match(/\bport\s*:\s*(\d+)/)
      if (match) {
        configuredPort = parseInt(match[1], 10)
      }
    }
  } catch {
    /* ignore */
  }

  let fallbackMessage = ''
  /** What the error page shows: the app crashed, or the code doesn't compile */
  let fallbackKind: 'crash' | 'build' = 'build'

  function startFallbackServer(
    errorMessage: string,
    kind: 'crash' | 'build' = 'build',
    customPort?: number
  ) {
    // While the app runs it owns the port: a fallback started now would take
    // the port the moment the app restarts, and the new app process then
    // fails with "port already in use" (B54)
    if (isChildAlive()) return
    // ANSI colour codes belong to the terminal, not to a response
    fallbackMessage = errorMessage.replace(
      new RegExp(String.fromCharCode(27) + '\\[[0-9;]*[A-Za-z]', 'g'),
      ''
    )
    fallbackKind = kind
    // Already serving: it shows the new message from the next request
    if (fallbackServer) return
    const port =
      customPort ??
      (process.env.PORT ? parseInt(process.env.PORT, 10) : configuredPort) ??
      4000
    fallbackServer = http.createServer((req, res) => {
      const plainMessage = fallbackMessage
      // API clients, curl and health checks get the standard JSON error;
      // only browsers asking for HTML get the page
      if (!String(req.headers.accept || '').includes('text/html')) {
        res.writeHead(503, {
          'Content-Type': 'application/json; charset=utf-8',
          'Retry-After': '1',
        })
        res.end(
          JSON.stringify({
            success: false,
            statusCode: 503,
            error: {
              code: 'BUILD_ERROR',
              message:
                'The app failed to start. Fix the error and save to reload.',
              details: plainMessage.trim().split('\n').slice(-40),
            },
          })
        )
        return
      }
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${fallbackKind === 'crash' ? 'App crashed' : 'Build Error'} | Exis</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #fcebeb; color: #333; margin: 0; padding: 40px; }
    .container { max-width: 900px; margin: 0 auto; background: #fff; padding: 30px; border-radius: 8px; box-shadow: 0 10px 25px rgba(200, 0, 0, 0.1); border-left: 6px solid #e53e3e; }
    h1 { color: #e53e3e; margin-top: 0; font-size: 24px; }
    .code-block { background: #1e1e1e; color: #fc8181; padding: 20px; border-radius: 6px; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace; font-size: 14px; line-height: 1.5; white-space: pre-wrap; }
  </style>
</head>
<body>
  <div class="container">
    <h1>${fallbackKind === 'crash' ? 'The app crashed' : 'Build/Syntax Error'}</h1>
    <div class="code-block">${plainMessage.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>
  </div>
</body>
</html>
      `)
    })
    // Same interface as the app itself, never wider
    const host =
      options.host || process.env.HOST || userConfig.host || 'localhost'
    const server = fallbackServer
    server
      .listen(port, host, () => {
        console.log(
          `\n${c.red}[exis] Serving the ${fallbackKind === 'crash' ? 'crash' : 'build error'} page on port ${port} until the next change${c.reset}`
        )
      })
      .on('error', () => {
        // The port is still taken (an app process that hasn't exited yet):
        // no page this time, and the next error tries again
        if (fallbackServer === server) fallbackServer = null
      })
  }

  /** The app process has been spawned and hasn't exited. */
  function isChildAlive(): boolean {
    return !!child && child.exitCode === null && child.signalCode === null
  }

  // What other tools (editors, AI agents, scripts) read to see whether the
  // server is up to date, without access to this terminal
  const devState: {
    port: number
    pid: number | null
    startedAt: string | null
    restarts: number
    serverError: string | null
    typeErrors: string[]
  } = {
    port: actualPort,
    pid: null,
    startedAt: null,
    restarts: 0,
    serverError: null,
    typeErrors: [],
  }

  function writeDevStatus(): void {
    writeDevStatusFile(exisDir, devState)
  }

  let isRestarting = false
  let pendingRestart = false
  let portRetries = 0
  let reloadDebounceTimer: NodeJS.Timeout | null = null
  const queuedChangedFiles = new Map<string, string>()
  const appHost =
    options.host || process.env.HOST || userConfig.host || 'localhost'
  const watchConfig = (userConfig as any).watch || {}
  const devConfig = userConfig.dev || {}
  const userIgnored = [
    ...(watchConfig.ignore || []),
    ...(devConfig.ignored || []),
  ]
  const customExtensions = watchConfig.extensions || devConfig.extensions
  const RELOAD_DEBOUNCE_MS =
    watchConfig.debounceMs ?? devConfig.debounceMs ?? 250
  const RELOAD_TIMEOUT_MS = 3000

  async function killChildGracefully(): Promise<void> {
    // Already exited (a crash): waiting for its exit would only time out
    if (!child || child.killed || !isChildAlive()) return

    // 1. Send IPC shutdown message so the child can run app.close() / onClose hooks
    try {
      if (child.connected) {
        // The callback receives the error if the child already closed its end
        child.send({ type: 'exis:shutdown' }, ignoreClosedChannel)
      }
    } catch {
      /* ignore — child may have already exited */
    }

    // 2. Disconnect the IPC channel IMMEDIATELY after sending the shutdown message.
    //    On Windows, this is CRITICAL: it closes the parent's end of the IPC pipe
    //    before the child starts tearing down its libuv handles, preventing the
    //    UV_HANDLE_CLOSING assertion crash in src\win\async.c.
    try {
      if (child.connected) {
        child.disconnect()
      }
    } catch {
      /* ignore — channel may already be closed */
    }

    // 3. On non-Windows, also send SIGTERM as a direct signal
    try {
      if (process.platform !== 'win32') {
        child.kill('SIGTERM')
      }
    } catch {
      /* ignore */
    }

    if (child) {
      ;(child as any)._isIntentionalKill = true
    }

    // 4. Wait for clean exit with a generous graceful timeout (3000ms).
    //    Child will usually exit in ~50-200ms once onClose finishes.
    await new Promise<void>((resolve) => {
      let resolved = false
      const onExitOrClose = () => {
        if (resolved) return
        resolved = true
        clearTimeout(timer)
        resolve()
      }

      const timer = setTimeout(() => {
        if (resolved) return
        resolved = true
        // Timeout expired — force kill the child process tree
        if (child && !child.killed) {
          try {
            if (process.platform === 'win32') {
              spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], {
                stdio: 'ignore',
              })
            } else {
              child.kill('SIGKILL')
            }
          } catch {
            /* ignore */
          }
        }
        resolve()
      }, RELOAD_TIMEOUT_MS)

      child!.once('close', onExitOrClose)
      child!.once('exit', onExitOrClose)
    })
  }

  async function startProcess(): Promise<void> {
    if (isRestarting) {
      pendingRestart = true
      return
    }
    isRestarting = true
    await closeFallbackServer()

    await killChildGracefully()

    // An old process can hold the port for a moment after it exits. If it is
    // still taken, the app's own start fails and is retried below, naming the
    // program that holds it; the port itself never changes
    await waitForPortFree(actualPort, appHost, RELOAD_TIMEOUT_MS)

    child = spawn(runner!.bin, [...runner!.args, startServerPath], {
      cwd,
      env: {
        ...buildChildEnv(),
        __EXIS_DEV_SERVER: '1',
        __EXIS_IS_RESTART: (global as any)._hasStartedBefore ? '1' : '',
        EXIS_ENTRY_FILE: entryFile!,
      },
      stdio: ['inherit', 'inherit', 'pipe', 'ipc'],
      shell: runner!.bin === process.execPath ? false : true,
    })

    if ((global as any)._hasStartedBefore) devState.restarts++
    ;(global as any)._hasStartedBefore = true
    devState.pid = child.pid ?? null
    devState.startedAt = new Date().toISOString()
    devState.serverError = null
    writeDevStatus()

    let stderrBuffer = ''
    const currentSpawnedChild = child

    child!.stderr?.on('data', (chunk) => {
      const str = chunk.toString()
      process.stderr.write(chunk)
      stderrBuffer += str
      // Keep only last 10000 chars to avoid memory leak
      if (stderrBuffer.length > 10000) {
        stderrBuffer = stderrBuffer.substring(stderrBuffer.length - 10000)
      }
    })

    child!.on('error', (err: NodeJS.ErrnoException) => {
      // Ctrl+C on Windows reaches the child too, so its IPC end can close
      // while the parent is still telling it to stop: not a failure
      if ((isShuttingDown || isRestarting) && isClosedChannelError(err)) return
      error(
        currentSpawnedChild?.pid
          ? `Server process error: ${err.message}`
          : `Failed to start process: ${err.message}`
      )
    })

    child!.on('exit', (code, signal) => {
      if ((currentSpawnedChild as any)._isIntentionalKill) {
        return
      }
      if (
        !isShuttingDown &&
        signal !== 'SIGTERM' &&
        code !== 0 &&
        code !== null
      ) {
        if (code === 128 + 15 || code === 143) {
          // Normal sigterm exits
          return
        }
        if (
          /already in use|EADDRINUSE/i.test(stderrBuffer) &&
          portRetries < 3
        ) {
          portRetries++
          warn(
            `Port ${actualPort} was taken (${describePortOwner(actualPort, currentSpawnedChild?.pid ?? null)}); trying again (${portRetries}/3).`
          )
          setTimeout(() => startProcess(), 500)
          return
        }
        error(`Process crashed with code ${code}`)
        devState.serverError =
          stderrBuffer.trim().split('\n').slice(-20).join('\n') ||
          `Process crashed with code ${code}`
        writeDevStatus()
        // Start the fallback server so the browser doesn't hang or get "Connection Refused"
        startFallbackServer(
          stderrBuffer || 'Process crashed with no error output.',
          'crash'
        )
      }
    })

    isRestarting = false

    // If more file changes arrived while we were restarting, trigger consolidated reload
    if (pendingRestart) {
      pendingRestart = false
      startProcess()
    }
  }

  function scheduleReload(file?: string, eventName = 'change') {
    if (file) {
      queuedChangedFiles.set(file, eventName)
    }

    if (reloadDebounceTimer) {
      clearTimeout(reloadDebounceTimer)
    }

    reloadDebounceTimer = setTimeout(async () => {
      reloadDebounceTimer = null
      const changes = Array.from(queuedChangedFiles)
      queuedChangedFiles.clear()
      portRetries = 0

      const time = getFormattedTime()
      const primary = '\x1b[38;2;160;70;255m'
      console.log(
        `${c.dim}${time}${c.reset} ${primary}[exis]${c.reset} ${c.dim}reloading: ${describeChanges(changes)}${c.reset}`
      )

      try {
        await generateManifest(cwd, '', true)
      } catch (err: any) {
        error(`Could not update .exis: ${err?.message ?? err}`)
      }
      startProcess()
    }, RELOAD_DEBOUNCE_MS)
  }

  // Handle restarts for runners that don't support watch natively
  if (runner.needsManualWatch && !options._disableWatch) {
    const chokidar = await importChokidar()
    if (chokidar) {
      const configuredWatchPaths = watchConfig.paths || devConfig.watch || []

      let watchPaths: string[]
      if (configuredWatchPaths.length > 0) {
        watchPaths = configuredWatchPaths
      } else {
        const srcExists = fs.existsSync(path.join(cwd, 'src'))
        const httpExists = fs.existsSync(path.join(cwd, 'http'))
        if (srcExists || httpExists) {
          const candidates = [
            srcExists ? 'src' : '',
            httpExists ? 'http' : '',
          ].filter(Boolean)
          watchPaths = [
            ...candidates.map((d) => path.join(cwd, d)),
            ...[
              'exis.config.ts',
              'exis.config.js',
              'exis.config.mjs',
              'exis.config.cjs',
              'tsconfig.json',
              'package.json',
            ]
              .map((f) => path.join(cwd, f))
              .filter((f) => fs.existsSync(f)),
          ]
        } else {
          watchPaths = [cwd]
        }
      }
      // .env files are read when the app process starts, so a change needs
      // a restart; watched even when `watch.paths` is set, and before they
      // exist, so creating one reloads too
      watchPaths.push(
        ...ENV_FILES.map((f) => path.join(cwd, f)).filter(
          (f) => !watchPaths.includes(f)
        )
      )

      const watchStartedAt = Date.now()
      watcher = chokidar.watch(watchPaths, {
        cwd,
        ignoreInitial: true,
        // Native events work on local disks, Windows included. Polling is
        // for network drives, WSL mounts and Docker volumes: `dev.usePolling`
        usePolling: devConfig.usePolling ?? false,
        interval: devConfig.interval ?? 100,
        binaryInterval: devConfig.binaryInterval ?? 300,
        ignored: watchIgnore(cwd, userIgnored),
        awaitWriteFinish: {
          stabilityThreshold: 200,
          pollInterval: 100,
        },
      })

      watcher.on('error', (err: any) => {
        // Suppress non-fatal Windows file lock / permission errors (EBUSY / EPERM)
        if (
          err?.code === 'EBUSY' ||
          err?.code === 'EPERM' ||
          err?.code === 'UNKNOWN'
        ) {
          return
        }
        console.warn(
          `\x1b[33m[exis watcher notice]\x1b[0m ${err?.message || err}`
        )
      })

      watcher.on('all', async (eventName: string, file: string) => {
        if (!shouldReloadOnFile(file, userIgnored, customExtensions)) {
          return
        }
        // Polling reports every file as changed on its first pass (B52):
        // a file not written since the watcher started hasn't changed
        if (
          eventName === 'change' &&
          !(await modifiedSince(path.resolve(cwd, file), watchStartedAt))
        ) {
          return
        }
        scheduleReload(file, eventName)
      })
    }
  }

  // Generate dev manifest for O(1) booting
  const { generateManifest } = await import('../manifest')
  await generateManifest(cwd, '', true)

  if (fs.existsSync(tsconfigPath)) {
    let tscPath: string
    try {
      const req = typeof require !== 'undefined' ? require : eval('require')
      tscPath = req.resolve('typescript/bin/tsc', { paths: [cwd] })
    } catch {
      error('TypeScript compiler not found in project.')
      error('Install it: npm install -D typescript')
      process.exit(1)
    }
    const tscProcess = spawn(
      process.execPath,
      [tscPath, '--noEmit', '--watch', '--preserveWatchOutput'],
      { cwd, env: process.env }
    )
    ;(global as any)._tscProcess = tscProcess

    let tscErrors: string[] = []

    tscProcess.stdout?.on('data', (data) => {
      const lines = data.toString().trim().split('\n')

      const getTime = () => {
        return getFormattedTime()
      }

      for (const line of lines) {
        if (!line) continue
        if (line.includes('Found 0 errors')) {
          tscErrors = []
          devState.typeErrors = []
          writeDevStatus()
          // Type errors are cleared — close the fallback so the real server can serve
          closeFallbackServer()
        } else if (line.includes('File change detected')) {
          // A new check: its errors replace the previous ones
          tscErrors = []
        } else if (line.includes('error TS')) {
          const time = getTime()
          console.error(`\n${c.red}${time} ERROR:${c.reset} ${line}`)
          tscErrors.push(line)
        } else if (line.includes('Found') && line.includes('error')) {
          // "Found X errors." summary line
          const time = getTime()
          console.error(`\n${c.yellow}${time} INFO:${c.reset} ${line}`)
          devState.typeErrors = tscErrors.slice(0, 50)
          writeDevStatus()
          if (tscErrors.length > 0) {
            startFallbackServer(
              `TypeScript Compilation Errors\n${'─'.repeat(50)}\n\n` +
                tscErrors.join('\n')
            )
          }
        } else if (
          !line.includes('Starting compilation in watch mode') &&
          !line.includes('File change detected')
        ) {
          const time = getTime()
          console.error(`${c.yellow}${time} INFO:${c.reset} ${line}`)
        }
      }
    })
  }

  startProcess()

  // CLI Shortcuts
  if (process.stdin.isTTY) {
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (data) => {
      const key = data.toString().trim().toLowerCase()

      if (key === 'h') {
        console.log(`
  ${c.bold}Shortcuts${c.reset}
  ${c.dim}press${c.reset} ${c.bold}r + enter${c.reset} ${c.dim}to restart the server${c.reset}
  ${c.dim}press${c.reset} ${c.bold}u + enter${c.reset} ${c.dim}to show server url${c.reset}
  ${c.dim}press${c.reset} ${c.bold}c + enter${c.reset} ${c.dim}to clear console${c.reset}
  ${c.dim}press${c.reset} ${c.bold}q + enter${c.reset} ${c.dim}to quit${c.reset}
`)
      } else if (key === 'r') {
        const time = getFormattedTime()
        console.log(
          `\n${c.dim}${time}${c.reset} ${primary}[exis]${c.reset} ${c.dim}restarting server...${c.reset}`
        )
        startProcess()
      } else if (key === 'c') {
        console.clear()
      } else if (key === 'q') {
        handleSessionStop('SIGINT')
      } else if (key === 'u') {
        // Just trigger a dummy reload so app.ts prints the URL again
        // Or send an IPC message, but since child.kill('SIGUSR2') isn't set up, we can just restart it
        startProcess()
      }
    })
    process.stdin.unref()
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function resolveEntry(cwd: string, custom?: string): string | null {
  if (custom) {
    const abs = path.resolve(cwd, custom)
    return fs.existsSync(abs) ? abs : null
  }

  const srcTs = path.join(cwd, 'src/http/server.ts')
  const srcJs = path.join(cwd, 'src/http/server.js')
  const rootTs = path.join(cwd, 'http/server.ts')
  const rootJs = path.join(cwd, 'http/server.js')

  const hasSrc = fs.existsSync(srcTs) || fs.existsSync(srcJs)
  const hasRoot = fs.existsSync(rootTs) || fs.existsSync(rootJs)

  if (hasSrc && hasRoot) {
    console.error(
      '\n\x1b[31m Ambiguous Entry Point Error\x1b[0m\n' +
        'You have server entry files in both "src/http" and "http" directories.\n' +
        'Please keep only one of them to prevent unexpected behavior.\n'
    )
    process.exit(1)
  }

  if (fs.existsSync(srcTs)) return srcTs
  if (fs.existsSync(srcJs)) return srcJs
  if (fs.existsSync(rootTs)) return rootTs
  if (fs.existsSync(rootJs)) return rootJs

  return null
}

async function importChokidar(): Promise<typeof import('chokidar') | null> {
  try {
    return await import('chokidar')
  } catch {
    return null
  }
}
