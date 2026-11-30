import { describe, it, expect } from '../src/testing'
import {
  getNextCronDate,
  parseCronExpression,
  isValidCron,
} from '../src/cron/parser'

// #104: day-of-month and day-of-week were ANDed; crontab ORs them when both
// are restricted. Weekday ranges and steps containing 7 threw.

const FROM = new Date('2026-03-04T10:17:00Z') // Wednesday
const next = (expr: string, tz = 'UTC', from = FROM) =>
  getNextCronDate(expr, from, tz).toISOString()

describe('Cron day-of-month / day-of-week (#104)', () => {
  it('reported reproduction', () => {
    expect(next('0 0 1 * MON')).toBe('2026-03-09T00:00:00.000Z')
    expect(next('0 0 1,15 * FRI')).toBe('2026-03-06T00:00:00.000Z')
    expect(next('0 9 * * 7')).toBe('2026-03-08T09:00:00.000Z')
    expect(next('0 9 * * 1-7')).toBe('2026-03-05T09:00:00.000Z')
    expect(next('0 9 * * 5-7')).toBe('2026-03-06T09:00:00.000Z')
  })

  it('either day field matches when both are restricted', () => {
    // Next 1st is 2026-04-01 (Wed); next Monday is 2026-03-09
    expect(next('0 0 1 * MON')).toBe('2026-03-09T00:00:00.000Z')
    // From Monday 2026-03-09 the 1st (April) is later than the next Monday
    expect(next('0 0 1 * MON', 'UTC', new Date('2026-03-09T00:00:00Z'))).toBe(
      '2026-03-16T00:00:00.000Z'
    )
    // 2026-03-31 is a Tuesday; the 1st of April comes before the next Monday
    expect(next('0 0 1 * MON', 'UTC', new Date('2026-03-30T12:00:00Z'))).toBe(
      '2026-04-01T00:00:00.000Z'
    )
    // The 15th (Sunday) comes before the next Friday (the 20th)
    expect(
      next('0 0 1,15 * FRI', 'UTC', new Date('2026-03-13T01:00:00Z'))
    ).toBe('2026-03-15T00:00:00.000Z')
  })

  it('one field `*` keeps single-field behaviour', () => {
    expect(next('0 0 1 * *')).toBe('2026-04-01T00:00:00.000Z')
    expect(next('0 0 * * MON')).toBe('2026-03-09T00:00:00.000Z')
    // `*/1` and `?` start with `*`/`?`, so they count as unrestricted
    expect(next('0 0 1 * */1')).toBe('2026-04-01T00:00:00.000Z')
    expect(next('0 0 ? * MON')).toBe('2026-03-09T00:00:00.000Z')
    // Months still restrict both: next 1st or Monday in June
    expect(next('0 0 1 6 MON')).toBe('2026-06-01T00:00:00.000Z')
    expect(next('0 0 13 6 SAT', 'UTC', new Date('2026-06-01T00:00:00Z'))).toBe(
      '2026-06-06T00:00:00.000Z'
    )
  })

  it('OR semantics in other time zones', () => {
    // Kolkata: from Wednesday 15:47 local, Monday 2026-03-09 00:00 IST
    // (03-08 18:30Z) comes before the 1st of April
    expect(next('0 0 1 * MON', 'Asia/Kolkata')).toBe('2026-03-08T18:30:00.000Z')
    // New York: Monday 2026-03-09 00:00 EDT (after the DST change on 03-08)
    expect(next('0 0 1 * MON', 'America/New_York')).toBe(
      '2026-03-09T04:00:00.000Z'
    )
    // New York: 1st of the month or Sunday; Sunday 03-08 is the DST day
    expect(next('30 3 1 * SUN', 'America/New_York')).toBe(
      '2026-03-08T07:30:00.000Z'
    )
    // Over the DST end: Sunday 2026-11-01 is both the 1st and a Sunday
    expect(
      next('0 0 15 * SUN', 'America/New_York', new Date('2026-10-26T12:00:00Z'))
    ).toBe('2026-11-01T04:00:00.000Z')
    expect(
      next('0 12 13 * FRI', 'Europe/Berlin', new Date('2026-03-27T11:30:00Z'))
    ).toBe('2026-04-03T10:00:00.000Z')
  })

  it('7 is Sunday in single values, lists, ranges and steps', () => {
    const dow = (expr: string) =>
      [...parseCronExpression(`0 0 * * ${expr}`).daysOfWeek].sort()
    expect(dow('7')).toEqual([0])
    expect(dow('1,7')).toEqual([0, 1])
    expect(dow('5-7')).toEqual([0, 5, 6])
    expect(dow('1-7')).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(dow('0-7')).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(dow('*/2')).toEqual([0, 2, 4, 6])
    expect(dow('1/2')).toEqual([0, 1, 3, 5])
    expect(dow('1-7/3')).toEqual([0, 1, 4])
    expect(dow('MON-SUN')).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(dow('fri-sun')).toEqual([0, 5, 6])
    expect(dow('SUN-SAT')).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(dow('MON-FRI')).toEqual([1, 2, 3, 4, 5])
    expect(dow('SAT,SUN')).toEqual([0, 6])
    expect(
      [...parseCronExpression('0 0 * JAN-MAR *').months].sort((a, b) => a - b)
    ).toEqual([1, 2, 3])
  })

  it('invalid weekday values still error clearly', () => {
    expect(() => parseCronExpression('0 0 * * 8')).toThrow(
      /Invalid cron value: 8 \(expected 0-7\)/
    )
    expect(() => parseCronExpression('0 0 * * 5-8')).toThrow(
      /Invalid cron value: 5-8/
    )
    expect(() => parseCronExpression('0 0 * * 7-1')).toThrow(
      /Invalid cron range: 7-1/
    )
    expect(() => parseCronExpression('0 0 * * 1-9/2')).toThrow(
      /Invalid cron value/
    )
    expect(isValidCron('0 0 * * FUNDAY')).toBe(false)
    expect(isValidCron('0 0 32 * *')).toBe(false)
    expect(isValidCron('0 0 * 13 *')).toBe(false)
    expect(isValidCron('0 0 * * */0')).toBe(false)
  })
})

// Brute force: every 15 minutes over a year, compare the chain of next runs
// with a plain matcher that checks each instant's local fields.
interface RefPattern {
  expr: string
  minutes: number[]
  hours: number[]
  dom: number[] | null // null = `*`
  months: number[] | null
  dow: number[] | null
}

const PATTERNS: RefPattern[] = [
  {
    expr: '0 0 1 * MON',
    minutes: [0],
    hours: [0],
    dom: [1],
    months: null,
    dow: [1],
  },
  {
    expr: '30 9 1,15 * FRI',
    minutes: [30],
    hours: [9],
    dom: [1, 15],
    months: null,
    dow: [5],
  },
  {
    expr: '15 2 13 * 5',
    minutes: [15],
    hours: [2],
    dom: [13],
    months: null,
    dow: [5],
  },
  {
    expr: '0,30 1,3 31 * 5-7',
    minutes: [0, 30],
    hours: [1, 3],
    dom: [31],
    months: null,
    dow: [5, 6, 0],
  },
  {
    expr: '45 23 10-12 2,3,11 SUN',
    minutes: [45],
    hours: [23],
    dom: [10, 11, 12],
    months: [2, 3, 11],
    dow: [0],
  },
  {
    expr: '0 */6 * * 1-7/2',
    minutes: [0],
    hours: [0, 6, 12, 18],
    dom: null,
    months: null,
    dow: [1, 3, 5, 0],
  },
  {
    expr: '0 12 1 * *',
    minutes: [0],
    hours: [12],
    dom: [1],
    months: null,
    dow: null,
  },
]

const fmtCache = new Map<string, Intl.DateTimeFormat>()
function localParts(d: Date, tz: string) {
  let f = fmtCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    })
    fmtCache.set(tz, f)
  }
  const m: Record<string, string> = {}
  for (const p of f.formatToParts(d)) m[p.type] = p.value
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  return {
    month: +m.month,
    day: +m.day,
    hour: +m.hour % 24,
    minute: +m.minute,
    dow: wd.indexOf(m.weekday),
  }
}

function refMatches(p: RefPattern, d: Date, tz: string): boolean {
  const l = localParts(d, tz)
  if (!p.minutes.includes(l.minute) || !p.hours.includes(l.hour)) return false
  if (p.months && !p.months.includes(l.month)) return false
  const domOk = p.dom === null || p.dom.includes(l.day)
  const dowOk = p.dow === null || p.dow.includes(l.dow)
  if (p.dom !== null && p.dow !== null) return domOk || dowOk
  return domOk && dowOk
}

describe('Cron day matching against a reference (#104)', () => {
  const START = Date.parse('2026-01-01T00:00:00Z')
  const END = Date.parse('2027-01-01T00:00:00Z')
  const STEP = 15 * 60 * 1000

  for (const tz of ['UTC', 'America/New_York', 'Asia/Kolkata']) {
    it(`matches the reference over 2026 in ${tz}`, () => {
      let compared = 0
      for (const p of PATTERNS) {
        const expected: number[] = []
        for (let t = START; t < END; t += STEP) {
          if (refMatches(p, new Date(t), tz)) expected.push(t)
        }
        const actual: number[] = []
        let cur = new Date(START - 60_000)
        for (;;) {
          cur = getNextCronDate(p.expr, cur, tz)
          if (cur.getTime() >= END) break
          actual.push(cur.getTime())
        }
        expect({ expr: p.expr, runs: actual.map((t) => new Date(t)) }).toEqual({
          expr: p.expr,
          runs: expected.map((t) => new Date(t)),
        })
        compared += (END - START) / STEP
      }
      expect(compared).toBe(PATTERNS.length * 35040)
    })
  }
})
