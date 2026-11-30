// G16: a public way to tell an `exisjs dev` reload from a first start
import { isDevReload } from '../src/index'
import { describe, expect, it } from '../src/testing'

function withEnv(vars: Record<string, string | undefined>): () => void {
  const before: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  return () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

describe('isDevReload (G16)', () => {
  it('is false outside exisjs dev', () => {
    const restore = withEnv({
      __EXIS_DEV_SERVER: undefined,
      __EXIS_IS_RESTART: undefined,
    })
    expect(isDevReload()).toBe(false)
    restore()
  })

  it('is false on the first start of a dev session', () => {
    // The CLI passes an empty string for the first start
    const restore = withEnv({ __EXIS_DEV_SERVER: '1', __EXIS_IS_RESTART: '' })
    expect(isDevReload()).toBe(false)
    restore()
  })

  it('is true on a reload', () => {
    const restore = withEnv({ __EXIS_DEV_SERVER: '1', __EXIS_IS_RESTART: '1' })
    expect(isDevReload()).toBe(true)
    restore()
  })

  it('is false when only the internal flag is set, as in production', () => {
    const restore = withEnv({
      __EXIS_DEV_SERVER: undefined,
      __EXIS_IS_RESTART: '1',
    })
    expect(isDevReload()).toBe(false)
    restore()
  })
})
