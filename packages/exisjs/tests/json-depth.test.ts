// A JSON body nested deeper than `jsonDepthLimit` (default 100) is refused
// with 400 JSON_TOO_DEEP before it is parsed. V8's JSON.parse accepts any
// depth, but a 400 KB body nested 200,000 levels deep overflowed the stack in
// the prototype strip, and would in mongoSanitize(), the validator or an
// app's own deep clone.
import { App } from '../src/server/app'
import { controller, route } from '../src/router/index'
import { tex } from '../src/validator/index'
import { defaultConfig, mergeConfig } from '../src/config/config'
import {
  DEFAULT_JSON_DEPTH_LIMIT,
  exceedsJsonDepth,
  JsonDepthError,
  secureJsonParse,
} from '../src/server/helpers/json'
import { mongoSanitize } from '../src/middleware/security'
import { createTestApp } from '../src/testing/client'
import { describe, expect, it } from '../src/testing'

const arrays = (depth: number, inner = '1') =>
  '['.repeat(depth) + inner + ']'.repeat(depth)
const objects = (depth: number) =>
  '{"a":'.repeat(depth) + '1' + '}'.repeat(depth)

function build(
  config: Record<string, unknown> = {},
  withSchema = true,
  use: any[] = []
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
        ...(withSchema
          ? { body: tex.object({ a: tex.any().optional() }) }
          : {}),
        handle: () => ({ ok: true }),
      }),
    })
  )
  for (const mw of use) a.use(mw)
  a.routeScanner.mountRouteWithSource('/', router, 'src/http/route.ts')
  return createTestApp(a)
}

const post = async (t: ReturnType<typeof build>, text: string): Promise<any> =>
  await t
    .post('/save')
    .set('content-type', 'application/json')
    .send(text as any)

describe('exceedsJsonDepth', () => {
  it('allows exactly the limit and refuses one more level', () => {
    expect(exceedsJsonDepth(arrays(10), 10)).toBe(false)
    expect(exceedsJsonDepth(arrays(11), 10)).toBe(true)
    expect(exceedsJsonDepth(objects(10), 10)).toBe(false)
    expect(exceedsJsonDepth(objects(11), 10)).toBe(true)
  })

  it('counts nesting, not the number of brackets', () => {
    const wide = '[' + Array.from({ length: 500 }, () => '[1]').join(',') + ']'
    expect(exceedsJsonDepth(wide, 10)).toBe(false)
  })

  it('ignores brackets inside strings, including after escaped quotes', () => {
    const inString = JSON.stringify({ s: '['.repeat(500) })
    expect(exceedsJsonDepth(inString, 10)).toBe(false)
    const escaped = JSON.stringify({ s: '\\"' + '{'.repeat(500) + '\\' })
    expect(exceedsJsonDepth(escaped, 10)).toBe(false)
    // An escaped quote doesn't end the string; the brackets after the real
    // closing quote do count
    const after = '[' + JSON.stringify('a\\"b') + ',' + arrays(11) + ']'
    expect(exceedsJsonDepth(after, 10)).toBe(true)
  })

  it('leaves an unterminated string to JSON.parse', () => {
    expect(exceedsJsonDepth('["' + '['.repeat(500), 10)).toBe(false)
  })
})

describe('secureJsonParse depth', () => {
  it('throws JsonDepthError past the default limit', () => {
    expect(DEFAULT_JSON_DEPTH_LIMIT).toBe(100)
    expect(() => secureJsonParse(arrays(101))).toThrow(JsonDepthError)
    expect(secureJsonParse<any>(arrays(100))).toBeDefined()
  })

  it('takes false to turn the check off', () => {
    expect(secureJsonParse<any>(arrays(5000), false)).toBeDefined()
  })
})

describe('JSON bodies nested too deeply', () => {
  it('answers 400 JSON_TOO_DEEP, with or without a schema', async () => {
    for (const withSchema of [true, false]) {
      const t = build({}, withSchema)
      for (const text of [
        '{"a":' + arrays(200_000) + '}',
        '{"a":' + arrays(200_000, '"\\u0041"') + '}',
        '{"a":' + objects(50_000) + '}',
      ]) {
        const res = await post(t, text)
        expect(res.status).toBe(400)
        expect(res.body.error.code).toBe('JSON_TOO_DEEP')
      }
    }
  })

  it('accepts a body at the limit', async () => {
    const res = await post(build(), '{"a":' + arrays(99) + '}')
    expect(res.status).toBe(200)
  })

  it('takes a custom limit', async () => {
    const t = build({ jsonDepthLimit: 5 })
    expect((await post(t, '{"a":' + arrays(4) + '}')).status).toBe(200)
    const res = await post(t, '{"a":' + arrays(5) + '}')
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('JSON_TOO_DEEP')
  })

  it('with the check off, still answers 400 instead of crashing', async () => {
    const t = build({ jsonDepthLimit: false })
    expect((await post(t, '{"a":' + arrays(200_000) + '}')).status).toBe(200)
    const res = await post(t, '{"a":' + arrays(200_000, '"\\u0041"') + '}')
    expect(res.status).toBe(400)
  })

  it('never reaches the recursive walk in mongoSanitize()', async () => {
    for (const withSchema of [true, false]) {
      const t = build({}, withSchema, [mongoSanitize()])
      const res = await post(t, '{"a":' + objects(50_000) + '}')
      expect(res.status).toBe(400)
    }
  })
})

describe('jsonDepthLimit config', () => {
  it('refuses values that would silently do nothing', () => {
    for (const bad of [0, -1, 1.5, '10', Infinity, NaN, true]) {
      expect(() =>
        mergeConfig(defaultConfig, { jsonDepthLimit: bad as any })
      ).toThrow('jsonDepthLimit')
    }
  })

  it('accepts a whole number or false', () => {
    expect(
      mergeConfig(defaultConfig, { jsonDepthLimit: 32 }).jsonDepthLimit
    ).toBe(32)
    expect(
      mergeConfig(defaultConfig, { jsonDepthLimit: false }).jsonDepthLimit
    ).toBe(false)
    expect(mergeConfig(defaultConfig, {}).jsonDepthLimit).toBe(100)
  })
})
