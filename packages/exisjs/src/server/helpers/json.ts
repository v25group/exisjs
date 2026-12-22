// JSON body parsing with prototype-pollution protection.
//
// V8's JSON.parse is ~7x faster than round-tripping through the native
// binding (string -> serde Value -> JS object). JSON.parse never pollutes a
// prototype by itself: "__proto__" becomes an own property. The danger is a
// later merge (Object.assign, spread into defaults, deep merge) copying that
// key, so we drop "__proto__" and "constructor" keys the same way the native
// parser did. The full walk only runs when the raw text could contain either
// key; a \u escape could spell one out, so it also triggers the walk.

const SUSPECT = /__proto__|constructor|\\u/

/**
 * Default for `jsonDepthLimit`: MongoDB refuses documents nested deeper than
 * 100 levels, so no body an app can store needs more.
 */
export const DEFAULT_JSON_DEPTH_LIMIT = 100

/** A JSON body nested deeper than `jsonDepthLimit` allows. */
export class JsonDepthError extends Error {
  constructor(public readonly limit: number) {
    super(`JSON body is nested deeper than ${limit} levels`)
    this.name = 'JsonDepthError'
  }
}

function strip(value: any): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) strip(item)
    return
  }
  if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
    delete value.__proto__
  }
  if (Object.prototype.hasOwnProperty.call(value, 'constructor')) {
    delete value.constructor
  }
  for (const k in value) strip(value[k])
}

export function stripPrototype<T>(value: T): T {
  strip(value)
  return value
}

function hasMoreOpeners(text: string, limit: number): boolean {
  let n = 0
  for (let i = text.indexOf('['); i !== -1; i = text.indexOf('[', i + 1)) {
    if (++n > limit) return true
  }
  for (let i = text.indexOf('{'); i !== -1; i = text.indexOf('{', i + 1)) {
    if (++n > limit) return true
  }
  return false
}

/**
 * True when `text` opens more than `limit` arrays or objects inside each
 * other. Brackets inside strings don't count. V8's JSON.parse handles any
 * depth, but every recursive walk after it (our prototype strip, the
 * validator, sanitizers, an app's own deep clone) overflows the stack, so a
 * small body nested 100,000 levels deep must stop here.
 */
export function exceedsJsonDepth(text: string, limit: number): boolean {
  // Nesting past the limit needs more than `limit` opening brackets. Counting
  // them with indexOf is ~5x cheaper than the scan below, so a typical body
  // (a form, one record) never pays for the scan
  if (!hasMoreOpeners(text, limit)) return false
  const len = text.length
  let depth = 0
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    if (c === 34 /* " */) {
      // Jump to the closing quote, skipping escaped ones
      let end = text.indexOf('"', i + 1)
      while (end !== -1) {
        let backslashes = 0
        while (text.charCodeAt(end - 1 - backslashes) === 92) backslashes++
        if ((backslashes & 1) === 0) break
        end = text.indexOf('"', end + 1)
      }
      if (end === -1) return false // unterminated: JSON.parse rejects it
      i = end
    } else if (c === 91 /* [ */ || c === 123 /* { */) {
      if (++depth > limit) return true
    } else if (c === 93 /* ] */ || c === 125 /* } */) {
      depth--
    }
  }
  return false
}

/**
 * Parse a JSON body. `maxDepth` (default {@link DEFAULT_JSON_DEPTH_LIMIT})
 * throws a {@link JsonDepthError} for deeper nesting; `false` turns the check
 * off.
 */
export function secureJsonParse<T = unknown>(
  text: string,
  maxDepth: number | false = DEFAULT_JSON_DEPTH_LIMIT
): T {
  if (maxDepth !== false && exceedsJsonDepth(text, maxDepth)) {
    throw new JsonDepthError(maxDepth)
  }
  const value = JSON.parse(text)
  if (value !== null && typeof value === 'object' && SUSPECT.test(text)) {
    strip(value)
  }
  return value
}
