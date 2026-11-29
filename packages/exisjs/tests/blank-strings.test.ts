// W7: a blank string in an optional field became "left out" in JSON bodies
// too. An app that sent expectedUpdatedAt: "" ("I saw nothing") had it
// silently treated as "not sent", and overwrote without a version check.
// In JSON "" is a value; in a query string or a form a blank field is not.
import { App } from '../src/server/app'
import { controller, route } from '../src/router/index'
import { tex } from '../src/validator/index'
import { validate } from '../src/middleware/middleware'
import { createTestApp } from '../src/testing/client'
import { describe, expect, it } from '../src/testing'

const schema = {
  note: tex.string().optional(),
  label: tex.string().nullable(),
}

function app() {
  const a = new App({ env: 'production', logger: false, server: 'node' }) as any
  const router = a.routeScanner.compileFunctionalController(
    controller({
      body: route.post('/body', {
        public: true,
        body: schema,
        handle: ({ body }: any) => ({ body, hasNote: 'note' in body }),
      }),
      query: route.get('/query', {
        public: true,
        query: { note: tex.string().optional() },
        handle: ({ query }: any) => ({ hasNote: query.note !== undefined }),
      }),
    })
  )
  a.routeScanner.mountRouteWithSource('/', router, 'src/http/route.ts')
  return createTestApp(a)
}

describe('blank strings (W7)', () => {
  it('keeps "" in a JSON body as the value the client sent', async () => {
    const res = await app().post('/body').send({ note: '', label: '  ' })
    expect(res.status).toBe(200)
    expect(res.body.body).toEqual({ note: '', label: '  ' })
  })

  it('still treats a blank form field as left out', async () => {
    const res = await app()
      .post('/body')
      .set('content-type', 'application/x-www-form-urlencoded')
      .send('note=&label=')
    expect(res.status).toBe(200)
    expect(res.body.hasNote).toBe(false)
    expect(res.body.body.label).toBe(null)
  })

  it('still treats a blank query parameter as left out', async () => {
    const res = await app().get('/query?note=')
    expect(res.body.hasNote).toBe(false)
  })

  it('parse() keeps the old rule unless asked, on both validator paths', () => {
    const compiled = tex.object(schema)
    expect(compiled.parse({ note: '', label: '' })).toEqual({ label: null })
    expect(
      compiled.parse({ note: '', label: '' }, { keepBlankStrings: true })
    ).toEqual({ note: '', label: '' })
    // The option lasts for that one call only
    expect(compiled.parse({ note: '', label: 'x' })).toEqual({ label: 'x' })

    // __proto__ in a schema uses the interpreted path
    const interpreted = tex.object({
      note: tex.string().optional(),
      __proto__x: tex.string().optional(),
    })
    expect(interpreted.parse({ note: '' }, { keepBlankStrings: true })).toEqual(
      { note: '' }
    )
  })

  it('validate() keeps "" for JSON only', async () => {
    const mw = validate({ body: tex.object(schema) })
    const run = async (type: string) => {
      const req: any = {
        headers: { 'content-type': type },
        body: { note: '', label: '' },
      }
      await new Promise<void>((resolve, reject) =>
        mw(req, { status: () => ({ json: reject }) } as any, (e?: any) =>
          e ? reject(e) : resolve()
        )
      )
      return req.body
    }
    expect(await run('application/json')).toEqual({ note: '', label: '' })
    expect(await run('application/x-www-form-urlencoded')).toEqual({
      label: null,
    })
  })
})
