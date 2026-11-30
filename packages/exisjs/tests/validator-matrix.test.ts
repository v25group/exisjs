// S9 (0.11.0): optional, nullable and nullish must mean the same thing in
// every place a schema can sit. Generated over container x modifier x input
// (x field kind and modifier form), against docs/content/validation.mdx:
//
//   none      missing -> error   null -> error   valid -> ok   invalid -> error
//   optional  missing -> ok      null -> ok, key dropped (object field);
//                                null -> error (array item)
//   nullable  missing -> error   null -> ok
//   nullish   missing -> ok      null -> ok
//
// `.partial()` makes every field optional ("All fields become optional"),
// so after it: none -> optional, nullable -> nullish.
import { describe, it, expect } from '../src/testing'
import { tex } from '../src/validator'
import { compileSchema as generated } from '../src/validator/compile'
import { compileSchema as interpreted } from '../src/validator/rules'

type Modifier = 'none' | 'optional' | 'nullable' | 'nullish'
type Input = 'missing' | 'null' | 'valid' | 'invalid'
type Container = 'object field' | 'array item' | 'extend' | 'merge' | 'partial'
type Kind = 'string' | 'object'
type Form = 'method' | 'option'

const MODIFIERS: Modifier[] = ['none', 'optional', 'nullable', 'nullish']
const INPUTS: Input[] = ['missing', 'null', 'valid', 'invalid']
const CONTAINERS: Container[] = [
  'object field',
  'array item',
  'extend',
  'merge',
  'partial',
]
const KINDS: Kind[] = ['string', 'object']
const FORMS: Form[] = ['method', 'option']

/** The field schema with its modifier */
function field(kind: Kind, modifier: Modifier, form: Form): any {
  const opts = modifier === 'none' ? {} : { [modifier]: true }
  if (form === 'option') {
    return kind === 'string'
      ? tex.string(opts as any)
      : tex.object({ a: tex.string() }, opts as any)
  }
  const base: any =
    kind === 'string' ? tex.string() : tex.object({ a: tex.string() })
  return modifier === 'none' ? base : base[modifier]()
}

function value(kind: Kind, input: Input): unknown {
  switch (input) {
    case 'missing':
      return undefined
    case 'null':
      return null
    case 'valid':
      return kind === 'string' ? 'abc' : { a: 'abc' }
    case 'invalid':
      return kind === 'string' ? 42 : { a: 42 }
  }
}

/** The schema under test and the data to parse, `f` holding the field */
function build(
  container: Container,
  kind: Kind,
  modifier: Modifier,
  form: Form,
  input: Input
): { schema: any; data: any } {
  const f = field(kind, modifier, form)
  const v = value(kind, input)
  const data = input === 'missing' ? { other: 'x' } : { other: 'x', f: v }
  switch (container) {
    case 'object field':
      return { schema: tex.object({ other: tex.string(), f }), data }
    case 'array item':
      // An array item can't be left out; a hole reads as `undefined`
      return {
        schema: tex.object({ other: tex.string(), f: tex.array(f) }),
        data: { other: 'x', f: [v] },
      }
    case 'extend':
      return {
        schema: tex.object({ other: tex.string() }).extend({ f }),
        data,
      }
    case 'merge':
      return {
        schema: tex.object({ other: tex.string() }).merge(tex.object({ f })),
        data,
      }
    case 'partial':
      return {
        schema: tex.object({ other: tex.string(), f }).partial(),
        data,
      }
  }
}

/** Whether the documented behaviour accepts the input */
function accepts(container: Container, modifier: Modifier, input: Input) {
  if (input === 'null' && dropsNull(container, modifier)) return true
  let m = modifier
  if (container === 'partial') {
    m = m === 'none' ? 'optional' : m === 'nullable' ? 'nullish' : m
  }
  switch (input) {
    case 'valid':
      return true
    case 'invalid':
      return false
    case 'missing':
      return m === 'optional' || m === 'nullish'
    case 'null':
      return m === 'nullable' || m === 'nullish'
  }
}

/**
 * In an object, an optional (not nullable) field treats `null` as not sent:
 * the key is dropped. An array item can't be left out, so `null` is a value
 * there and is rejected unless the item is nullable or nullish.
 */
function dropsNull(container: Container, modifier: Modifier): boolean {
  if (container === 'array item') return false
  return (
    modifier === 'optional' || (container === 'partial' && modifier === 'none')
  )
}

describe('validator matrix: container x modifier x input', () => {
  for (const container of CONTAINERS) {
    for (const kind of KINDS) {
      for (const form of FORMS) {
        for (const modifier of MODIFIERS) {
          for (const input of INPUTS) {
            const ok = accepts(container, modifier, input)
            const name = `${container}, ${kind} ${modifier === 'none' ? 'required' : modifier} (${form}), ${input} -> ${ok ? 'accepted' : 'rejected'}`
            it(name, () => {
              const { schema, data } = build(
                container,
                kind,
                modifier,
                form,
                input
              )
              const result = schema.safeParse(data)
              expect(result.success).toBe(ok)
              if (!ok) return
              const out =
                container === 'array item' ? result.data.f[0] : result.data.f
              if (
                input === 'missing' ||
                (input === 'null' && dropsNull(container, modifier))
              )
                expect(out).toBe(undefined)
              else expect(out).toEqual(value(kind, input))
              if (
                container !== 'array item' &&
                (input === 'missing' ||
                  (input === 'null' && dropsNull(container, modifier)))
              ) {
                // Left out (or null, which counts as left out) stays left out: no `f: undefined` key appears
                expect('f' in result.data).toBe(false)
              }
            })
          }
        }
      }
    }
  }
})

describe('validator matrix: both validators agree on array holes', () => {
  for (const modifier of MODIFIERS) {
    it(`array of ${modifier} strings with an undefined item`, () => {
      const f = field('string', modifier, 'method')
      const schema = tex.object({ list: tex.array(f) }).getCompiledSchema()
      const run = (fn: (d: any) => any) => {
        try {
          return { ok: true, out: fn({ list: ['a', undefined] }) }
        } catch {
          return { ok: false }
        }
      }
      const a = run(generated(schema, false))
      const b = run(interpreted(schema, false))
      expect(a).toEqual(b)
      expect(a.ok).toBe(modifier === 'optional' || modifier === 'nullish')
    })
  }
})

describe('validator matrix: generated and interpreted validators agree', () => {
  for (const container of CONTAINERS) {
    for (const kind of KINDS) {
      for (const modifier of MODIFIERS) {
        for (const input of INPUTS) {
          it(`${container}, ${kind} ${modifier}, ${input}`, () => {
            const { schema, data } = build(
              container,
              kind,
              modifier,
              'method',
              input
            )
            const compiled = schema.getCompiledSchema()
            const run = (fn: (d: any) => any) => {
              try {
                const out = fn(structuredClone(data))
                return { ok: true, out, keys: Object.keys(out) }
              } catch {
                return { ok: false }
              }
            }
            const a = run(generated(compiled, false))
            const b = run(interpreted(compiled, false))
            expect(a).toEqual(b)
            expect(a.ok).toBe(accepts(container, modifier, input))
          })
        }
      }
    }
  }

  it('a default applies when an optional field is null', () => {
    const engine: any = tex.object({
      other: tex.string(),
      f: tex.string().optional().default('d'),
    })
    const compiled = engine.getCompiledSchema()
    const raw = engine.rawSchema
    for (const fn of [
      generated(compiled, false, raw),
      interpreted(compiled, false, raw),
    ]) {
      expect(fn({ other: 'x', f: null }).f).toEqual('d')
      expect(fn({ other: 'x' }).f).toEqual('d')
    }
  })
})
