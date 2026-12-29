// Authentication helpers for recipe-save-worker write routes.
// Accepts either:
//   1. A Seasoned JWT (HS256 signed with JWT_SECRET by auth-worker) in Authorization: Bearer <token>
//      (if carrying an `act` agent claim, requires the `recipes:write` scope), OR
//   2. A shared internal service token (INTERNAL_API_TOKEN) in X-Internal-Auth (used by clipper).

export const JWT_ISSUER = 'auth-worker.nolanfoster.workers.dev';
export const JWT_AUDIENCE = 'seasoned-app';
export const REQUIRED_WRITE_SCOPE = 'recipes:write';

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

function base64UrlToBytes(input) {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJsonSegment(segment) {
  try {
    return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
  } catch {
    return null;
  }
}

export async function verifySeasonedJwt(token, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!token || !secret || typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJsonSegment(headerB64);
  if (!header || header.alg !== 'HS256') return null;

  const payload = decodeJsonSegment(payloadB64);
  if (!payload || typeof payload !== 'object') return null;

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const signature = base64UrlToBytes(sigB64);
    const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const valid = await crypto.subtle.verify('HMAC', key, signature, data);
    if (!valid) return null;
  } catch {
    return null;
  }

  if (payload.iss !== JWT_ISSUER || payload.aud !== JWT_AUDIENCE) return null;
  if (typeof payload.sub !== 'string' || !payload.sub) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > nowSeconds) return null;

  const scopes = typeof payload.scope === 'string'
    ? payload.scope.split(/\s+/).filter(Boolean)
    : [];
  const actor = typeof payload.act?.sub === 'string' && payload.act.sub ? payload.act.sub : null;

  return {
    userId: payload.sub,
    actor,
    scopes,
  };
}

async function verifyViaAuthWorker(token, authWorker) {
  if (!token || typeof token !== 'string' || token.length > 4096 || typeof authWorker?.fetch !== 'function') {
    return null;
  }
  try {
    const res = await authWorker.fetch(new Request('https://auth-worker.internal/auth/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    }));
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    if (!body?.valid || !body?.user?.id) return null;

    // Signature was cryptographically verified by auth-worker; read optional act/scope claims.
    const parts = token.split('.');
    const payload = parts.length === 3 ? decodeJsonSegment(parts[1]) : null;
    const scopes = typeof payload?.scope === 'string'
      ? payload.scope.split(/\s+/).filter(Boolean)
      : [];
    const actor = typeof payload?.act?.sub === 'string' && payload.act.sub ? payload.act.sub : null;

    return {
      userId: String(body.user.id),
      actor,
      scopes,
    };
  } catch {
    return null;
  }
}

/**
 * Authorize a write request on recipe-save-worker.
 * Returns `{ ok: true, mode, userId?, actor? }` or `{ ok: false, status, body }`.
 */
export async function authorizeWriteRequest(request, env) {
  const hasJwtSecret = typeof env?.JWT_SECRET === 'string' && env.JWT_SECRET.length > 0;
  const hasAuthWorker = typeof env?.AUTH_WORKER?.fetch === 'function';
  const hasInternalToken = typeof env?.INTERNAL_API_TOKEN === 'string' && env.INTERNAL_API_TOKEN.length > 0;

  if (!hasJwtSecret && !hasAuthWorker && !hasInternalToken) {
    if (env?.ENVIRONMENT === 'test') {
      return { ok: true, mode: 'test-bypass' };
    }
    return {
      ok: false,
      status: 503,
      body: { error: 'Authentication is not configured on this deployment' },
    };
  }

  const internalHeader = request.headers.get('X-Internal-Auth') || '';
  if (hasInternalToken && internalHeader && timingSafeEqual(internalHeader, env.INTERNAL_API_TOKEN)) {
    return { ok: true, mode: 'internal' };
  }

  const authHeader = request.headers.get('Authorization') || '';
  if ((hasJwtSecret || hasAuthWorker) && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    const verified = hasJwtSecret
      ? await verifySeasonedJwt(token, env.JWT_SECRET)
      : await verifyViaAuthWorker(token, env.AUTH_WORKER);
    if (!verified) {
      return {
        ok: false,
        status: 401,
        body: { error: 'Invalid or expired authentication token' },
      };
    }
    if (verified.actor && !verified.scopes.includes(REQUIRED_WRITE_SCOPE)) {
      return {
        ok: false,
        status: 403,
        body: {
          error: `Missing required scope: ${REQUIRED_WRITE_SCOPE}`,
          code: 'forbidden_scope',
          requiredScope: REQUIRED_WRITE_SCOPE,
        },
      };
    }
    return { ok: true, mode: 'jwt', userId: verified.userId, actor: verified.actor };
  }

  return {
    ok: false,
    status: 401,
    body: { error: 'Authentication required' },
  };
}
