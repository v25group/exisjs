import net from 'node:net'
import { App } from '../src/server/app'
import { defineApp } from '../src/server/define'
import { DatabaseManager, registerDatabase } from '../src/database'
import { cron } from '../src/cron/manager'
import { mountCronJobsFromEntries } from '../src/router/scanner/cron-mounter'
import { describe, expect, it } from '../src/testing'
import { createTempDir } from './helpers'

/** Runs `fn` with these environment variables, restoring the old values after. */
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

function captureConsole() {
  const lines: string[] = []
  const original = console.log
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  }
  return { lines, restore: () => (console.log = original) }
}

describe('onReady runs after the databases connect (B61)', () => {
  it('orders onStart, connect, onReady', async () => {
    DatabaseManager.clear()
    const order: string[] = []
    let connected = false
    const app = await defineApp({
      env: 'test',
      logger: false,
      onStart() {
        order.push('onStart')
        registerDatabase({
          name: 'db',
          connect: async () => {
            await new Promise((r) => setTimeout(r, 20))
            connected = true
            order.push('connect')
          },
          disconnect: () => {},
        })
      },
      onReady() {
        order.push(`onReady (connected: ${connected})`)
      },
    }).boot()
    expect(order).toEqual(['onStart', 'connect', 'onReady (connected: true)'])
    await app.close(100)
    DatabaseManager.clear()
  })

  it("doesn't run onReady when a required database fails", async () => {
    DatabaseManager.clear()
    let ready = false
    const definition = defineApp({
      env: 'test',
      logger: false,
      onStart() {
        registerDatabase({
          name: 'db',
          connect: () => {
            throw new Error('connect ECONNREFUSED 127.0.0.1:27017')
          },
          disconnect: () => {},
        })
      },
      onReady() {
        ready = true
      },
    })
    await expect(definition.boot()).rejects.toThrow(/Failed to connect/)
    expect(ready).toBe(false)
    DatabaseManager.clear()
  })
})

describe('the start banner (B60)', () => {
  it('says ready only once the port is bound, with the bound port', async () => {
    await withEnv(
      { __EXIS_CLI: '1', __EXIS_TEST: undefined, __EXIS_IS_RESTART: undefined },
      async () => {
        const out = captureConsole()
        const app = new App({
          env: 'production',
          logger: false,
          server: 'node',
        })
        try {
          await app.create(createTempDir('exis-banner-'))
          expect(out.lines.join('\n')).not.toMatch(/ready in/)

          await new Promise<void>((resolve) =>
            app.listen({ port: 0, host: '127.0.0.1' }, resolve)
          )
          const port = (
            app.bootstrapper.getServer().address() as net.AddressInfo
          ).port
          const text = out.lines.join('\n')
          expect(text).toMatch(/ready in/)
          expect(text).toContain(`:${port}/`)
        } finally {
          out.restore()
          await app.close(100)
        }
      }
    )
  })

  it('a reload says only "restarted in"', async () => {
    await withEnv(
      { __EXIS_CLI: '1', __EXIS_TEST: undefined, __EXIS_IS_RESTART: '1' },
      async () => {
        const out = captureConsole()
        const app = new App({
          env: 'production',
          logger: false,
          server: 'node',
        })
        try {
          await app.create(createTempDir('exis-banner-'))
          await new Promise<void>((resolve) =>
            app.listen({ port: 0, host: '127.0.0.1' }, resolve)
          )
          const text = out.lines.join('\n')
          expect(text).toMatch(/restarted in \d+ ms/)
          expect(text).not.toMatch(/Local:|ready in/)
        } finally {
          out.restore()
          await app.close(100)
        }
      }
    )
  })
})

describe('exisjs dev keeps one port (B65)', () => {
  it("the app process doesn't move to another port on its own", async () => {
    const blocker = net.createServer()
    await new Promise<void>((r) => blocker.listen(0, '0.0.0.0', r))
    const taken = (blocker.address() as net.AddressInfo).port
    try {
      // Under `exisjs dev` the CLI chose the port; the app must use it as given
      const underCli = await withEnv({ __EXIS_DEV_SERVER: '1' }, async () => {
        const app = new App({ env: 'development', logger: false, port: taken })
        await app.create(createTempDir('exis-port-'))
        return app.options.port
      })
      expect(underCli).toBe(taken)

      // Run directly in development, it still finds a free port
      const direct = await withEnv(
        { __EXIS_DEV_SERVER: undefined },
        async () => {
          const app = new App({
            env: 'development',
            logger: false,
            port: taken,
          })
          await app.create(createTempDir('exis-port-'))
          return app.options.port
        }
      )
      expect(direct).not.toBe(taken)
    } finally {
      blocker.close()
    }
  })
})

describe('cron jobs on a reload', () => {
  function mount(restart: boolean) {
    const app = new App({ env: 'test', logger: false })
    const info: string[] = []
    const debug: string[] = []
    ;(app as any).log = {
      ...app.log,
      info: (m: string) => info.push(m),
      debug: (m: string) => debug.push(m),
      warn: () => {},
      error: () => {},
    }
    return withEnv(
      { __EXIS_IS_RESTART: restart ? '1' : undefined },
      async () => {
        mountCronJobsFromEntries(
          [
            {
              filePath: 'src/http/cron.ts',
              module: { default: cron('0 0 * * *', () => {}) },
            },
          ],
          app
        )
        return { info, debug }
      }
    )
  }

  it('lists the jobs when the server starts, not again on each reload', async () => {
    const first = await mount(false)
    expect(first.info.join('\n')).toMatch(/Mounted cron "cron"/)
    const reload = await mount(true)
    expect(reload.info).toEqual([])
    expect(reload.debug).toEqual([])
  })
})
