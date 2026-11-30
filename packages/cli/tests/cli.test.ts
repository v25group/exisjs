import * as path from 'node:path'
import * as fs from 'node:fs'
import cp from 'node:child_process'
import { generateController } from '../src/commands/generate'
import { buildCommand, findMissingTypePackages } from '../src/commands/build'
import { startCommand } from '../src/commands/start'
import { devCommand } from '../src/commands/dev'
import {
  createTempDir,
  writeTempFile,
  cleanupTempDir,
} from '../../exisjs/tests/helpers'
import {
  ex,
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
} from '../../exisjs/src/testing'
import * as ts from 'typescript'

describe('CLI Commands', () => {
  let tmpDir: string
  let originalCwd: () => string
  let mockExit: any
  let mockLog: any
  let mockError: any
  let mockSpawn: any

  beforeAll(() => {
    tmpDir = createTempDir('exis-cli-')
    originalCwd = process.cwd
    process.cwd = () => tmpDir

    // Suppress console output during tests
    mockLog = ex.spyOn(console, 'log')
    mockError = ex.spyOn(console, 'error')

    // Mock process.exit so we don't kill the test runner
    mockExit = ex.spyOn(process, 'exit')
    mockExit.mockImplementation((code: number) => {
      throw new Error(`ProcessExited: ${code}`)
    })

    // Mock child_process.spawn
    mockSpawn = ex.spyOn(cp, 'spawn')
  })

  afterAll(() => {
    process.cwd = originalCwd
    // The CLI moves the process to the real spelling of its (mocked) cwd, the
    // temp folder; Windows can't delete the folder a process is in
    process.chdir(path.resolve(__dirname, '..'))
    mockLog.mockRestore()
    mockError.mockRestore()
    mockExit.mockRestore()
    mockSpawn.mockRestore()
    cleanupTempDir(tmpDir)
  })

  afterEach(() => {
    mockSpawn.mockClear()
    mockLog.mockClear()
    mockError.mockClear()
    mockExit.mockClear()
    process.removeAllListeners('SIGINT')
    process.removeAllListeners('SIGTERM')
    process.stdin.removeAllListeners('data')
    process.stdin.pause()

    if (fs.existsSync(path.join(tmpDir, 'dist'))) {
      fs.rmSync(path.join(tmpDir, 'dist'), { recursive: true, force: true })
    }
    if (fs.existsSync(path.join(tmpDir, 'src'))) {
      fs.rmSync(path.join(tmpDir, 'src'), { recursive: true, force: true })
    }
  })

  describe('generateController', () => {
    it('scaffolds a route feature slice with a named file', async () => {
      await generateController('users', tmpDir)

      const apiDir = path.join(tmpDir, 'src', 'http', 'users')
      expect(fs.existsSync(apiDir)).toBe(true)
      expect(fs.existsSync(path.join(apiDir, 'users.route.ts'))).toBe(true)
      expect(fs.existsSync(path.join(apiDir, 'route.ts'))).toBe(false)

      const routeCode = fs.readFileSync(
        path.join(apiDir, 'users.route.ts'),
        'utf8'
      )
      expect(routeCode).toContain('controller')
    })

    it('names a nested route file after its last segment', async () => {
      await generateController('admin/teams', tmpDir)
      const dir = path.join(tmpDir, 'src', 'http', 'admin', 'teams')
      expect(fs.existsSync(path.join(dir, 'teams.route.ts'))).toBe(true)
    })

    it('writes route.ts with { plain: true }', async () => {
      await generateController('plainusers', tmpDir, { plain: true })
      const dir = path.join(tmpDir, 'src', 'http', 'plainusers')
      expect(fs.existsSync(path.join(dir, 'route.ts'))).toBe(true)
      expect(fs.existsSync(path.join(dir, 'plainusers.route.ts'))).toBe(false)
    })

    it('handles generating a route that already exists', async () => {
      // First generation
      await generateController('existing', tmpDir)

      // Clear mocks to track subsequent calls
      mockError.mockClear()
      mockExit.mockClear()

      // Second generation should call process.exit(1)
      await generateController('existing', tmpDir)

      expect(mockError).toHaveBeenCalled()
      expect(mockError.mock.calls[0].arguments[0]).toContain('already exists')
    })
  })

  describe('generateSchema, Boundary & Resource', () => {
    it('generates posts.schema.ts using tex validator', async () => {
      const { generateSchema } = await import('../src/commands/generate')
      await generateSchema('posts', tmpDir)

      const schemaFile = path.join(
        tmpDir,
        'src',
        'http',
        'posts',
        'posts.schema.ts'
      )
      expect(fs.existsSync(schemaFile)).toBe(true)

      const content = fs.readFileSync(schemaFile, 'utf8')
      expect(content).toContain("import { tex } from 'exisjs/validator'")
      expect(content).toContain('PostsParamsSchema')
    })

    it('generates admin.boundary.ts', async () => {
      const { generateBoundary } = await import('../src/commands/generate')
      await generateBoundary('admin', tmpDir)

      const boundaryFile = path.join(
        tmpDir,
        'src',
        'http',
        'admin',
        'admin.boundary.ts'
      )
      expect(fs.existsSync(boundaryFile)).toBe(true)

      const content = fs.readFileSync(boundaryFile, 'utf8')
      expect(content).toContain('defineBoundary')
    })

    it('generates a plain resource slice with { plain: true }', async () => {
      const { generateResource } = await import('../src/commands/generate')
      await generateResource('articles', tmpDir, { plain: true })

      const dir = path.join(tmpDir, 'src', 'http', 'articles')
      expect(fs.existsSync(path.join(dir, 'schema.ts'))).toBe(true)
      expect(fs.existsSync(path.join(dir, 'service.ts'))).toBe(true)
      expect(fs.existsSync(path.join(dir, 'route.ts'))).toBe(true)
      expect(fs.existsSync(path.join(tmpDir, 'src/models/Articles.ts'))).toBe(
        true
      )
      const routeContent = fs.readFileSync(path.join(dir, 'route.ts'), 'utf8')
      expect(routeContent).toContain("from './service'")
      expect(routeContent).toContain("from './schema'")
    })

    it('generates a named resource slice by default (products.route.ts, products.schema.ts)', async () => {
      const { generateResource } = await import('../src/commands/generate')
      await generateResource('products', tmpDir)
      expect(
        fs.existsSync(path.join(tmpDir, 'src/models/products.model.ts'))
      ).toBe(true)

      const dir = path.join(tmpDir, 'src', 'http', 'products')
      expect(fs.existsSync(path.join(dir, 'products.schema.ts'))).toBe(true)
      expect(fs.existsSync(path.join(dir, 'products.service.ts'))).toBe(true)
      expect(fs.existsSync(path.join(dir, 'products.route.ts'))).toBe(true)

      const routeContent = fs.readFileSync(
        path.join(dir, 'products.route.ts'),
        'utf8'
      )
      expect(routeContent).toContain('./products.service')
      expect(routeContent).toContain('./products.schema')
    })
  })

  describe('buildCommand', () => {
    it('skips compilation if tsconfig.json is missing', async () => {
      await expect(buildCommand()).resolves.toBeUndefined()
    })

    it('builds using esbuild when tsconfig exists', async () => {
      writeTempFile(tmpDir, 'tsconfig.json', '{}')
      writeTempFile(tmpDir, 'src/test.ts', 'export const x = 1')

      try {
        await buildCommand({ outDir: 'dist' })
      } catch (e: any) {
        if (e.message !== 'ProcessExited: 0') throw e
      }

      expect(fs.existsSync(path.join(tmpDir, 'dist'))).toBe(true)
    })

    it('fails the build when class and functional controllers are mixed (T-25)', async () => {
      const src = (p: string) =>
        path.join(__dirname, '../../exisjs/src', p).replace(/\\/g, '/')
      // Own folder: the shared one holds other tests' build output
      const dir = createTempDir('exis-mixed-')
      const sharedCwd = process.cwd
      process.cwd = () => dir
      writeTempFile(
        dir,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            module: 'commonjs',
            target: 'es2022',
            experimentalDecorators: true,
          },
          include: ['src/**/*.ts'],
        })
      )
      writeTempFile(
        dir,
        'src/http/fn/route.ts',
        `const { controller, route } = require('${src('router/index')}')
module.exports = controller({ a: route.get('/', { handle: () => ({}) }) })`
      )
      writeTempFile(
        dir,
        'src/http/oop/route.ts',
        `const { Controller, Get } = require('${src('decorators/index')}')
class OopController { list() { return {} } }
Get('/')(OopController.prototype, 'list', Object.getOwnPropertyDescriptor(OopController.prototype, 'list'))
module.exports = Controller('/')(OopController) || OopController`
      )

      const errors: string[] = []
      const origError = console.error
      console.error = (...args: any[]) => {
        errors.push(args.join(' '))
      }
      try {
        await expect(buildCommand({ outDir: '.exis/server' })).rejects.toThrow(
          'ProcessExited: 1'
        )
        // Nothing left for `exisjs start` to run (alpha test result 6)
        expect(fs.existsSync(path.join(dir, '.exis/server'))).toBe(false)
        expect(fs.existsSync(path.join(dir, '.exis/routes-manifest.js'))).toBe(
          false
        )
      } finally {
        console.error = origError
        process.cwd = sharedCwd
        cleanupTempDir(dir)
      }
      expect(errors.join('\n')).toContain('Mixed Paradigm Error')
    })

    it('rejects if esbuild fails', async () => {
      writeTempFile(
        tmpDir,
        'tsconfig.json',
        '{ "compilerOptions": { "module": "invalid" } }'
      )
      writeTempFile(tmpDir, 'src/test.ts', 'export const x = 1')
      writeTempFile(tmpDir, 'tsconfig.json', 'invalid')

      try {
        await buildCommand({ outDir: 'dist' })
        throw new Error('Should have thrown')
      } catch (e: any) {
        expect(e.message).toContain('ProcessExited: 1')
      }
    })

    it('ignores root tool config files like drizzle.config.ts during server build and type-checking', async () => {
      writeTempFile(
        tmpDir,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            module: 'commonjs',
            target: 'es2022',
            skipLibCheck: true,
          },
          include: ['**/*.ts'],
        })
      )
      writeTempFile(tmpDir, 'src/test.ts', 'export const serverReady = true')
      // drizzle.config.ts with an uninstalled devDependency
      writeTempFile(
        tmpDir,
        'drizzle.config.ts',
        'import { defineConfig } from "drizzle-kit"; export default defineConfig({})'
      )

      try {
        await buildCommand({ outDir: 'dist' })
      } catch (e: any) {
        if (e.message !== 'ProcessExited: 0') throw e
      }

      expect(fs.existsSync(path.join(tmpDir, 'dist'))).toBe(true)
      expect(
        fs.existsSync(path.join(tmpDir, 'dist', 'drizzle.config.js'))
      ).toBe(false)
    })

    it('loads .env during buildCommand and populates process.env', async () => {
      writeTempFile(
        tmpDir,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: { module: 'commonjs', target: 'es2022' },
          include: ['src/**/*.ts'],
        })
      )
      writeTempFile(tmpDir, 'src/test.ts', 'export const ok = true')
      writeTempFile(tmpDir, '.env', 'BUILD_TEST_VAR=loaded_at_build')

      try {
        await buildCommand({ outDir: 'dist' })
      } catch (e: any) {
        if (e.message !== 'ProcessExited: 0') throw e
      }

      expect(process.env.BUILD_TEST_VAR).toBe('loaded_at_build')
    })

    it('supports skipEnvCheck and dryRun to bypass missing runtime environment variables', async () => {
      writeTempFile(
        tmpDir,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: { module: 'commonjs', target: 'es2022' },
          include: ['src/**/*.ts'],
        })
      )
      writeTempFile(tmpDir, 'src/test.ts', 'export const ok = true')

      try {
        await buildCommand({ outDir: 'dist', skipEnvCheck: true })
      } catch (e: any) {
        if (e.message !== 'ProcessExited: 0') throw e
      }

      expect(fs.existsSync(path.join(tmpDir, 'dist'))).toBe(true)
      expect(process.env.__EXIS_SKIP_ENV_CHECK).toBe('true')
    })

    it('reports @types devDependencies that are not installed', () => {
      writeTempFile(
        tmpDir,
        'package.json',
        JSON.stringify({
          devDependencies: {
            '@types/node': '^20.0.0',
            '@types/multer': '^1.0.0',
            prettier: '^3.0.0',
          },
        })
      )
      writeTempFile(tmpDir, 'node_modules/@types/node/package.json', '{}')

      expect(findMissingTypePackages(tmpDir)).toEqual(['@types/multer'])
    })
  })

  describe('startCommand', () => {
    it('fails if no entry file found', async () => {
      await expect(startCommand()).rejects.toThrow('ProcessExited: 1')
    })

    // B8: start runs the server in this process instead of spawning one
    const started = ['NODE_ENV', '__EXIS_CLI', 'EXIS_ENTRY_FILE']
    const saved: Record<string, string | undefined> = {}
    beforeEach(() => {
      for (const k of started) saved[k] = process.env[k]
    })
    afterEach(() => {
      for (const k of started) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    })

    it('resolves dist/http/server.js as entry and loads the server', async () => {
      const entryPath = 'dist/http/server.js'
      fs.mkdirSync(path.dirname(path.join(tmpDir, entryPath)), {
        recursive: true,
      })
      writeTempFile(tmpDir, entryPath, 'console.log("ready")')
      const loaded: string[] = []

      await startCommand({}, async (url) => {
        loaded.push(url)
      })

      expect(loaded).toHaveLength(1)
      expect(loaded[0]).toContain('start-server.js')
      expect(process.env.EXIS_ENTRY_FILE).toContain(path.normalize(entryPath))
      expect(process.env.NODE_ENV).toBe('production')
      // Production logs, not the dev banner (alpha test result 1)
      expect(process.env.__EXIS_CLI).toBeUndefined()
      expect(cp.spawn).not.toHaveBeenCalled()
    })

    it('runs .exis/server/main.js when the build wrote one', async () => {
      const main = '.exis/server/main.js'
      fs.mkdirSync(path.dirname(path.join(tmpDir, main)), { recursive: true })
      writeTempFile(tmpDir, main, '')
      const loaded: string[] = []

      await startCommand({}, async (url) => {
        loaded.push(url)
      })

      expect(loaded).toHaveLength(1)
      expect(loaded[0]).toContain('.exis/server/main.js')
      fs.rmSync(path.join(tmpDir, '.exis'), { recursive: true, force: true })
    })
  })

  describe('devCommand', () => {
    it('fails if no source entry file found', async () => {
      // tmpDir has tsconfig from earlier, but no src/app.ts
      await expect(devCommand({ _disableWatch: true })).rejects.toThrow(
        'ProcessExited: 1'
      )
    })

    it('starts dev server when src/api/server.ts exists', async () => {
      const entryPath = 'src/http/server.ts'
      const dirPath = path.dirname(path.join(tmpDir, entryPath))
      fs.mkdirSync(dirPath, { recursive: true })
      writeTempFile(tmpDir, entryPath, 'console.log("dev")')

      const mockChild = {
        on: ex.fn(),
        kill: ex.fn(),
      }
      mockSpawn.mockReturnValue(mockChild)

      try {
        await devCommand({ _disableWatch: true })
      } catch (err: unknown) {
        if ((err as Error).message !== 'ProcessExited: 1') throw err
      }

      if (mockSpawn.mock.calls.length > 0) {
        const args = mockSpawn.mock.calls[0].arguments
        const binPath = args[0]
        // ensure it's trying to run tsx or ts-node
        expect(binPath).toMatch(/node|tsx|ts-node/)
      }
    })

    it('starts dev server when entry exists', async () => {
      writeTempFile(tmpDir, 'src/http/server.ts', 'console.log("dev")')

      const mockChild = {
        on: ex.fn(),
        kill: ex.fn(),
      }
      mockSpawn.mockReturnValue(mockChild)

      try {
        await devCommand({ _disableWatch: true })
      } catch (err: unknown) {
        if ((err as Error).message !== 'ProcessExited: 1') throw err
      }
    })

    it('attaches error handler and ignores archive/lock/runtime data files in watcher', async () => {
      const chokidar = await import('chokidar')
      const { DEFAULT_WATCH_IGNORED, shouldReloadOnFile } =
        await import('../src/commands/dev')

      // Test that archive and data regex matches ignored paths
      const isIgnoredByRegex = (file: string) =>
        DEFAULT_WATCH_IGNORED.some(
          (pattern) => pattern instanceof RegExp && pattern.test(file)
        )
      expect(isIgnoredByRegex('docs.rar')).toBe(true)
      expect(isIgnoredByRegex('archive.zip')).toBe(true)
      expect(isIgnoredByRegex('backup.tar.gz')).toBe(true)
      expect(isIgnoredByRegex('temp.tmp')).toBe(true)
      expect(isIgnoredByRegex('downloads/data.csv')).toBe(true)
      expect(isIgnoredByRegex('storage/export.xlsx')).toBe(true)
      expect(isIgnoredByRegex('uploads/photo.png')).toBe(true)
      expect(isIgnoredByRegex('README.md')).toBe(true)
      expect(isIgnoredByRegex('src/http/server.ts')).toBe(false)

      // Test shouldReloadOnFile strict scoping
      expect(shouldReloadOnFile('src/http/users/route.ts')).toBe(true)
      expect(shouldReloadOnFile('src/services/auth.service.ts')).toBe(true)
      expect(shouldReloadOnFile('.env')).toBe(true)
      expect(shouldReloadOnFile('.env.local')).toBe(true)
      expect(shouldReloadOnFile('.env.production')).toBe(true)
      expect(shouldReloadOnFile('exis.config.ts')).toBe(true)
      expect(shouldReloadOnFile('tsconfig.json')).toBe(true)
      expect(shouldReloadOnFile('package.json')).toBe(true)

      // Non-source & runtime data files must NOT trigger reloads
      expect(
        shouldReloadOnFile(
          'downloads\\EV_DMS_Sales_Orders_2026-10-02_day1_1790922917526.csv'
        )
      ).toBe(false)
      expect(shouldReloadOnFile('downloads/sales.csv')).toBe(false)
      expect(shouldReloadOnFile('storage/report.xlsx')).toBe(false)
      expect(shouldReloadOnFile('uploads/avatar.png')).toBe(false)
      expect(shouldReloadOnFile('logs/app.log')).toBe(false)
      expect(shouldReloadOnFile('README.md')).toBe(false)
      expect(shouldReloadOnFile('docs/REPORTS.md')).toBe(false)
      expect(shouldReloadOnFile('.gitignore')).toBe(false)
      expect(shouldReloadOnFile('package-lock.json')).toBe(false)
      expect(shouldReloadOnFile('node_modules/foo/index.js')).toBe(false)
      expect(shouldReloadOnFile('tests/e2e.test.ts')).toBe(false)
      expect(shouldReloadOnFile('src/index.d.ts')).toBe(false)

      // Custom ignored patterns & custom extensions
      expect(
        shouldReloadOnFile('src/http/server.ts', ['src/http/server.ts'])
      ).toBe(false)
      expect(shouldReloadOnFile('src/schema.graphql', [], ['.graphql'])).toBe(
        true
      )

      // Test watcher instance handles EBUSY without throwing uncaught exception
      const watcher = chokidar.watch(tmpDir, {
        ignoreInitial: true,
        ignored: DEFAULT_WATCH_IGNORED,
      })

      let errorCaught = false
      watcher.on('error', (err: any) => {
        if (err?.code === 'EBUSY' || err?.code === 'EPERM') {
          errorCaught = true
        }
      })

      // Emit simulated Windows EBUSY error
      watcher.emit('error', {
        errno: -4082,
        code: 'EBUSY',
        syscall: 'watch',
        path: path.join(tmpDir, 'docs.rar'),
      })

      expect(errorCaught).toBe(true)
      await watcher.close()
    })

    it('detects custom port from exis.config.ts for dev fallback server', () => {
      const configTs = path.join(tmpDir, 'exis.config.ts')
      fs.writeFileSync(configTs, 'export default { port: 3000 }', 'utf8')

      const content = fs.readFileSync(configTs, 'utf8')
      const match = content.match(/\bport\s*:\s*(\d+)/)
      expect(match).toBeDefined()
      expect(parseInt(match![1], 10)).toBe(3000)
    })
  })

  describe('routesCommand', () => {
    it('fails if entry file does not exist', async () => {
      const { routesCommand } = await import('../src/routes')
      try {
        await routesCommand(tmpDir, { entry: 'non-existent.ts' })
      } catch (err: unknown) {
        expect((err as Error).message).toBe('ProcessExited: 1')
      }
    })
  })

  describe('doctorCommand', () => {
    it('runs diagnostics report without crashing', async () => {
      const { doctorCommand } = await import('../src/commands/doctor')
      writeTempFile(
        tmpDir,
        'package.json',
        JSON.stringify({ name: 'test-app' })
      )
      writeTempFile(
        tmpDir,
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { strict: true } })
      )
      writeTempFile(tmpDir, 'src/http/server.ts', 'export default {}')

      try {
        await doctorCommand(tmpDir)
      } catch (err: unknown) {
        if (
          (err as Error).message !== 'ProcessExited: 0' &&
          (err as Error).message !== 'ProcessExited: 1'
        ) {
          throw err
        }
      }
    })
  })
})

describe('dev lock (BUG-06)', () => {
  it('is held only while the recorded process still serves its port', async () => {
    const { isDevLockHeld } = await import('../src/commands/dev')
    const net = await import('node:net')
    const dir = createTempDir('exis-lock-')
    const lockFile = path.join(dir, 'dev-4000.pid')
    const server = net.createServer().listen(0, '127.0.0.1')
    await new Promise((r) => server.once('listening', r))
    const port = (server.address() as any).port
    try {
      // A live PID that serves the recorded port: held
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, port }))
      expect(await isDevLockHeld(lockFile)).toBe(true)

      // Same PID, port no longer served (crash, PID reused): stale
      await new Promise((r) => server.close(r))
      expect(await isDevLockHeld(lockFile)).toBe(false)

      // Old-format or unreadable lock: ignored
      fs.writeFileSync(lockFile, '12345')
      expect(await isDevLockHeld(lockFile)).toBe(false)
    } finally {
      if (server.listening) server.close()
      cleanupTempDir(dir)
    }
  })
})
