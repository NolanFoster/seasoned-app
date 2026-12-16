import { toLocalDateString } from '../utils/localDate.js'
import { buildWeekDays } from '../useFillMealPlan.js'

describe('toLocalDateString', () => {
  test('uses the local calendar date, not the UTC one', () => {
    // Late evening and just past midnight local time: toISOString() would roll
    // these over to a neighbouring day in time zones west/east of UTC.
    expect(toLocalDateString(new Date(2026, 11, 16, 23, 30))).toBe('2026-12-16')
    expect(toLocalDateString(new Date(2026, 11, 16, 0, 15))).toBe('2026-12-16')
  })

  test('pads month and day', () => {
    expect(toLocalDateString(new Date(2026, 0, 5, 12))).toBe('2026-01-05')
  })
})

describe('buildWeekDays', () => {
  test('keys each day by the same date its label shows', () => {
    const days = buildWeekDays(new Date(2026, 11, 16, 23, 30))
    expect(days[0]).toEqual({ day: 'Wednesday', date: 'Dec 16', dateString: '2026-12-16' })
    expect(days[6]).toEqual({ day: 'Tuesday', date: 'Dec 22', dateString: '2026-12-22' })
  })
})
