// Authentication helper for recipe-search-db mutating and admin routes.
// Read/search routes remain public; write/admin routes require X-Internal-Auth
// matching SEARCH_DB_INTERNAL_TOKEN (sent by recipe-save-worker and admin scripts).

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function isProtectedSearchRoute(path, method) {
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    return true;
  }
  if (method === 'GET' && (path === '/api/debug-kv' || path === '/api/debug/search')) {
    return true;
  }
  return false;
}

export function authorizeSearchAdminRequest(request, env) {
  const configuredToken = env?.SEARCH_DB_INTERNAL_TOKEN;
  if (typeof configuredToken !== 'string' || configuredToken.length === 0) {
    if (env?.ENVIRONMENT === 'test') {
      return { ok: true };
    }
    return {
      ok: false,
      status: 503,
      body: { error: 'Internal authentication is not configured on this deployment' },
    };
  }

  const provided = request.headers.get('X-Internal-Auth') || '';
  if (!provided || !timingSafeEqual(provided, configuredToken)) {
    return {
      ok: false,
      status: 401,
      body: { error: 'Unauthorized: valid X-Internal-Auth header required' },
    };
  }

  return { ok: true };
}
