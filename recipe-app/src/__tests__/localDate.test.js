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

describe('buildWeekDays across the local day boundary (#694)', () => {
  test('an evening session keys tomorrow under tomorrow, not today', () => {
    // 20:00 Monday in a UTC-8 zone is already Tuesday in UTC. The day label and
    // the storage key must both stay on the local calendar day.
    const days = buildWeekDays(new Date(2026, 11, 7, 20, 0))
    expect(days[0]).toEqual({ day: 'Monday', date: 'Dec 7', dateString: '2026-12-07' })
    expect(days[1]).toEqual({ day: 'Tuesday', date: 'Dec 8', dateString: '2026-12-08' })
  })

  test('rolls over month and year boundaries without drifting', () => {
    const newYears = buildWeekDays(new Date(2026, 11, 31, 21, 0))
    expect(newYears[1]).toEqual({ day: 'Friday', date: 'Jan 1', dateString: '2027-01-01' })
    const leapFeb = buildWeekDays(new Date(2028, 1, 28, 22, 0))
    expect(leapFeb[1]).toEqual({ day: 'Tuesday', date: 'Feb 29', dateString: '2028-02-29' })
  })
})
