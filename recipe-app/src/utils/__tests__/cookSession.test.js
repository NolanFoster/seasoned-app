import {
  cookSessionKey,
  serializeCookSession,
  hydrateCookSession,
  loadCookSession,
  saveCookSession,
  clearCookSession,
} from '../cookSession'

function memoryStorage(initial = {}) {
  const data = { ...initial }
  return {
    data,
    getItem: (key) => (Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value) },
    removeItem: (key) => { delete data[key] },
  }
}

describe('cookSession', () => {
  const recipe = { id: 'turkey-1', name: 'Roast turkey' }
  const now = Date.parse('2026-11-26T16:00:00Z')

  test('keys a session by recipe id, then name', () => {
    expect(cookSessionKey(recipe)).toBe('cn-cook-session:turkey-1')
    expect(cookSessionKey({ name: 'Gravy' })).toBe('cn-cook-session:Gravy')
    expect(cookSessionKey(null)).toBe('cn-cook-session:unknown')
  })

  test('stores a running timer as an absolute end time', () => {
    const saved = serializeCookSession({
      dishProgress: [2],
      activeDishIndex: 0,
      usedIngredients: new Set([0, 2]),
      timers: {
        'timer-2-0': { label: '3 hours', totalSeconds: 10800, remainingSeconds: 600, isPaused: false, isDone: false },
      },
      now,
    })

    expect(saved.timers[0].endsAt).toBe(now + 600 * 1000)
    expect(saved.usedIngredients).toEqual([0, 2])
  })

  test('keeps a paused timer on remaining seconds instead of an end time', () => {
    const saved = serializeCookSession({
      dishProgress: [0],
      timers: {
        paused: { label: '10 minutes', totalSeconds: 600, remainingSeconds: 90, isPaused: true, isDone: false },
      },
      now,
    })
    expect(saved.timers[0].endsAt).toBeNull()
    expect(saved.timers[0].remainingSeconds).toBe(90)
  })

  test('recomputes remaining time after the tab was suspended', () => {
    const saved = serializeCookSession({
      dishProgress: [1, -1],
      activeDishIndex: 0,
      usedIngredients: [1],
      timers: {
        roast: { label: '45 minutes', totalSeconds: 2700, remainingSeconds: 120, isPaused: false, isDone: false },
      },
      now,
    })

    const restored = hydrateCookSession(saved, { dishCount: 2, now: now + 30 * 1000 })
    expect(restored.dishProgress).toEqual([1, -1])
    expect(restored.usedIngredients).toEqual([1])
    expect(restored.timers.roast.remainingSeconds).toBe(90)
    expect(restored.timers.roast.isDone).toBe(false)
  })

  test('marks a timer done when its end time has passed', () => {
    const saved = serializeCookSession({
      dishProgress: [0],
      timers: {
        pie: { label: '12 minutes', totalSeconds: 720, remainingSeconds: 5, isPaused: false, isDone: false },
      },
      now,
    })
    const restored = hydrateCookSession(saved, { dishCount: 1, now: now + 10 * 1000 })
    expect(restored.timers.pie.remainingSeconds).toBe(0)
    expect(restored.timers.pie.isDone).toBe(true)
    expect(restored.timers.pie.isPaused).toBe(false)
  })

  test('rejects a session saved for a different dish count', () => {
    const saved = serializeCookSession({ dishProgress: [0, 1], now })
    expect(hydrateCookSession(saved, { dishCount: 1, now })).toBeNull()
    expect(hydrateCookSession(null, { dishCount: 1 })).toBeNull()
    expect(hydrateCookSession({ version: 2, dishProgress: [0] }, { dishCount: 1 })).toBeNull()
  })

  test('round-trips through storage and clears on a graceful exit', () => {
    const storage = memoryStorage()
    saveCookSession(storage, recipe, {
      dishProgress: [0],
      usedIngredients: [0],
      timers: {},
    }, now)

    expect(loadCookSession(storage, recipe, 1, now).dishProgress).toEqual([0])
    clearCookSession(storage, recipe)
    expect(loadCookSession(storage, recipe, 1, now)).toBeNull()
  })

  test('ignores corrupt storage and missing storage', () => {
    const storage = memoryStorage({ [cookSessionKey(recipe)]: '{not json' })
    expect(loadCookSession(storage, recipe, 1)).toBeNull()
    expect(loadCookSession(null, recipe, 1)).toBeNull()
    expect(() => saveCookSession(null, recipe, {})).not.toThrow()
    expect(() => clearCookSession(undefined, recipe)).not.toThrow()
  })

  test('keeps the absolute deadline when a suspended tab saves again', () => {
    // A 60s timer whose tab was suspended for two minutes. The live navigator
    // still holds endsAt, so a later save must persist that deadline unchanged
    // rather than rebuilding it from a stale remainingSeconds of 59.
    const endsAt = now + 60 * 1000
    const timers = {
      oven: { label: '1 minute', totalSeconds: 60, remainingSeconds: 59, isPaused: false, isDone: false, endsAt },
    }
    const saved = serializeCookSession({ dishProgress: [0], timers, now: now + 120 * 1000 })
    expect(saved.timers[0].endsAt).toBe(endsAt)

    const restored = hydrateCookSession(saved, { dishCount: 1, now: now + 120 * 1000 })
    expect(restored.timers.oven.isDone).toBe(true)
    expect(restored.timers.oven.remainingSeconds).toBe(0)
    expect(restored.timers.oven.endsAt).toBeNull()
  })

  test('restores a running timer with the live navigator end time', () => {
    const endsAt = now + 90 * 1000
    const restored = hydrateCookSession(
      serializeCookSession({
        dishProgress: [0],
        timers: { rest: { label: 'Rest', totalSeconds: 300, remainingSeconds: 90, isPaused: false, isDone: false, endsAt } },
        now,
      }),
      { dishCount: 1, now: now + 10 * 1000 },
    )
    expect(restored.timers.rest.remainingSeconds).toBe(80)
    expect(restored.timers.rest.endsAt).toBe(endsAt)
  })

  test('falls back to remaining seconds when a running timer has no end time', () => {
    const saved = serializeCookSession({
      dishProgress: [0],
      timers: { sear: { label: 'Sear', totalSeconds: 120, remainingSeconds: 45, isPaused: false, isDone: false, endsAt: 'bogus' } },
      now,
    })
    expect(saved.timers[0].endsAt).toBe(now + 45 * 1000)
  })

  test('keeps a completed timer done and drops a paused timer end time', () => {
    const saved = serializeCookSession({
      dishProgress: [0],
      timers: {
        done: { label: 'Done', totalSeconds: 60, remainingSeconds: 0, isPaused: false, isDone: true },
        paused: { label: 'Paused', totalSeconds: 60, remainingSeconds: 30, isPaused: true, isDone: false, endsAt: now + 999 },
      },
      now,
    })
    expect(saved.timers[0].endsAt).toBeNull()
    expect(saved.timers[1].endsAt).toBeNull()

    const restored = hydrateCookSession(saved, { dishCount: 1, now: now + 5 * 60 * 1000 })
    expect(restored.timers.done.isDone).toBe(true)
    expect(restored.timers.paused.isPaused).toBe(true)
    expect(restored.timers.paused.remainingSeconds).toBe(30)
  })

  test('skips timers without an id and defaults missing fields', () => {
    const restored = hydrateCookSession({
      version: 1,
      dishProgress: [0],
      timers: [{ label: 'No id', remainingSeconds: 10 }, { id: 'a', remainingSeconds: 7 }],
    }, { dishCount: 1, now })
    expect(Object.keys(restored.timers)).toEqual(['a'])
    expect(restored.timers.a.label).toBe('Timer')
    expect(restored.timers.a.totalSeconds).toBe(7)
    expect(restored.activeDishIndex).toBe(0)
    expect(restored.usedIngredients).toEqual([])
  })

  test('resets an out-of-range active dish and non-integer progress', () => {
    const restored = hydrateCookSession({
      version: 1,
      dishProgress: ['x', 2],
      activeDishIndex: 9,
      usedIngredients: 'nope',
      timers: [],
    }, { dishCount: 2, now })
    expect(restored.dishProgress).toEqual([-1, 2])
    expect(restored.activeDishIndex).toBe(0)
    expect(restored.usedIngredients).toEqual([])
  })

  test('serialize tolerates missing input and non-integer dish fields', () => {
    const saved = serializeCookSession({ dishProgress: 'not-an-array', activeDishIndex: 'x', timers: { t: null } , now })
    expect(saved.dishProgress).toEqual([])
    expect(saved.activeDishIndex).toBe(0)
    expect(saved.timers[0]).toMatchObject({ id: 't', label: 'Timer', remainingSeconds: 0, endsAt: null })
    expect(serializeCookSession().dishProgress).toEqual([])
  })

  test('treats storage write and remove failures as best-effort', () => {
    const throwing = {
      getItem: () => null,
      setItem: () => { throw new Error('QuotaExceededError') },
      removeItem: () => { throw new Error('SecurityError') },
    }
    expect(saveCookSession(throwing, recipe, { dishProgress: [0], timers: {} }, now)).toBe(false)
    expect(clearCookSession(throwing, recipe)).toBe(false)
    expect(saveCookSession(memoryStorage(), recipe, { dishProgress: [0] }, now)).toBe(true)
    expect(clearCookSession(memoryStorage(), recipe)).toBe(true)
  })

  test('loadCookSession returns null when the storage read throws', () => {
    const throwing = { getItem: () => { throw new Error('denied') } }
    expect(loadCookSession(throwing, recipe, 1)).toBeNull()
    expect(saveCookSession({}, recipe, {})).toBe(false)
    expect(clearCookSession({}, recipe)).toBe(false)
  })
})
