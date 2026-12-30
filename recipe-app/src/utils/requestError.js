const MESSAGES = {
  search: 'We couldn’t search right now. Please try again.',
  clip: 'We couldn’t get a recipe from that link. Check the link, or try another one.',
  generate: 'We couldn’t create that recipe. Please try again.',
  adapt: 'We couldn’t adapt this recipe. Please try again.',
  elevate: 'We couldn’t elevate this recipe. Please try again.',
  open: 'We couldn’t open that recipe. Search for it to try again.',
}

/** An Error for a failed response, carrying what the message below needs. */
export async function requestError(label, response) {
  const body = await response.json().catch(() => null)
  const error = new Error(`${label} failed: ${response.status}`)
  error.status = response.status
  error.code = body?.code
  return error
}

/** What to tell the person; the technical detail belongs in the console. */
export function describeRequestError(action, error) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return 'You’re offline. Reconnect and try again.'
  }
  if (error?.code === 'ALLERGEN_SAFETY_BLOCK') {
    return 'We couldn’t make a version that fits your saved allergens. Try a different dish.'
  }
  if (error?.status === 429) return 'Too many requests just now. Wait a minute and try again.'
  return MESSAGES[action]
}
