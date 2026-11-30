// Release rehearsal: runs the example apps and a fresh project the way real
// users run them, from the exact tarballs that would be published, so a bug
// that only shows after `npm install exisjs` is caught before the tag.
//
//   npm run rehearse
//
// What it does (every check has a timeout, every child process is killed,
// every temp folder is removed):
//   1. builds the workspace and `npm pack`s the six packages
//   2. installs the tarballs into copies of examples/01-my-app (functional)
//      and examples/05-tasks-api (OOP), and into projects made by the packed
//      create-exisjs (functional and --oop); type-checks, tests and builds
//   3. upgrade: installs the previous npm version, then runs the documented
//      single command (`npm install exisjs@<new> @exisjs/cli@<new>
//      --save-exact`, pointed at the tarballs); records the two-command form
//   4. built-server scenarios (`node .exis/server/main.js`): an empty env var
//      beats `.env` (B68), production ignores `.env.development` (B69), a
//      start from another cwd, /_health and /_ready, a few routes
//   5. dev-server scenario (`exisjs dev`): startup lines and banner, a route
//      edit reloads with only `reloading:` / `restarted in`, no drain output
//      (B71), the port stays the same
//
// Installs that npm refuses with EALLOWREMOTE (the uWebSockets.js GitHub
// tarball, on a machine with allow-remote=none) are reported as SKIPPED-LOCAL
// and the scenarios run on a copy of the example inside the workspace
// instead. CI has default npm settings and treats a skip as a failure.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IS_WIN = process.platform === 'win32'
const IN_CI = Boolean(process.env.CI)
const NODE = process.execPath
const PACKAGES = ['exisjs', 'cli', 'create', 'fetch', 'mongo', 'redis']
const JWT_SECRET = 'rehearsal-secret-0123456789abcdef'
const MINUTE = 60_000

const rootPkg = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')
)
const VERSION = rootPkg.version

// ─── results ────────────────────────────────────────────────────────────────

class Skip extends Error {}
const results = []

function record(group, name, status, detail = '') {
  results.push({ group, name, status, detail })
  const tag = status.padEnd(13)
  console.log(
    `  [${tag}] ${group} / ${name}${detail ? ` - ${firstLine(detail)}` : ''}`
  )
  if (status === 'FAIL' && detail.includes('\n')) {
    console.log(
      detail
        .split('\n')
        .slice(0, 30)
        .map((l) => `        ${l}`)
        .join('\n')
    )
  }
}

function firstLine(s) {
  return String(s).split('\n')[0].slice(0, 200)
}

/** Runs one check: a throw is FAIL, a Skip is SKIPPED-LOCAL, a hang is FAIL */
async function check(group, name, fn, timeoutMs = 10 * MINUTE) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out after ${timeoutMs / 1000}s`)),
      timeoutMs
    )
  })
  try {
    const detail = await Promise.race([fn(), timeout])
    record(group, name, 'PASS', detail ? String(detail) : '')
    return true
  } catch (err) {
    if (err instanceof Skip) record(group, name, 'SKIPPED-LOCAL', err.message)
    else record(group, name, 'FAIL', err?.message ?? String(err))
    return false
  } finally {
    clearTimeout(timer)
  }
}

function info(group, name, detail) {
  record(group, name, 'INFO', detail)
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

// ─── processes ──────────────────────────────────────────────────────────────

const children = new Set()
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g
const strip = (s) => s.replace(ANSI, '')
const tail = (s, n = 30) => strip(s).split('\n').slice(-n).join('\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
      })
    } else {
      process.kill(-child.pid, 'SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
}

// Variables of the surrounding `npm run` would leak into the npm and exisjs
// processes below; a user's shell does not have them
function cleanEnv(extra = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    const lower = k.toLowerCase()
    if (lower.startsWith('npm_') || lower.startsWith('pnpm_')) continue
    if (k === 'NODE_ENV') continue
    env[k] = v
  }
  return { ...env, ...extra }
}

function spawnTracked(cmd, args, { cwd, env }) {
  const child = spawn(cmd, args, {
    cwd,
    env,
    detached: !IS_WIN,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.add(child)
  child.once('close', () => children.delete(child))
  return child
}

/** Runs a command to completion; kills it when it outlives `timeout` */
function run(cmd, args, { cwd, env = cleanEnv(), timeout = 5 * MINUTE } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let timedOut = false
    const child = spawnTracked(cmd, args, { cwd, env })
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeout)
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: -1, out: String(err), timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out, timedOut })
    })
  })
}

function findNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(NODE), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(
      path.dirname(NODE),
      '..',
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js'
    ),
  ]
  return candidates.find((c) => c && /npm-cli\.js$/.test(c) && fs.existsSync(c))
}
const NPM_CLI = findNpmCli()

function npm(args, opts = {}) {
  if (NPM_CLI) return run(NODE, [NPM_CLI, ...args], opts)
  // Last resort: whatever `npm` the shell finds
  return run(IS_WIN ? 'npm.cmd' : 'npm', args, opts)
}

async function mustRun(label, promise) {
  const res = await promise
  if (res.timedOut) throw new Error(`${label} timed out\n${tail(res.out)}`)
  if (res.code !== 0) {
    throw new Error(`${label} exited ${res.code}\n${tail(res.out)}`)
  }
  return res
}

// REHEARSE_ASSUME_BLOCKED=1 exercises the EALLOWREMOTE fallback path
let installBlocked = Boolean(process.env.REHEARSE_ASSUME_BLOCKED)

/** npm install that reports EALLOWREMOTE as a local skip */
async function install(dir, args = []) {
  if (installBlocked) {
    throw new Skip('npm refuses remote tarballs here (EALLOWREMOTE)')
  }
  const res = await npm(
    ['install', '--no-audit', '--no-fund', '--no-workspaces', ...args],
    { cwd: dir, timeout: 8 * MINUTE }
  )
  if (res.code !== 0 && /EALLOWREMOTE/.test(res.out)) {
    installBlocked = true
    throw new Skip(
      'npm refuses remote tarballs here (EALLOWREMOTE, allow-remote=none)'
    )
  }
  if (res.timedOut) throw new Error(`npm install timed out\n${tail(res.out)}`)
  if (res.code !== 0) {
    throw new Error(`npm install exited ${res.code}\n${tail(res.out)}`)
  }
  return res
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** A long-running child (built server, dev server) with captured output */
function startServer(cmd, args, { cwd, env }) {
  const child = spawnTracked(cmd, args, { cwd, env })
  const server = {
    child,
    output: '',
    exited: false,
    stop: async () => {
      killTree(child)
      if (!server.exited) {
        await Promise.race([
          new Promise((r) => child.once('close', r)),
          sleep(10_000),
        ])
      }
    },
  }
  child.stdout.on('data', (d) => (server.output += d))
  child.stderr.on('data', (d) => (server.output += d))
  child.once('close', () => (server.exited = true))
  return server
}

async function waitUntil(cond, timeoutMs, what, server) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    if (server?.exited) {
      throw new Error(
        `process exited while waiting for ${what}\n${tail(server.output)}`
      )
    }
    await sleep(200)
  }
  throw new Error(
    `timed out waiting for ${what}${server ? `\n${tail(server.output)}` : ''}`
  )
}

async function get(base, route, init) {
  const res = await fetch(base + route, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  })
  const text = await res.text()
  let body
  try {
    const parsed = JSON.parse(text)
    // transformResponse wraps successful bodies as { success, data }
    body =
      parsed && typeof parsed === 'object' && 'data' in parsed
        ? parsed.data
        : parsed
  } catch {
    body = text
  }
  return { status: res.status, body, text }
}

async function waitHealthy(base, server) {
  await waitUntil(
    async () => {
      try {
        return (await get(base, '/_health')).status === 200
      } catch {
        return false
      }
    },
    45_000,
    '/_health to answer 200',
    server
  )
}

// ─── project helpers ────────────────────────────────────────────────────────

const fileSpec = (p) => `file:${p.split(path.sep).join('/')}`

function copyExample(name, dest) {
  fs.cpSync(path.join(ROOT, 'examples', name), dest, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src)
      return !(
        base === 'node_modules' ||
        base === '.exis' ||
        base === 'uploads' ||
        base.startsWith('.env')
      )
    },
  })
}

/** Points the packages of this repo at their tarballs; drops lint tooling */
function rewritePackageJson(dir, tarballs, { dropLint = true } = {}) {
  const file = path.join(dir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
  const byName = {
    exisjs: tarballs.exisjs,
    '@exisjs/cli': tarballs.cli,
    '@exisjs/fetch': tarballs.fetch,
    '@exisjs/mongo': tarballs.mongo,
    '@exisjs/redis': tarballs.redis,
  }
  for (const section of ['dependencies', 'devDependencies']) {
    for (const key of Object.keys(pkg[section] ?? {})) {
      if (byName[key]) pkg[section][key] = fileSpec(byName[key])
      else if (dropLint && /eslint/.test(key)) delete pkg[section][key]
    }
  }
  pkg.devDependencies ??= {}
  pkg.devDependencies['@exisjs/cli'] = fileSpec(byName['@exisjs/cli'])
  pkg.dependencies ??= {}
  pkg.dependencies.exisjs = fileSpec(byName.exisjs)
  if (dropLint && pkg.scripts) {
    for (const key of Object.keys(pkg.scripts)) {
      if (/^lint/.test(key)) delete pkg.scripts[key]
    }
  }
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2))
}

// A workspace copy has no node_modules of its own: use the workspace CLI
const exisBin = (dir) => {
  const own = path.join(
    dir,
    'node_modules',
    '@exisjs',
    'cli',
    'bin',
    'exisjs.js'
  )
  return fs.existsSync(own)
    ? own
    : path.join(ROOT, 'packages', 'cli', 'bin', 'exisjs.js')
}
const tscBin = (dir) =>
  path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc')

/** Type-check, test and build an installed project */
async function verifyProject(dir, env = {}) {
  const e = cleanEnv(env)
  if (fs.existsSync(tscBin(dir))) {
    await mustRun(
      'type-check',
      run(NODE, [tscBin(dir), '--noEmit', '-p', '.'], { cwd: dir, env: e })
    )
  }
  await mustRun(
    'tests',
    run(NODE, [exisBin(dir), 'test'], { cwd: dir, env: e })
  )
  await mustRun(
    'build',
    run(NODE, [exisBin(dir), 'build'], { cwd: dir, env: e })
  )
  assert(
    fs.existsSync(path.join(dir, '.exis', 'server', 'main.js')),
    'build did not write .exis/server/main.js'
  )
}

function installedVersion(dir, name) {
  const file = path.join(
    dir,
    'node_modules',
    ...name.split('/'),
    'package.json'
  )
  return JSON.parse(fs.readFileSync(file, 'utf8')).version
}

// ─── the rehearsal ──────────────────────────────────────────────────────────

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'exis-rehearsal-'))
const workspaceCopies = []

function cleanup() {
  for (const child of children) killTree(child)
  for (const dir of [...workspaceCopies, tmpRoot]) {
    try {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 300,
      })
    } catch {
      // a locked folder in the temp dir is harmless
    }
  }
}
process.on('SIGINT', () => {
  cleanup()
  process.exit(130)
})
process.on('SIGTERM', () => {
  cleanup()
  process.exit(143)
})

const tarballs = {}

async function buildAndPack() {
  const G = 'pack'
  const built = await check(G, 'npm run build', async () => {
    await mustRun('npm run build', npm(['run', 'build'], { cwd: ROOT }))
  })
  if (!built) return false
  const dest = path.join(tmpRoot, 'tarballs')
  fs.mkdirSync(dest)
  let ok = true
  for (const name of PACKAGES) {
    ok &&= await check(G, `npm pack packages/${name}`, async () => {
      const dir = path.join(ROOT, 'packages', name)
      const res = await mustRun(
        'npm pack',
        npm(['pack', '--json', '--pack-destination', dest], { cwd: dir })
      )
      // npm prints a list (`[{...}]`) or, in newer versions and in some
      // folders, an object keyed by package name (`{"exisjs": {...}}`)
      const parsed = JSON.parse(res.out.slice(res.out.search(/^[[{]/m)))
      const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
      const file = path.join(
        dest,
        entry.filename.replace(/^@/, '').replace('/', '-')
      )
      assert(
        fs.existsSync(file),
        `tarball ${entry.filename} not found in ${dest}`
      )
      const pkg = JSON.parse(
        fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
      )
      assert(
        pkg.version === VERSION,
        `${pkg.name} is ${pkg.version}, root is ${VERSION}`
      )
      assert(
        entry.files.some(
          (f) => f.path.startsWith('dist/') || f.path.startsWith('bin/')
        ),
        `${entry.filename} has no dist/ or bin/ files`
      )
      tarballs[name] = file
      return `${entry.filename} (${entry.files.length} files)`
    })
  }
  return ok
}

/** Installs the tarballs into a copy of an example; returns the dir or null */
async function exampleFromTarballs(name, env) {
  const G = `example ${name}`
  const dir = path.join(tmpRoot, 'examples', name)
  let installed = false
  await check(G, 'install packed tarballs', async () => {
    copyExample(name, dir)
    rewritePackageJson(dir, tarballs)
    await install(dir)
    assert(
      installedVersion(dir, 'exisjs') === VERSION,
      `installed exisjs ${installedVersion(dir, 'exisjs')}, expected ${VERSION}`
    )
    installed = true
    return `exisjs ${VERSION}`
  })
  if (!installed) return null
  const ok = await check(G, 'type-check, test, build', () =>
    verifyProject(dir, env)
  )
  return ok ? dir : null
}

async function scaffoldProject(paradigm) {
  const G = `create-exisjs --${paradigm}`
  const parent = path.join(tmpRoot, 'scaffold')
  fs.mkdirSync(parent, { recursive: true })
  const name = `app-${paradigm}`
  const dir = path.join(parent, name)
  let scaffolded = false
  await check(G, 'scaffold with the packed create-exisjs', async () => {
    await mustRun(
      'create-exisjs',
      npm(
        [
          'exec',
          '--yes',
          `--package=${fileSpec(tarballs.create)}`,
          '--',
          'create-exisjs',
          name,
          '-y',
          '--ts',
          `--${paradigm}`,
          '--skip-install',
          '--skip-git',
        ],
        { cwd: parent, timeout: 5 * MINUTE }
      )
    )
    assert(
      fs.existsSync(path.join(dir, 'package.json')),
      'no package.json generated'
    )
    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
    )
    const want = `^${VERSION}`
    assert(
      pkg.dependencies.exisjs === want,
      `scaffold depends on exisjs ${pkg.dependencies.exisjs}, expected ${want} (templates.ts not updated?)`
    )
    assert(
      pkg.devDependencies['@exisjs/cli'] === want,
      `scaffold depends on @exisjs/cli ${pkg.devDependencies['@exisjs/cli']}, expected ${want}`
    )
    scaffolded = true
    return `exisjs ${want}`
  })
  if (!scaffolded) return
  await check(
    G,
    'install packed tarballs, type-check, test, build',
    async () => {
      rewritePackageJson(dir, tarballs, { dropLint: false })
      await install(dir)
      await verifyProject(dir)
      const eslint = path.join(
        dir,
        'node_modules',
        'eslint',
        'bin',
        'eslint.js'
      )
      if (fs.existsSync(eslint)) {
        await mustRun(
          'lint',
          run(NODE, [eslint, '.'], { cwd: dir, env: cleanEnv() })
        )
      }
    }
  )
}

// ─── upgrade from the previous published version ────────────────────────────

const semverKey = (v) => v.split('-')[0].split('.').map(Number)
function compare(a, b) {
  const [x, y] = [semverKey(a), semverKey(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

async function previousVersion() {
  const res = await npm(['view', 'exisjs', 'versions', '--json'], {
    timeout: 2 * MINUTE,
  })
  assert(res.code === 0, `npm view exisjs failed\n${tail(res.out)}`)
  const versions = JSON.parse(res.out.slice(res.out.search(/[[]/)))
  const stable = versions.filter(
    (v) => !v.includes('-') && compare(v, VERSION) < 0
  )
  assert(stable.length > 0, 'no published version below ' + VERSION)
  return stable.sort(compare).at(-1)
}

async function upgradeTests() {
  const G = 'upgrade'
  let prev
  const found = await check(
    G,
    'find the previous published version',
    async () => {
      prev = await previousVersion()
      return `${prev} -> ${VERSION}`
    },
    3 * MINUTE
  )
  if (!found) return

  async function oldProject(label) {
    const dir = path.join(tmpRoot, 'upgrade', label)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: `upgrade-${label}`,
        private: true,
        type: 'module',
      })
    )
    await install(dir, [
      `exisjs@${prev}`,
      `@exisjs/cli@${prev}`,
      '--save-exact',
    ])
    assert(
      installedVersion(dir, 'exisjs') === prev,
      'previous exisjs not installed'
    )
    return dir
  }

  const single = path.join(tmpRoot, 'upgrade', 'single')
  await check(
    G,
    `single command: install exisjs + @exisjs/cli (B70)`,
    async () => {
      const dir = await oldProject('single')
      // The documented `npm install exisjs@<new> @exisjs/cli@<new> --save-exact`,
      // with the registry versions replaced by the packed tarballs
      await install(dir, [
        fileSpec(tarballs.exisjs),
        fileSpec(tarballs.cli),
        '--save-exact',
      ])
      for (const name of ['exisjs', '@exisjs/cli']) {
        assert(
          installedVersion(dir, name) === VERSION,
          `${name} is ${installedVersion(dir, name)}, expected ${VERSION}`
        )
      }
      return `${prev} -> ${VERSION} in one command`
    }
  )
  void single

  // Recorded for the release notes, never a failure
  try {
    const dir = await oldProject('two-commands')
    await install(dir, [fileSpec(tarballs.exisjs), '--save-exact'])
    await install(dir, [fileSpec(tarballs.cli), '--save-exact'])
    info(G, 'two separate commands', 'succeeded')
  } catch (err) {
    if (err instanceof Skip) {
      record(G, 'two separate commands', 'SKIPPED-LOCAL', err.message)
    } else {
      const lines = String(err.message).split('\n')
      const code = lines.find((l) => /ERESOLVE|E[A-Z]{4,}/.test(l)) ?? lines[0]
      info(G, 'two separate commands', `failed (recorded only): ${code.trim()}`)
    }
  }
}

// ─── scenarios on a built app ───────────────────────────────────────────────

const CONFIG_HEALTH = 'healthcheck: { enabled: true }'

function patchApp(dir) {
  const config = path.join(dir, 'exis.config.ts')
  const text = fs.readFileSync(config, 'utf8')
  assert(
    text.includes(CONFIG_HEALTH),
    `exis.config.ts has no "${CONFIG_HEALTH}" to patch`
  )
  fs.writeFileSync(
    config,
    text.replace(CONFIG_HEALTH, 'healthcheck: { enabled: true, drainMs: 2000 }')
  )
  const routeDir = path.join(dir, 'src', 'http', 'rehearsal')
  fs.mkdirSync(routeDir, { recursive: true })
  fs.writeFileSync(
    path.join(routeDir, 'route.ts'),
    `import { controller, route } from 'exisjs/router'

export default controller({
  env: route.get('/', {
    handle() {
      return {
        key: process.env.REHEARSAL_KEY ?? null,
        dev: process.env.REHEARSAL_DEV ?? null,
      }
    },
  }),
})
`
  )
  fs.writeFileSync(path.join(dir, '.env'), 'REHEARSAL_KEY=from-file\n')
  fs.writeFileSync(path.join(dir, '.env.development'), 'REHEARSAL_DEV=yes\n')
}

function startBuilt(dir, { cwd, port, env }) {
  return startServer(NODE, [path.join(dir, '.exis', 'server', 'main.js')], {
    cwd,
    env: cleanEnv({
      NODE_ENV: 'production',
      PORT: String(port),
      JWT_SECRET,
      ...env,
    }),
  })
}

async function withBuilt(dir, opts, fn) {
  const port = await freePort()
  const server = startBuilt(dir, { ...opts, port })
  try {
    const base = `http://127.0.0.1:${port}`
    await waitHealthy(base, server)
    return await fn(base, server)
  } finally {
    await server.stop()
  }
}

async function builtServerScenarios(dir, label) {
  const G = `built server (${label})`

  await check(G, 'build the patched app', async () => {
    await mustRun(
      'build',
      run(NODE, [exisBin(dir), 'build'], {
        cwd: dir,
        env: cleanEnv({ JWT_SECRET }),
      })
    )
  })

  await check(
    G,
    '/_health and /_ready answer 200',
    () =>
      withBuilt(dir, { cwd: dir, env: {} }, async (base) => {
        for (const route of ['/_health', '/_ready']) {
          const res = await get(base, route)
          assert(
            res.status === 200,
            `${route} answered ${res.status}: ${res.text}`
          )
        }
      }),
    2 * MINUTE
  )

  await check(
    G,
    'routes answer (/, /health, /missing)',
    () =>
      withBuilt(dir, { cwd: dir, env: {} }, async (base) => {
        for (const [route, status] of [
          ['/', 200],
          ['/health', 200],
          ['/missing', 404],
        ]) {
          const res = await get(base, route)
          assert(
            res.status === status,
            `GET ${route}: expected ${status}, got ${res.status}`
          )
        }
      }),
    2 * MINUTE
  )

  await check(
    G,
    'control: .env is read when the variable is unset',
    () =>
      withBuilt(dir, { cwd: dir, env: {} }, async (base) => {
        const { body } = await get(base, '/rehearsal')
        assert(
          body.key === 'from-file',
          `REHEARSAL_KEY is ${JSON.stringify(body.key)}, expected "from-file"`
        )
      }),
    2 * MINUTE
  )

  await check(
    G,
    'B68: empty env var is not replaced by .env',
    () =>
      withBuilt(dir, { cwd: dir, env: { REHEARSAL_KEY: '' } }, async (base) => {
        const { body } = await get(base, '/rehearsal')
        assert(
          body.key === '',
          `REHEARSAL_KEY=  (empty) became ${JSON.stringify(body.key)}, expected ""`
        )
      }),
    2 * MINUTE
  )

  await check(
    G,
    'B69: production does not load .env.development',
    () =>
      withBuilt(dir, { cwd: dir, env: {} }, async (base) => {
        const { body } = await get(base, '/rehearsal')
        assert(
          body.dev === null,
          `REHEARSAL_DEV is ${JSON.stringify(body.dev)} in production, expected unset`
        )
      }),
    2 * MINUTE
  )

  await check(
    G,
    'starts from another working directory',
    () =>
      withBuilt(dir, { cwd: path.dirname(dir), env: {} }, async (base) => {
        for (const route of ['/_health', '/_ready', '/', '/health']) {
          const res = await get(base, route)
          assert(res.status === 200, `GET ${route} answered ${res.status}`)
        }
        const { body } = await get(base, '/rehearsal')
        return `.env from the app folder: REHEARSAL_KEY=${JSON.stringify(body.key)}`
      }),
    2 * MINUTE
  )
}

async function devServerScenario(dir, label) {
  const G = `dev server (${label})`
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  // Keep the app's own .env.development out of the way of the production runs
  const server = startServer(NODE, [exisBin(dir), 'dev'], {
    cwd: dir,
    env: cleanEnv({ PORT: String(port), JWT_SECRET }),
  })
  const bannerPort = (text) => {
    const m = strip(text).match(/Local:\s+http:\/\/[^:\s]+:(\d+)/)
    return m ? Number(m[1]) : undefined
  }
  const out = () => strip(server.output)

  try {
    let started = false
    await check(
      G,
      'banner and the app startup logs appear',
      async () => {
        await waitUntil(
          () => /ready in/.test(out()),
          90_000,
          'the banner ("ready in")',
          server
        )
        started = true
        // The example logs "Application started" from onListen, after the banner
        await waitUntil(
          () => out().includes('Application started'),
          15_000,
          'the app\'s startup log "Application started"',
          server
        )
        const text = out()
        const app = text.indexOf('Application started')
        const cron = text.indexOf('Mounted cron')
        const banner = text.search(/EXIS v[\d.]+\s+ready in/)
        assert(banner !== -1, 'banner "EXIS v<version> ready in" not found')
        assert(
          bannerPort(text) === port,
          `banner shows port ${bannerPort(text)}, expected ${port}`
        )
        // B67: the banner comes first; ExisJS's cron lines and the app's
        // onListen log sit under it
        assert(
          app > banner,
          'B67: "Application started" printed above the banner'
        )
        assert(
          cron === -1 || cron > banner,
          'B67: "Mounted cron" printed above the banner'
        )
        return 'banner, then cron lines and onListen log'
      },
      2 * MINUTE
    )
    if (!started) return

    await check(G, 'serves /health before the reload', async () => {
      const res = await get(base, '/health')
      assert(res.status === 200, `/health answered ${res.status}`)
    })

    await sleep(500) // let the request log line of the check above land
    const mark = server.output.length
    let reloaded = false
    await check(
      G,
      'a route edit reloads ("reloading:" then "restarted in")',
      async () => {
        const file = path.join(dir, 'src', 'http', 'route.ts')
        fs.appendFileSync(file, `\n// rehearsal edit ${Date.now()}\n`)
        await waitUntil(
          () => /restarted in/.test(strip(server.output.slice(mark))),
          60_000,
          '"restarted in" after the edit',
          server
        )
        reloaded = true
        const after = strip(server.output.slice(mark))
        assert(/reloading:/.test(after), 'no "reloading:" line after the edit')
        assert(
          after.indexOf('reloading:') < after.indexOf('restarted in'),
          '"restarted in" came before "reloading:"'
        )
      },
      2 * MINUTE
    )
    if (!reloaded) return

    // The drain would hold the old listener for 2 s: give it room to show up
    await sleep(3500)
    const after = strip(server.output.slice(mark))
    const lines = after
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    // App-owned log lines are not the dev server's output
    const own =
      /\[debug\]|System heartbeat|Application started|Mounted cron|Application shutting down/
    const devLines = lines.filter((l) => !own.test(l))
    info(G, 'output after the edit', devLines.join(' | ') || '(none)')

    await check(
      G,
      'B71: no "Not ready; closing the listener" drain on reload',
      async () => {
        assert(
          !/Not ready; closing the listener/.test(after),
          'reload printed "Not ready; closing the listener" although the server was only restarting'
        )
      }
    )

    await check(
      G,
      'B71: reload prints only "reloading:" and "restarted in"',
      async () => {
        const extra = devLines.filter((l) => !/reloading:|restarted in/.test(l))
        assert(
          extra.length === 0,
          `extra output on reload:\n${extra.join('\n')}`
        )
      }
    )

    await check(
      G,
      'port is unchanged and the app answers after the reload',
      async () => {
        const ports = [
          ...after.matchAll(/Local:\s+http:\/\/[^:\s]+:(\d+)/g),
        ].map((m) => Number(m[1]))
        assert(
          ports.every((p) => p === port),
          `banner port changed: ${ports.join(', ')}`
        )
        await waitUntil(
          async () => {
            try {
              return (await get(base, '/health')).status === 200
            } catch {
              return false
            }
          },
          15_000,
          `/health on the same port ${port}`
        )
      }
    )
  } finally {
    await server.stop()
  }
}

// ─── main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\nRelease rehearsal for ${VERSION} (temp: ${tmpRoot})`)
  if (!NPM_CLI)
    console.log('  note: npm-cli.js not found, using the npm on PATH')

  console.log('\nBuild and pack')
  if (!(await buildAndPack())) return

  console.log('\nExamples from the packed tarballs')
  const functionalApp = await exampleFromTarballs('01-my-app', { JWT_SECRET })
  await exampleFromTarballs('05-tasks-api', {})

  console.log('\nScaffolds from the packed create-exisjs')
  await scaffoldProject('functional')
  await scaffoldProject('oop')

  console.log('\nUpgrade from the previous published version')
  await upgradeTests()

  // The scenarios need an app that was built from the tarballs. When npm
  // refuses the install here, fall back to a copy inside the workspace (it
  // resolves the workspace build of exisjs) and say so
  let appDir = functionalApp
  let label = 'tarballs'
  if (!appDir) {
    if (installBlocked) {
      label = 'workspace copy'
      appDir = path.join(ROOT, 'examples', `zz-rehearsal-${process.pid}`)
      workspaceCopies.push(appDir)
      copyExample('01-my-app', appDir)
    } else {
      console.log(
        '\nScenarios skipped: the 01-my-app install or build failed above'
      )
      return
    }
  }
  console.log(`\nScenarios on 01-my-app (${label})`)
  try {
    patchApp(appDir)
  } catch (err) {
    record('scenarios', 'patch the app copy', 'FAIL', err.message)
    return
  }
  await builtServerScenarios(appDir, label)
  await devServerScenario(appDir, label)
}

let crashed = false
try {
  await main()
} catch (err) {
  crashed = true
  console.log(`\nrehearsal crashed: ${err?.stack ?? err}`)
} finally {
  cleanup()
}

// ─── report ─────────────────────────────────────────────────────────────────

const mark = {
  PASS: 'PASS',
  FAIL: 'FAIL',
  'SKIPPED-LOCAL': 'SKIPPED-LOCAL',
  INFO: 'INFO',
}
const width = Math.max(
  ...results.map((r) => `${r.group} / ${r.name}`.length),
  10
)
console.log('\nRelease rehearsal summary')
console.log('-'.repeat(width + 20))
for (const r of results) {
  console.log(
    `${mark[r.status].padEnd(14)}${`${r.group} / ${r.name}`.padEnd(width)}  ${firstLine(r.detail)}`
  )
}
const count = (s) => results.filter((r) => r.status === s).length
const skipped = count('SKIPPED-LOCAL')
const failed = count('FAIL') + (IN_CI ? skipped : 0) + (crashed ? 1 : 0)
console.log('-'.repeat(width + 20))
console.log(
  `${count('PASS')} passed, ${count('FAIL')} failed, ${skipped} skipped locally` +
    (IN_CI && skipped ? ' (counted as failures in CI)' : '')
)
process.exit(failed > 0 ? 1 : 0)
