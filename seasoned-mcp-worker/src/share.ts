/**
 * Human-openable recipe view URLs for agents to hand to the user.
 * Distinct from the seasoned.app/mcp/... identifier used as a recipe storage key.
 */

/** Strip trailing slashes so `/recipe/:id` joins cleanly. */
export function normalizeRecipeViewBaseUrl(value: string | undefined | null): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** Build `${base}/recipe/${id}` for the existing recipe-view-worker page. */
export function buildRecipeShareUrl(baseUrl: string | undefined | null, recipeId: string): string | null {
  const base = normalizeRecipeViewBaseUrl(baseUrl);
  const id = recipeId.trim();
  if (!base || !id) return null;
  return `${base}/recipe/${encodeURIComponent(id)}`;
}
