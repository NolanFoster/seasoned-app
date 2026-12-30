/**
 * Persistent local queue for fire-and-forget mutations (like culinary/cook
 * completion events) made while offline so they flush once connectivity returns.
 */

const QUEUE_KEY = 'seasoned_offline_sync_queue'
const MAX_QUEUE_ITEMS = 50

function normalizeUserId(userId) {
  const normalized = userId ? String(userId).trim() : ''
  return normalized || null
}

export function readSyncQueue() {
  if (typeof localStorage === 'undefined') return []
  try {
    const parsed = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeSyncQueue(items) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(items.slice(-MAX_QUEUE_ITEMS)))
  } catch {
    // Best effort
  }
}

export function enqueueSyncAction(action) {
  if (!action || typeof action !== 'object' || !action.type) return
  const queue = readSyncQueue()
  queue.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
    ...action,
    userId: normalizeUserId(action.userId),
  })
  writeSyncQueue(queue)
}

export async function flushSyncQueue(handler, options = {}) {
  const queue = readSyncQueue()
  if (queue.length === 0) return { flushed: 0, remaining: 0 }

  const hasUserFilter = Boolean(options && Object.prototype.hasOwnProperty.call(options, 'userId'))
  const targetUserId = hasUserFilter ? normalizeUserId(options.userId) : undefined

  const remaining = []
  let flushed = 0

  for (let i = 0; i < queue.length; i += 1) {
    const item = queue[i]
    if (hasUserFilter && normalizeUserId(item?.userId) !== targetUserId) {
      remaining.push(item)
      continue
    }
    try {
      const handled = await handler(item)
      if (handled === false) {
        remaining.push(item)
      } else {
        flushed += 1
      }
    } catch {
      // Stop on first network failure and keep this + subsequent items queued
      remaining.push(...queue.slice(i))
      break
    }
  }

  writeSyncQueue(remaining)
  return { flushed, remaining: remaining.length }
}

/** Remove only this user's queued actions of a given type after a successful reset. */
export function removeQueuedSyncActions(type, userId) {
  const targetUserId = normalizeUserId(userId)
  const queue = readSyncQueue()
  const remaining = queue.filter((item) => !(item.type === type && normalizeUserId(item.userId) === targetUserId))
  if (typeof localStorage === 'undefined') throw new Error('Local history is unavailable')
  localStorage.setItem(QUEUE_KEY, JSON.stringify(remaining))
}
