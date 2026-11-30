// B72: safeParse() and safeParseAsync() take the same options as parse().
// G15: `blankStrings: 'keep' | 'null' | 'omit'` decides what a blank string
// in an optional or nullable field of a JSON body becomes.
import { App } from '../src/server/app'
import { controller, route } from '../src/router/index'
import { tex } from '../src/validator/index'
import type { TexEngine } from '../src/validator/engine'
import { Body, Controller, Post } from '../src/decorators/index'
import { createTestApp } from '../src/testing/client'
import { describe, expect, it } from '../src/testing'

const fields = () => ({
  required: tex.string(),
  optional: tex.string().optional(),
  nullable: tex.string().nullable(),
  both: tex.string().optional().nullable(),
  email: tex.email().optional(),
  tags: tex.array(tex.string()).optional(),
  nested: tex
    .object({
      note: tex.string().optional().nullable(),
      plain: tex.string().optional(),
      deep: tex.object({ memo: tex.string().optional().nullable() }).optional(),
    })
    .optional(),
  items: tex
    .array(tex.object({ label: tex.string().optional().nullable() }))
    .optional(),
})

// A schema with a `__proto__` field is validated by the interpreted path
// instead of generated code
function interpretedFields() {
  const f: Record<string, any> = fields()
  Object.defineProperty(f, '__proto__', {
    value: tex.string().optional(),
    enumerable: true,
    configurable: true,
    writable: true,
  })
  return f
}

const blank = {
  required: 'r',
  optional: '  ',
  nullable: '',
  both: ' ',
  email: '',
  tags: ['', 'a'],
  nested: { note: '', plain: '', deep: { memo: ' ' } },
  items: [{ label: '' }],
}

const engines: [string, () => TexEngine<any>][] = [
  ['generated', () => tex.object(fields())],
  ['interpreted', () => tex.object(interpretedFields())],
]

describe('safeParse and safeParseAsync take options (B72)', () => {
  it('passes the options through on every engine type', async () => {
    const engine = tex.object({ note: tex.string().optional() })
    const kept = { keepBlankStrings: true }
    expect(engine.safeParse({ note: '' }).data).toEqual({})
    expect(engine.safeParse({ note: '' }, kept).data).toEqual({ note: '' })
    expect((await engine.safeParseAsync({ note: '' }, kept)).data).toEqual({
      note: '',
    })
    expect(await engine.parseAsync({ note: '' }, kept)).toEqual({ note: '' })
    expect(await engine.parseAsync({ note: '' })).toEqual({})

    const transformed = engine.transform((v) => ({ ...v, t: 1 }))
    expect(transformed.safeParse({ note: '' }, kept).data).toEqual({
      note: '',
      t: 1,
    })
    expect((await transformed.safeParseAsync({ note: '' }, kept)).data).toEqual(
      { note: '', t: 1 }
    )
    expect(await transformed.parseAsync({ note: '' }, kept)).toEqual({
      note: '',
      t: 1,
    })
    expect(transformed.safeParse({ note: '' }).data).toEqual({ t: 1 })

    const union = tex.discriminatedUnion('kind', [
      tex.object({ kind: tex.literal('a'), note: tex.string().optional() }),
      tex.object({ kind: tex.literal('b') }),
    ])
    const input = { kind: 'a', note: '' }
    expect(union.safeParse(input).data).toEqual({ kind: 'a' })
    expect(union.safeParse(input, kept).data).toEqual(input)
    expect((await union.safeParseAsync(input, kept)).data).toEqual(input)
    expect(await union.parseAsync(input, kept)).toEqual(input)
    expect(await union.parseAsync(input)).toEqual({ kind: 'a' })
  })

  it('still returns the errors, and restores the setting afterwards', () => {
    const engine = tex.object({ a: tex.string() })
    const bad = engine.safeParse({}, { blankStrings: 'null' })
    expect(bad.success).toBe(false)
    expect(engine.safeParse({ a: 'x' }).success).toBe(true)
    const opt = tex.object({ note: tex.string().optional() })
    opt.safeParse({}, { blankStrings: 'keep' })
    expect(opt.safeParse({ note: '' }).data).toEqual({})
  })
})

describe('blankStrings option of parse() (G15)', () => {
  for (const [name, make] of engines) {
    describe(`${name} validator`, () => {
      it("'keep' leaves every blank string as sent", () => {
        const out: any = make().parse(
          { ...blank, email: undefined },
          { blankStrings: 'keep' }
        )
        expect(out.optional).toBe('  ')
        expect(out.nullable).toBe('')
        expect(out.both).toBe(' ')
        expect(out.nested.note).toBe('')
        expect(out.tags).toEqual(['', 'a'])
      })

      it("'omit' leaves blank fields out, at every depth", () => {
        const out: any = make().parse(blank, { blankStrings: 'omit' })
        expect(out.required).toBe('r')
        expect('optional' in out).toBe(false)
        // Required but nullable: still null, as a blank form field is
        expect(out.nullable).toBe(null)
        expect('both' in out).toBe(false)
        expect('email' in out).toBe(false)
        expect('note' in out.nested).toBe(false)
        expect('plain' in out.nested).toBe(false)
        expect('memo' in out.nested.deep).toBe(false)
        // Array items are not changed
        expect(out.tags).toEqual(['', 'a'])
        expect(out.items).toEqual([{}])
      })

      it("'null' makes nullable fields null and leaves other blanks out", () => {
        const out: any = make().parse(blank, { blankStrings: 'null' })
        expect(out.required).toBe('r')
        expect('optional' in out).toBe(false)
        expect(out.nullable).toBe(null)
        expect(out.both).toBe(null)
        // A blank optional email no longer fails as an invalid address
        expect('email' in out).toBe(false)
        expect(out.nested.note).toBe(null)
        expect('plain' in out.nested).toBe(false)
        expect(out.nested.deep.memo).toBe(null)
        expect(out.tags).toEqual(['', 'a'])
        expect(out.items).toEqual([{ label: null }])
      })

      it('never changes a required field', () => {
        const res = make().safeParse(
          { ...blank, required: '' },
          { blankStrings: 'null' }
        )
        // `tex.string()` accepts "": a required field keeps what was sent
        expect((res.data as any).required).toBe('')
        const r = tex.object({ n: tex.string({ min: 1 }) })
        expect(r.safeParse({ n: '' }, { blankStrings: 'null' }).success).toBe(
          false
        )
      })

      it('wins over keepBlankStrings and lasts for one call', () => {
        const engine = make()
        const out: any = engine.parse(blank, {
          keepBlankStrings: true,
          blankStrings: 'null',
        })
        expect(out.both).toBe(null)
        const after: any = engine.parse(blank)
        expect('both' in after).toBe(false)
      })
    })
  }
})

describe('blankStrings on JSON request bodies (G15)', () => {
  const body = { name: 'a', note: '', label: ' ', both: '' }
  const shape = {
    name: tex.string(),
    note: tex.string().optional(),
    label: tex.string().nullable(),
    both: tex.string().optional().nullable(),
  }

  function build(
    config: Record<string, unknown>,
    routeOption?: 'keep' | 'null' | 'omit'
  ) {
    const a = new App({
      env: 'production',
      logger: false,
      server: 'node',
      ...config,
    }) as any
    const router = a.routeScanner.compileFunctionalController(
      controller({
        save: route.post('/save', {
          public: true,
          body: shape,
          ...(routeOption ? { blankStrings: routeOption } : {}),
          handle: ({ body }: any) => ({ body }),
        }),
      })
    )
    a.routeScanner.mountRouteWithSource('/', router, 'src/http/route.ts')
    return createTestApp(a)
  }

  it("defaults to 'keep'", async () => {
    const res = await build({}).post('/save').send(body)
    expect(res.body.body).toEqual(body)
  })

  it('applies validation.blankStrings from the config', async () => {
    const nulled = await build({ validation: { blankStrings: 'null' } })
      .post('/save')
      .send(body)
    expect(nulled.status).toBe(200)
    expect(nulled.body.body).toEqual({ name: 'a', label: null, both: null })
    const omitted = await build({ validation: { blankStrings: 'omit' } })
      .post('/save')
      .send(body)
    expect(omitted.body.body).toEqual({ name: 'a', label: null })
  })

  it('lets a route override the config, both ways', async () => {
    const routeWins = await build(
      { validation: { blankStrings: 'keep' } },
      'null'
    )
      .post('/save')
      .send(body)
    expect(routeWins.body.body).toEqual({ name: 'a', label: null, both: null })
    const routeKeeps = await build(
      { validation: { blankStrings: 'null' } },
      'keep'
    )
      .post('/save')
      .send(body)
    expect(routeKeeps.body.body).toEqual(body)
  })

  it('leaves forms treating a blank field as left out', async () => {
    const res = await build({ validation: { blankStrings: 'keep' } })
      .post('/save')
      .set('content-type', 'application/x-www-form-urlencoded')
      .send('name=a&note=&label=&both=')
    expect(res.body.body).toEqual({ name: 'a', label: null })
  })

  it('works on a class route', async () => {
    const app = new App({
      env: 'production',
      logger: false,
      server: 'node',
    })

    @Controller('/c')
    class Notes {
      @Post('/', {
        body: tex.object(shape),
        blankStrings: 'null',
      })
      async save(body: any) {
        return { body }
      }
    }
    Body()(Notes.prototype, 'save', 0)
    app.registerControllers([Notes])
    const res = await app.inject({ method: 'POST', url: '/c', payload: body })
    expect(res.status).toBe(200)
    expect(res.body.body).toEqual({ name: 'a', label: null, both: null })
  })
})
