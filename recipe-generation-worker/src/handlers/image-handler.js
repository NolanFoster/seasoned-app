/**
 * Image regeneration endpoint.
 *
 * Recipes get a picture once, while they are generated. When that picture is
 * wrong, or a clipped/saved recipe never had one, the app asks for a fresh
 * image here instead of regenerating the whole recipe. The work itself is done
 * by the ai-image-generation-worker over the IMAGE_GENERATION_SERVICE binding.
 */

const MAX_NAME_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_INGREDIENTS = 30;

function jsonResponse(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json'
    }
  });
}

/**
 * Recipes reach the app in several shapes: plain strings, `{ name, amount }`
 * objects, and grouped `{ section, items: [...] }` lists. The image prompt only
 * needs readable ingredient text, so flatten them all to strings.
 */
export function flattenIngredients(ingredients) {
  const out = [];
  const visit = (item) => {
    if (out.length >= MAX_INGREDIENTS || item == null) return;
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) out.push(text);
      return;
    }
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (typeof item === 'object') {
      if (Array.isArray(item.items)) {
        item.items.forEach(visit);
        return;
      }
      const text = item.name || item.text || item.item || item.ingredient || item.original;
      if (typeof text === 'string') visit(text);
    }
  };
  visit(ingredients);
  return out;
}

export async function handleRegenerateImage(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ success: false, error: 'Request body must be JSON' }, 400, corsHeaders);
  }

  const recipe = body?.recipe;
  const name = typeof recipe?.name === 'string' && recipe.name.trim()
    ? recipe.name.trim()
    : typeof recipe?.title === 'string' ? recipe.title.trim() : '';

  if (!name) {
    return jsonResponse({ success: false, error: 'A recipe name is required' }, 400, corsHeaders);
  }

  if (!env.IMAGE_GENERATION_SERVICE) {
    return jsonResponse({ success: false, error: 'Image generation is not available' }, 503, corsHeaders);
  }

  const ingredients = flattenIngredients(recipe.ingredients);
  const description = typeof recipe.description === 'string'
    ? recipe.description.slice(0, MAX_DESCRIPTION_LENGTH)
    : '';

  const payload = {
    recipe: {
      name: name.slice(0, MAX_NAME_LENGTH),
      description,
      // The image worker requires a non-empty ingredient list; the dish name
      // is a fair stand-in when a recipe arrives without one.
      ingredients: ingredients.length > 0 ? ingredients : [name.slice(0, MAX_NAME_LENGTH)],
      ...(typeof recipe.cuisine === 'string' ? { cuisine: recipe.cuisine } : {})
    },
    style: 'realistic',
    aspectRatio: '1:1'
  };

  try {
    const response = await env.IMAGE_GENERATION_SERVICE.fetch('https://ai-image-generation-worker/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.success || !result.imageUrl) {
      console.error('Image regeneration failed:', response.status, result?.message || result?.error || '');
      return jsonResponse({ success: false, error: 'Could not make a new image. Try again.' }, 502, corsHeaders);
    }

    return jsonResponse({ success: true, imageUrl: result.imageUrl }, 200, corsHeaders);
  } catch (error) {
    console.error('Image regeneration error:', error?.message || String(error));
    return jsonResponse({ success: false, error: 'Could not make a new image. Try again.' }, 502, corsHeaders);
  }
}
