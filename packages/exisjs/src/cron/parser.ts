const MONTH_NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

const DAY_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

export interface ParsedCronPattern {
  hasSeconds: boolean
  seconds: Set<number>
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  /**
   * The day-of-month field was written starting with `*` (or `?`). When
   * both day fields are restricted, a day matches if EITHER one matches,
   * as in crontab(5). Left out, it is worked out from the set.
   */
  daysOfMonthStar?: boolean
  /** The day-of-week field was written starting with `*` (or `?`). */
  daysOfWeekStar?: boolean
}

/**
 * Parses a single cron field expression (e.g. `*`, `1,2,5`, `10-20`,
 * `* /5`, `1-9/2`). With `weekday`, 7 is accepted as Sunday anywhere
 * (single values, ranges, steps) and folded to 0 after expansion.
 */
function parseField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  weekday = false
): Set<number> {
  const str = field.trim().toLowerCase()
  const hi = weekday ? 7 : max
  const expanded = new Set<number>()

  if (!str) return expanded

  const isName = (tok: string): boolean =>
    !!aliases && Object.prototype.hasOwnProperty.call(aliases, tok)

  const value = (tok: string, part: string): number => {
    if (isName(tok)) return aliases![tok]
    const v = /^\d+$/.test(tok) ? parseInt(tok, 10) : NaN
    if (isNaN(v) || v < min || v > hi) {
      throw new Error(`Invalid cron value: ${part} (expected ${min}-${hi})`)
    }
    return v
  }

  const range = (rangeStr: string, part: string): [number, number] => {
    const bounds = rangeStr.split('-')
    if (bounds.length !== 2) {
      throw new Error(`Invalid cron range: ${part} (min: ${min}, max: ${hi})`)
    }
    const s = value(bounds[0], part)
    let e = value(bounds[1], part)
    // `MON-SUN`: Sunday written as the end of a range means 7
    if (weekday && e === 0 && s > 0 && isName(bounds[1])) e = 7
    if (s > e) {
      throw new Error(`Invalid cron range: ${part} (min: ${min}, max: ${hi})`)
    }
    return [s, e]
  }

  for (const part of str.split(',')) {
    if (part === '*' || part === '?') {
      for (let i = min; i <= max; i++) expanded.add(i)
    } else if (part.includes('/')) {
      const [rangeStr, stepStr, extra] = part.split('/')
      const step = /^\d+$/.test(stepStr ?? '') ? parseInt(stepStr, 10) : NaN
      if (extra !== undefined || isNaN(step) || step <= 0) {
        throw new Error(`Invalid cron step: ${part}`)
      }

      let start = min
      let end = max
      if (rangeStr === '*' || rangeStr === '?') {
        // whole field (for weekdays 0-6, so 0 and 7 are not both counted)
      } else if (rangeStr.includes('-')) {
        ;[start, end] = range(rangeStr, part)
      } else {
        start = value(rangeStr, part)
        end = hi
      }

      for (let i = start; i <= end; i += step) expanded.add(i)
    } else if (part.includes('-')) {
      const [s, e] = range(part, part)
      for (let i = s; i <= e; i++) expanded.add(i)
    } else {
      expanded.add(value(part, part))
    }
  }

  if (!weekday) return expanded
  const result = new Set<number>()
  for (const v of expanded) result.add(v === 7 ? 0 : v)
  return result
}

/** crontab(5): a day field counts as unrestricted when it starts with `*`. */
function isStarField(field: string): boolean {
  const f = field.trim()
  return f.startsWith('*') || f.startsWith('?')
}

/**
 * Whether a local date matches the pattern's month and day fields. When
 * both day fields are restricted, either may match (crontab semantics);
 * when one is `*`, only the other applies.
 */
export function matchesCronDay(
  pattern: ParsedCronPattern,
  date: { month: number; day: number; dayOfWeek: number }
): boolean {
  if (!pattern.months.has(date.month)) return false
  const domStar = pattern.daysOfMonthStar ?? pattern.daysOfMonth.size >= 31
  const dowStar = pattern.daysOfWeekStar ?? pattern.daysOfWeek.size >= 7
  const domMatch = pattern.daysOfMonth.has(date.day)
  const dowMatch = pattern.daysOfWeek.has(date.dayOfWeek)
  if (domStar || dowStar) return domMatch && dowMatch
  return domMatch || dowMatch
}

/**
 * Parses a 5 or 6 field cron expression into a structured pattern object.
 */
export function parseCronExpression(expression: string): ParsedCronPattern {
  const trimmed = expression.trim()
  const exp = MACROS[trimmed] || trimmed
  const tokens = exp.split(/\s+/).filter(Boolean)

  if (tokens.length !== 5 && tokens.length !== 6) {
    throw new Error(
      `Invalid cron expression "${expression}". Expected 5 or 6 fields, received ${tokens.length}.`
    )
  }

  const hasSeconds = tokens.length === 6
  let secStr = '0'
  let minStr: string
  let hourStr: string
  let domStr: string
  let monthStr: string
  let dowStr: string

  if (hasSeconds) {
    ;[secStr, minStr, hourStr, domStr, monthStr, dowStr] = tokens
  } else {
    ;[minStr, hourStr, domStr, monthStr, dowStr] = tokens
  }

  return {
    hasSeconds,
    seconds: parseField(secStr, 0, 59),
    minutes: parseField(minStr, 0, 59),
    hours: parseField(hourStr, 0, 23),
    daysOfMonth: parseField(domStr, 1, 31),
    months: parseField(monthStr, 1, 12, MONTH_NAMES),
    daysOfWeek: parseField(dowStr, 0, 6, DAY_NAMES, true),
    daysOfMonthStar: isStarField(domStr),
    daysOfWeekStar: isStarField(dowStr),
  }
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timezone?: string): Intl.DateTimeFormat | null {
  if (!timezone || timezone.toUpperCase() === 'UTC') return null
  let fmt = formatterCache.get(timezone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
      hour12: false,
    })
    formatterCache.set(timezone, fmt)
  }
  return fmt
}

const dayOfWeekMap: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

/**
 * Computes date parts in a given IANA timezone using cached formatter.
 */
function getDatePartsInTimezone(
  date: Date,
  timezone?: string
): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  dayOfWeek: number
} {
  const formatter = getFormatter(timezone)
  if (!formatter) {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
      dayOfWeek: date.getUTCDay(),
    }
  }

  const parts = formatter.formatToParts(date)
  const map: Record<string, string> = {}
  for (const part of parts) {
    map[part.type] = part.value
  }

  let hour = parseInt(map.hour, 10)
  if (hour === 24) hour = 0

  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    hour,
    minute: parseInt(map.minute, 10),
    second: parseInt(map.second, 10),
    dayOfWeek: dayOfWeekMap[map.weekday] ?? date.getUTCDay(),
  }
}

/**
 * Validates whether a cron expression is syntactically valid.
 */
export function isValidCron(expression: string): boolean {
  try {
    parseCronExpression(expression)
    return true
  } catch {
    return false
  }
}

/**
 * Calculates the next occurrence Date for a cron pattern from a base date.
 */
export function getNextCronDate(
  pattern: ParsedCronPattern | string,
  fromDate = new Date(),
  timezone?: string
): Date {
  const parsed =
    typeof pattern === 'string' ? parseCronExpression(pattern) : pattern

  const current = new Date(fromDate.getTime())
  if (parsed.hasSeconds) {
    current.setUTCSeconds(current.getUTCSeconds() + 1, 0)
  } else {
    current.setUTCSeconds(0, 0)
    current.setUTCMinutes(current.getUTCMinutes() + 1)
  }

  const stepMs = parsed.hasSeconds ? 1000 : 60 * 1000
  const maxIterations = 5 * 365 * 24 * 60 // 5 years
  const HOUR = 60 * 60 * 1000

  for (let i = 0; i < maxIterations; i++) {
    const parts = getDatePartsInTimezone(current, timezone)

    // Wrong day: go to the start of the next local day. Jumping a fixed
    // number of hours instead can land past the matching hour of the right
    // day and skip it (a monthly job then waits a month longer).
    if (!matchesCronDay(parsed, parts)) {
      const intoDay =
        (parts.hour * 3600 + parts.minute * 60 + parts.second) * 1000
      current.setTime(current.getTime() - intoDay + 24 * HOUR)
      // A daylight-saving change in between leaves us at 23:00 the same day
      // (the next pass moves on) or at 01:00 the next day (step back to 00:00).
      const landed = getDatePartsInTimezone(current, timezone)
      if (landed.day !== parts.day && (landed.hour || landed.minute)) {
        current.setTime(
          current.getTime() - (landed.hour * 60 + landed.minute) * 60 * 1000
        )
      }
      continue
    }

    if (!parsed.hours.has(parts.hour)) {
      // Go to the start of the next local hour
      current.setTime(
        current.getTime() + HOUR - (parts.minute * 60 + parts.second) * 1000
      )
      continue
    }

    if (!parsed.minutes.has(parts.minute)) {
      current.setTime(current.getTime() + stepMs)
      continue
    }

    if (parsed.hasSeconds) {
      if (!parsed.seconds.has(parts.second)) {
        current.setTime(current.getTime() + 1000)
        continue
      }
    }

    return current
  }

  throw new Error('Unable to find next cron execution within 5-year window')
}
