// B69: `exisjs start --no-env-file` reads no .env file
import { startBuiltServer } from '../src/lib/start-command'
import { describe, it, expect, afterEach } from '../src/testing'

describe('startBuiltServer env files', () => {
  const saved = {
    NODE_ENV: process.env.NODE_ENV,
    EXIS_NO_ENV_FILE: process.env.EXIS_NO_ENV_FILE,
  }
  afterEach(() => {
    process.env.NODE_ENV = saved.NODE_ENV
    if (saved.EXIS_NO_ENV_FILE === undefined)
      delete process.env.EXIS_NO_ENV_FILE
    else process.env.EXIS_NO_ENV_FILE = saved.EXIS_NO_ENV_FILE
  })

  it('sets EXIS_NO_ENV_FILE for envFile: false', async () => {
    delete process.env.EXIS_NO_ENV_FILE
    await startBuiltServer(
      { envFile: false, entry: __filename },
      async () => {}
    )
    expect(process.env.EXIS_NO_ENV_FILE).toBe('1')
  })

  it('leaves env files on by default', async () => {
    delete process.env.EXIS_NO_ENV_FILE
    await startBuiltServer({ entry: __filename }, async () => {})
    expect(process.env.EXIS_NO_ENV_FILE).toBe(undefined)
  })
})
