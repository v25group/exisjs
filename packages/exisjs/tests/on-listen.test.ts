// B67 (docs/REPORT.md): onListen(app, address) runs after the port is bound
// and after the startup banner
import { App } from '../src/server/app'
import { resolveAppFromModule } from '../src/server/resolve-app'
import { defineApp } from '../src/server/define'
import { Server } from '../src/decorators/core'
import { describe, expect, it } from '../src/testing'
import { createTempDir } from './helpers'

async function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const before: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function capture() {
  const lines: string[] = []
  const log = console.log
  const error = console.error
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => lines.push(a.map(String).join(' '))
  return {
    lines,
    restore: () => {
      console.log = log
      console.error = error
    },
  }
}

const CLI = {
  __EXIS_CLI: '1',
  __EXIS_TEST: undefined,
  __EXIS_IS_RESTART: undefined,
}

describe('onListen hook (B67)', () => {
  it('runs after the banner, with the bound address', async () => {
    await withEnv(CLI, async () => {
      const out = capture()
      const app = new App({ env: 'production', logger: false, server: 'node' })
      let seen: { port: number; host: string } | undefined
      let handed: unknown
      app.onListenHook = (a, address) => {
        handed = a
        seen = address
        console.log('APP-LINE')
      }
      try {
        await app.create(createTempDir('exis-listen-'))
        await new Promise<void>((resolve) => {
          app.listen({ port: 0, host: '127.0.0.1' })
          const poll = setInterval(() => {
            if (seen) {
              clearInterval(poll)
              resolve()
            }
          }, 5)
        })
        const text = out.lines.join('\n')
        expect(text.indexOf('ready in')).toBeGreaterThan(-1)
        expect(text.indexOf('APP-LINE')).toBeGreaterThan(
          text.indexOf('ready in')
        )
        expect(handed).toBe(app)
        expect(seen!.port).toBeGreaterThan(0)
        expect(seen!.host).toBe('127.0.0.1')
      } finally {
        out.restore()
        await app.close(100)
      }
    })
  })

  it('logs an error thrown by the hook and keeps serving', async () => {
    await withEnv(CLI, async () => {
      const out = capture()
      const app = new App({ env: 'development', logger: false, server: 'node' })
      let ran = false
      app.onListenHook = () => {
        ran = true
        throw new Error('jobs failed to start')
      }
      try {
        await app.create(createTempDir('exis-listen-'))
        app.listen({ port: 0, host: '127.0.0.1' })
        for (
          let i = 0;
          i < 200 && !out.lines.join('').includes('jobs failed');
          i++
        )
          await new Promise((r) => setTimeout(r, 5))
        const text = out.lines.join('\n')
        expect(ran).toBe(true)
        expect(text).toContain('onListen failed')
        expect(text).toContain('jobs failed to start')
        // Still listening
        expect(app.bootstrapper.getServer().listening).toBe(true)
      } finally {
        out.restore()
        await app.close(100)
      }
    })
  })

  it('reads onListen from exis({...}) and from an @Server class', async () => {
    const calls: string[] = []
    const fn = await resolveAppFromModule({
      default: defineApp({ onListen: () => void calls.push('functional') }),
    })
    expect(typeof fn!.onListenHook).toBe('function')
    await fn!.onListenHook!(fn!, { port: 1, host: 'h' })

    @Server({})
    class Api {
      onListen(app: App, address: { port: number }) {
        calls.push(`class ${address.port} ${app === instance}`)
      }
    }
    const instance = (await resolveAppFromModule({ default: Api }))!
    await instance.onListenHook!(instance, { port: 7, host: 'h' })
    expect(calls).toEqual(['functional', 'class 7 true'])
  })
})
