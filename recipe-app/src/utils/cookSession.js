/**
 * Persist an in-progress Cooking Navigator session so a reload, tab discard,
 * or lock-screen does not lose the step or a running timer.
 *
 * Running timers store an absolute `endsAt` (epoch ms), the same deadline the
 * live navigator keeps in state. Remaining seconds are always derived from it,
 * so a suspended tab resumes with the true countdown instead of one that only
 * drops a second per callback. Storage is best-effort: read, write, and remove
 * failures never throw into the UI.
 */

export const COOK_SESSION_PREFIX = 'cn-cook-session:'

export function cookSessionKey(recipe) {
  const id = recipe?.id || recipe?.name || 'unknown'
  return `${COOK_SESSION_PREFIX}${id}`
}

function isRunningTimer(timer) {
  return Boolean(timer) && !timer.isPaused && !timer.isDone && Number(timer.remainingSeconds) > 0
}

export function serializeCookSession({
  dishProgress,
  activeDishIndex = 0,
  usedIngredients,
  timers,
  now = Date.now(),
} = {}) {
  return {
    version: 1,
    dishProgress: Array.isArray(dishProgress) ? dishProgress.map((step) => (
      Number.isInteger(step) ? step : -1
    )) : [],
    activeDishIndex: Number.isInteger(activeDishIndex) ? activeDishIndex : 0,
    usedIngredients: [...(usedIngredients || [])],
    timers: Object.entries(timers || {}).map(([id, timer]) => {
      const remaining = Number(timer?.remainingSeconds) || 0
      const running = isRunningTimer(timer)
      let endsAt = null
      if (running) {
        endsAt = Number.isFinite(timer.endsAt) ? timer.endsAt : now + remaining * 1000
      }
      return {
        id,
        label: timer?.label || 'Timer',
        totalSeconds: Number(timer?.totalSeconds) || remaining,
        remainingSeconds: remaining,
        isPaused: Boolean(timer?.isPaused),
        isDone: Boolean(timer?.isDone),
        endsAt,
      }
    }),
    savedAt: now,
  }
}

export function hydrateCookSession(raw, { dishCount = 1, now = Date.now() } = {}) {
  if (!raw || raw.version !== 1 || !Array.isArray(raw.dishProgress)) return null
  if (raw.dishProgress.length !== dishCount) return null

  const timers = {}
  for (const timer of raw.timers || []) {
    if (!timer?.id) continue
    let remaining = Number(timer.remainingSeconds) || 0
    let isDone = Boolean(timer.isDone)
    const isPaused = Boolean(timer.isPaused) && !isDone
    let endsAt = null
    if (!isPaused && !isDone && Number.isFinite(timer.endsAt)) {
      // Same rounding the live navigator uses: a timer shows 1s until it hits 0.
      remaining = Math.max(0, Math.ceil((timer.endsAt - now) / 1000))
      if (remaining === 0) isDone = true
      else endsAt = timer.endsAt
    }
    timers[timer.id] = {
      label: timer.label || 'Timer',
      totalSeconds: Number(timer.totalSeconds) || remaining,
      remainingSeconds: isDone ? 0 : remaining,
      isPaused,
      isDone,
      endsAt,
    }
  }

  const activeDishIndex = Number.isInteger(raw.activeDishIndex) ? raw.activeDishIndex : 0
  return {
    dishProgress: raw.dishProgress.map((step) => (Number.isInteger(step) ? step : -1)),
    activeDishIndex: activeDishIndex >= 0 && activeDishIndex < dishCount ? activeDishIndex : 0,
    usedIngredients: Array.isArray(raw.usedIngredients) ? raw.usedIngredients : [],
    timers,
  }
}

export function loadCookSession(storage, recipe, dishCount, now = Date.now()) {
  if (!storage || typeof storage.getItem !== 'function') return null
  try {
    const raw = storage.getItem(cookSessionKey(recipe))
    if (!raw) return null
    return hydrateCookSession(JSON.parse(raw), { dishCount, now })
  } catch {
    return null
  }
}

export function saveCookSession(storage, recipe, session, now = Date.now()) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(
      cookSessionKey(recipe),
      JSON.stringify(serializeCookSession({ ...session, now })),
    )
    return true
  } catch {
    // Quota exceeded or storage denied: the session just isn't persisted.
    return false
  }
}

export function clearCookSession(storage, recipe) {
  if (!storage || typeof storage.removeItem !== 'function') return false
  try {
    storage.removeItem(cookSessionKey(recipe))
    return true
  } catch {
    return false
  }
}
