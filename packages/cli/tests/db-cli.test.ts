// G4: `exisjs db sync` / `exisjs db seed` run src/database/<step>.ts once per
// deploy, with the app's env and registered databases, then exit
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  describe,
  expect,
  it,
  beforeEach,
  afterEach,
} from '../../exisjs/src/testing'
import { findDatabaseWorkInOnStart } from '../src/commands/doctor'

const cliPath = path.resolve(__dirname, '../dist/index.js')
// The real spelling: the tests may run from a `z:\` shell, and the app must
// not import the runtime under another spelling than the CLI loads it
const dist = fs.realpathSync
  .native(path.resolve(__dirname, '../../exisjs/dist'))
  .replace(/\\/g, '/')
const MODULES = path.resolve(__dirname, '../../../node_modules')

interface Result {
  code: number
  stdout: string
  stderr: string
}

function runNode(
  args: string[],
  cwd: string,
  env: Record<string, string> = {}
): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, NO_COLOR: '1', ...env },
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

// A fake database: every lifecycle call is appended to DB_LOG, which .env
// sets, so a passing run also shows that .env was loaded
const serverSource = `import fs from 'node:fs'
import { defineApp } from '${dist}/server/define.js'
import { registerDatabase } from '${dist}/database/lifecycle.js'

const note = (line: string) => fs.appendFileSync(process.env.DB_LOG!, line + '\\n')

export default defineApp({
  async onStart() {
    note('onStart')
    registerDatabase({
      name: 'fake',
      connect: () => {
        if (process.env.FAIL_CONNECT) throw new Error('connection refused')
        note('connect')
      },
      disconnect: () => note('disconnect'),
    })
  },
  async onReady() {
    note('onReady')
  },
})
`

const stepSource = (step: string) => `import fs from 'node:fs'
import type { DatabaseTaskContext } from '${dist}/database/task.js'

export default async function ${step}(ctx: DatabaseTaskContext) {
  if (process.env.FAIL_STEP) throw new Error('duplicate key in ${step}')
  fs.appendFileSync(
    process.env.DB_LOG!,
    '${step}:' + ctx.task + ':' + typeof ctx.app.create + ':' + process.env.FROM_ENV_FILE + '\\n'
  )
}
`

describe('exisjs db sync / seed', () => {
  let root: string
  let dbLog: string

  const write = (relative: string, source: string) => {
    const file = path.join(root, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  const db = (args: string[], env: Record<string, string> = {}) =>
    runNode([cliPath, 'db', ...args], root, env)
  const logLines = () =>
    fs.existsSync(dbLog)
      ? fs.readFileSync(dbLog, 'utf8').trim().split('\n').filter(Boolean)
      : []

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'exis-db-'))
    dbLog = path.join(root, 'db.log')
    write(
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true } })
    )
    write('.env', `DB_LOG=${dbLog.replace(/\\/g, '/')}\nFROM_ENV_FILE=yes\n`)
    write('src/http/server.ts', serverSource)
    write('src/database/sync.ts', stepSource('sync'))
    write('src/database/seed.ts', stepSource('seed'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  })

  it('runs src/database/sync.ts after onStart and connect, then disconnects', async () => {
    const result = await db(['sync'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('db sync finished')
    // onReady is per-instance start work: the deploy step skips it
    expect(logLines()).toEqual([
      'onStart',
      'connect',
      'sync:sync:function:yes',
      'disconnect',
    ])
  })

  // VS Code terminals on Windows often start with a lowercase drive letter.
  // Node keys its module cache on the path spelling, so one file loaded as
  // `c:/app/x.ts` and as `C:/app/x.ts` would be two modules
  const winIt = process.platform === 'win32' ? it : it.skip
  winIt(
    'loads app files under one spelling from a lowercase-drive cwd',
    async () => {
      const real = fs.realpathSync.native(root)
      const lower = real[0].toLowerCase() + real.slice(1)
      expect(lower).not.toBe(real)
      write('src/state.ts', 'export const state = { started: false }\n')
      // The server reaches state.ts by its real path, the step relatively
      write(
        'src/http/server.ts',
        `import { defineApp } from '${dist}/server/define.js'
import { state } from '${real.replace(/\\/g, '/')}/src/state.ts'

export default defineApp({
  async onStart() {
    state.started = true
  },
})
`
      )
      write(
        'src/database/sync.ts',
        `import fs from 'node:fs'
import { state } from '../state'

export default async function sync() {
  fs.appendFileSync(process.env.DB_LOG!, 'shared:' + state.started + '\\n')
}
`
      )
      const result = await runNode([cliPath, 'db', 'sync'], lower)
      expect(result.code).toBe(0)
      expect(logLines()).toEqual(['shared:true'])
    }
  )

  it('runs src/database/seed.ts for `db seed`', async () => {
    const result = await db(['seed'])
    expect(result.code).toBe(0)
    expect(logLines()).toContain('seed:seed:function:yes')
  })

  it('exits 1 with the error when the step throws, and still disconnects', async () => {
    const result = await db(['seed'], { FAIL_STEP: '1' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      'exisjs db seed failed: duplicate key in seed'
    )
    expect(logLines()).toEqual(['onStart', 'connect', 'disconnect'])
  })

  it('exits 1 without running the step when a database cannot connect', async () => {
    const result = await db(['sync'], { FAIL_CONNECT: '1' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('exisjs db sync failed')
    expect(result.stderr).toContain('connection refused')
    expect(logLines().some((l) => l.startsWith('sync:'))).toBe(false)
  })

  it('exits 1 naming the file when the step file is missing', async () => {
    fs.rmSync(path.join(root, 'src/database/seed.ts'))
    const result = await db(['seed'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('src/database/seed.ts')
    expect(logLines()).toEqual([])
  })

  it('exits 1 when the step file has no default export', async () => {
    write('src/database/sync.ts', 'export const sync = () => {}\n')
    const result = await db(['sync'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('must export a default function')
  })

  it('rejects an unknown step', async () => {
    const result = await db(['migrate'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Unknown step')
  })

  describe('after exisjs build', () => {
    // The build output as `exisjs build` leaves it, importing the runtime by
    // package name the way a deployed app does
    const writeBuilt = () => {
      write(
        '.exis/server/src/http/server.js',
        `const fs = require('node:fs')
const { exis } = require('exisjs')
const { registerDatabase } = require('exisjs/database')
const note = (line) => fs.appendFileSync(process.env.DB_LOG, line + '\\n')
module.exports = exis({
  onStart() {
    note('built:onStart')
    registerDatabase({ name: 'fake', connect: () => note('connect'), disconnect: () => note('disconnect') })
  },
})
`
      )
      write(
        '.exis/server/src/database/sync.js',
        `const fs = require('node:fs')
module.exports.default = async (ctx) => {
  fs.appendFileSync(process.env.DB_LOG, 'built-sync:' + process.env.NODE_ENV + '\\n')
}
`
      )
    }

    it('runs the built step with --built', async () => {
      writeBuilt()
      const result = await db(['sync', '--built'], {
        NODE_PATH: MODULES,
        NODE_ENV: '',
      })
      expect(result.code).toBe(0)
      expect(logLines()).toEqual([
        'built:onStart',
        'connect',
        'built-sync:production',
        'disconnect',
      ])
    })

    it('runs the build when the image has no source', async () => {
      writeBuilt()
      fs.rmSync(path.join(root, 'src'), { recursive: true })
      const result = await db(['sync'], { NODE_PATH: MODULES })
      expect(result.code).toBe(0)
      expect(logLines()).toContain('connect')
      expect(logLines().some((l) => l.startsWith('built-sync:'))).toBe(true)
    })

    it('runs from the runtime alone (no @exisjs/cli on the host)', async () => {
      writeBuilt()
      const runtime = `${dist}/lib/db-command.js`
      const result = await runNode(
        ['-e', `require(${JSON.stringify(runtime)}).runBuiltDbTask('sync')`],
        root,
        { NODE_PATH: MODULES, NODE_ENV: '' }
      )
      expect(result.code).toBe(0)
      expect(logLines()).toContain('built-sync:production')
    })

    it('says to build first when there is no build output', async () => {
      const result = await db(['seed', '--built'])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('exisjs build')
    })
  })
})

describe('exisjs doctor: index and seed work in onStart', () => {
  it('finds index and seed calls inside onStart', () => {
    const found = findDatabaseWorkInOnStart(`
      export default exis({
        async onStart(app) {
          registerDatabase({ name: 'm', connect, disconnect })
          await User.createIndex({ email: 1 })
          await seedAdmins()
        },
        async onReady() {
          await Post.syncIndexes()
        },
      })`)
    expect(found).toEqual(['createIndex()', 'seedAdmins()'])
  })

  it('handles arrow functions and ignores comments and onReady', () => {
    expect(
      findDatabaseWorkInOnStart(`
        export default exis({
          onStart: async (app) => {
            // await Model.ensureIndexes()
            app.use(cors())
          },
          onReady: async () => { await Model.ensureIndexes() },
        })`)
    ).toEqual([])
    expect(
      findDatabaseWorkInOnStart(
        `exis({ onStart: async app => { await db.collection('u').createIndexes([]) } })`
      )
    ).toEqual(['createIndexes()'])
  })

  it('warns in the doctor report', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exis-doctor-db-'))
    try {
      fs.mkdirSync(path.join(root, 'src/http'), { recursive: true })
      fs.writeFileSync(path.join(root, 'package.json'), '{}')
      fs.writeFileSync(
        path.join(root, 'src/http/server.ts'),
        `export default exis({ async onStart() { await Users.syncIndexes() } })`
      )
      const result = await runNode([cliPath, 'doctor'], root)
      expect(result.stdout).toContain('Index & Seed Work at Start')
      expect(result.stdout).toContain('syncIndexes()')
      expect(result.stdout).toContain('exisjs db sync')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
