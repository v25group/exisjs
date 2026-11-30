import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseEnv, loadEnv, resetEnv } from '../src/config/env'
import { createTempDir, cleanupTempDir, writeTempFile } from './helpers'
import { describe, it, expect, beforeEach, afterEach } from '../src/testing'

describe('Env Parser', () => {
  it('parses basic key value pairs using dotenv natively', () => {
    const src = 'PORT=3000\nNODE_ENV=development\n'
    const parsed = parseEnv(src)
    expect(parsed).toEqual({
      PORT: '3000',
      NODE_ENV: 'development',
    })
  })

  it('handles single quotes', () => {
    const src = "SECRET='my-secret'"
    const parsed = parseEnv(src)
    expect(parsed).toEqual({ SECRET: 'my-secret' })
  })

  it('handles double quotes and expands newlines', () => {
    const src = 'PRIVATE_KEY="line1\\nline2"'
    const parsed = parseEnv(src)
    expect(parsed).toEqual({ PRIVATE_KEY: 'line1\nline2' })
  })
})

describe('loadEnv', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = createTempDir('env-test-')
    resetEnv()
    // clear the __EXIS_PROCESSED_ENV flag
    delete process.env.__EXIS_PROCESSED_ENV
  })

  afterEach(() => {
    cleanupTempDir(tmpDir)
    resetEnv()
  })

  it('loads .env file into process.env', () => {
    writeTempFile(tmpDir, '.env', 'TEST_ENV_VAR=123\nTEST_EXISTING=new')

    // Set existing
    process.env.TEST_EXISTING = 'old'

    loadEnv(tmpDir, 'development', true)

    expect(process.env.TEST_ENV_VAR).toBe('123')
    expect(process.env.TEST_EXISTING).toBe('old') // Should not overwrite existing process env
  })

  it('supports variable expansion via dotenv-expand', () => {
    writeTempFile(
      tmpDir,
      '.env',
      'HOST=localhost\nPORT=8080\nURL=http://${HOST}:${PORT}'
    )

    loadEnv(tmpDir, 'development', true)

    expect(process.env.URL).toBe('http://localhost:8080')
  })

  it('cascades files correctly (.env.local overrides .env)', () => {
    writeTempFile(tmpDir, '.env', 'OVERRIDE_ME=base\nKEEP_ME=kept')
    writeTempFile(tmpDir, '.env.local', 'OVERRIDE_ME=local_value')

    loadEnv(tmpDir, 'development', true)

    expect(process.env.OVERRIDE_ME).toBe('local_value')
    expect(process.env.KEEP_ME).toBe('kept')
  })

  it('supports mode specific files (.env.production overrides .env)', () => {
    writeTempFile(tmpDir, '.env', 'DB_NAME=dev_db')
    writeTempFile(tmpDir, '.env.production', 'DB_NAME=prod_db')

    loadEnv(tmpDir, 'production', true)

    expect(process.env.DB_NAME).toBe('prod_db')
  })

  it('never reads .env.development files in production mode', () => {
    writeTempFile(
      tmpDir,
      '.env.development',
      'B69_DATABASE_URL=postgres://localhost/dev'
    )
    writeTempFile(tmpDir, '.env.development.local', 'B69_LOCAL=dev-local')
    writeTempFile(tmpDir, '.env', 'B69_BASE=base')

    loadEnv(tmpDir, 'production', true)

    expect(process.env.B69_DATABASE_URL).toBe(undefined)
    expect(process.env.B69_LOCAL).toBe(undefined)
    expect(process.env.B69_BASE).toBe('base')
    delete process.env.B69_BASE
  })

  it('reads only the current mode files, and .env.local is skipped in test mode', () => {
    writeTempFile(tmpDir, '.env.test', 'B69_T=test')
    writeTempFile(tmpDir, '.env.development', 'B69_T=dev')
    writeTempFile(tmpDir, '.env.local', 'B69_L=local')

    const { loadedEnvFiles } = loadEnv(tmpDir, 'test', true)

    expect(process.env.B69_T).toBe('test')
    expect(process.env.B69_L).toBe(undefined)
    expect(loadedEnvFiles.map((f) => f.path)).toEqual(['.env.test'])
  })

  it('reads no env file when EXIS_NO_ENV_FILE is set', () => {
    writeTempFile(tmpDir, '.env', 'B69_NOFILE=from-file')
    process.env.EXIS_NO_ENV_FILE = '1'
    try {
      loadEnv(tmpDir, 'production', true)
      expect(process.env.B69_NOFILE).toBe(undefined)
    } finally {
      delete process.env.EXIS_NO_ENV_FILE
    }
  })

  it('keeps a variable set to an empty string over the .env file', () => {
    writeTempFile(tmpDir, '.env', 'B68_KEY=from-file\nB68_OTHER=other')
    process.env.B68_KEY = ''
    try {
      loadEnv(tmpDir, 'development', true)
      expect('B68_KEY' in process.env).toBe(true)
      expect(process.env.B68_KEY).toBe('')
      expect(process.env.B68_OTHER).toBe('other')
      // A reload (as `exisjs dev` does on each restart) keeps it too
      writeTempFile(tmpDir, '.env', 'B68_KEY=edited\nB68_OTHER=edited')
      loadEnv(tmpDir, 'development', true)
      expect(process.env.B68_KEY).toBe('')
      expect(process.env.B68_OTHER).toBe('edited')
    } finally {
      delete process.env.B68_KEY
      delete process.env.B68_OTHER
    }
  })

  it('keeps an empty value passed by a parent process', () => {
    writeTempFile(tmpDir, '.env', 'B68_CHILD=from-file')
    const script = path.join(tmpDir, 'probe.cjs')
    writeTempFile(
      tmpDir,
      'probe.cjs',
      `const { loadEnv } = require(${JSON.stringify(
        path.resolve(__dirname, '../dist/config/env.js')
      )})
loadEnv(${JSON.stringify(tmpDir)}, 'development', true)
process.stdout.write(JSON.stringify(process.env.B68_CHILD))`
    )
    const dist = path.resolve(__dirname, '../dist/config/env.js')
    if (!fs.existsSync(dist)) return // needs a build
    const out = execFileSync(process.execPath, [script], {
      env: { ...process.env, B68_CHILD: '' },
      encoding: 'utf8',
    })
    expect(out).toBe('""')
  })
})
