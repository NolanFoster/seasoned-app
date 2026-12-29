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

describe('next-day key (leftovers scheduling)', () => {
  // Mirrors CookingNavigator's "schedule leftovers for tomorrow" computation.
  function tomorrowKey(now) {
    const tomorrow = new Date(now)
    tomorrow.setDate(tomorrow.getDate() + 1)
    return toLocalDateString(tomorrow)
  }

  test('an evening meal scheduled for tomorrow lands on the next calendar day', () => {
    expect(tomorrowKey(new Date(2026, 11, 7, 20, 0))).toBe('2026-12-08')
  })

  test('rolls over month and year boundaries', () => {
    expect(tomorrowKey(new Date(2026, 11, 31, 21, 0))).toBe('2027-01-01')
    expect(tomorrowKey(new Date(2026, 1, 28, 22, 0))).toBe('2026-03-01')
  })
})
