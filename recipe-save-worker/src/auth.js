// Authentication helpers for recipe-save-worker write routes.
// Accepts either:
//   1. A Seasoned JWT in Authorization: Bearer <token>, verified by the bound
//      AUTH_WORKER (/auth/validate) whenever that binding is present. Local
//      JWT_SECRET is only a fallback for environments without AUTH_WORKER
//      (tests/dev). Preferring the binding avoids rejecting tokens signed by
//      auth-worker when a stale local secret is set. Agent tokens carrying
//      `act` still require the `recipes:write` scope. OR
//   2. A shared internal service token (INTERNAL_API_TOKEN) in X-Internal-Auth
//      (used by clipper).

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

function claimsFromToken(token) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  const payload = parts.length === 3 ? decodeJsonSegment(parts[1]) : null;
  const scopes = typeof payload?.scope === 'string'
    ? payload.scope.split(/\s+/).filter(Boolean)
    : [];
  const actor = typeof payload?.act?.sub === 'string' && payload.act.sub ? payload.act.sub : null;
  return { scopes, actor };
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

  const { scopes, actor } = claimsFromToken(token);

  return {
    userId: payload.sub,
    actor,
    scopes,
  };
}

/**
 * Ask the bound auth-worker to validate a Bearer token.
 * Distinguishes rejected tokens from auth-worker outages so callers can return
 * 401 vs retryable 503 without logging the token.
 */
export async function verifyViaAuthWorker(token, authWorker) {
  if (!token || typeof token !== 'string' || token.length > 4096 || typeof authWorker?.fetch !== 'function') {
    return { outcome: 'rejected', reason: 'token_rejected' };
  }
  try {
    const res = await authWorker.fetch(new Request('https://auth-worker.internal/auth/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    }));
    if ([400, 401, 403].includes(res.status)) {
      return { outcome: 'rejected', reason: 'token_rejected', status: res.status };
    }
    const body = res.ok ? await res.json().catch(() => null) : null;
    if (body?.valid === false) {
      return { outcome: 'rejected', reason: 'token_rejected', status: res.status };
    }
    // Only an explicit verdict is a rejection; any other reply is a service fault.
    if (body?.valid !== true || !body.user?.id) {
      return { outcome: 'unavailable', reason: 'auth_worker_unavailable', status: res.status };
    }

    const { scopes, actor } = claimsFromToken(token);
    return {
      outcome: 'ok',
      reason: 'auth_worker',
      userId: String(body.user.id),
      actor,
      scopes,
    };
  } catch {
    return { outcome: 'unavailable', reason: 'auth_worker_unavailable' };
  }
}

function unauthorized(reason = 'token_rejected') {
  return {
    ok: false,
    status: 401,
    reason,
    body: { error: 'Invalid or expired authentication token', code: reason },
  };
}

function authUnavailable(reason, upstreamStatus) {
  return {
    ok: false,
    status: 503,
    reason,
    upstreamStatus,
    body: {
      error: 'Authentication service is temporarily unavailable. Retry shortly.',
      code: reason,
    },
  };
}

/**
 * Authorize a write request on recipe-save-worker.
 * Returns `{ ok: true, mode, userId?, actor?, reason? }` or
 * `{ ok: false, status, reason, body }`.
 */
export async function authorizeWriteRequest(request, env) {
  const hasJwtSecret = typeof env?.JWT_SECRET === 'string' && env.JWT_SECRET.length > 0;
  const hasAuthWorker = typeof env?.AUTH_WORKER?.fetch === 'function';
  const hasInternalToken = typeof env?.INTERNAL_API_TOKEN === 'string' && env.INTERNAL_API_TOKEN.length > 0;

  if (!hasJwtSecret && !hasAuthWorker && !hasInternalToken) {
    if (env?.ENVIRONMENT === 'test') {
      return { ok: true, mode: 'test-bypass', reason: 'test_bypass' };
    }
    return {
      ok: false,
      status: 503,
      reason: 'auth_unconfigured',
      body: { error: 'Authentication is not configured on this deployment', code: 'auth_unconfigured' },
    };
  }

  const internalHeader = request.headers.get('X-Internal-Auth') || '';
  if (hasInternalToken && internalHeader && timingSafeEqual(internalHeader, env.INTERNAL_API_TOKEN)) {
    return { ok: true, mode: 'internal', reason: 'internal_token' };
  }

  const authHeader = request.headers.get('Authorization') || '';
  if ((hasAuthWorker || hasJwtSecret) && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();

    // Bound AUTH_WORKER is the authority whenever present, even if a local
    // JWT_SECRET is also set (that secret may be stale relative to the issuer).
    let verified = null;
    if (hasAuthWorker) {
      const result = await verifyViaAuthWorker(token, env.AUTH_WORKER);
      if (result.outcome === 'unavailable') {
        return authUnavailable(result.reason, result.status);
      }
      if (result.outcome !== 'ok') {
        return unauthorized(result.reason || 'token_rejected');
      }
      verified = result;
    } else {
      verified = await verifySeasonedJwt(token, env.JWT_SECRET);
      if (!verified) {
        return unauthorized('token_rejected');
      }
    }

    if (verified.actor && !verified.scopes.includes(REQUIRED_WRITE_SCOPE)) {
      return {
        ok: false,
        status: 403,
        reason: 'forbidden_scope',
        body: {
          error: `Missing required scope: ${REQUIRED_WRITE_SCOPE}`,
          code: 'forbidden_scope',
          requiredScope: REQUIRED_WRITE_SCOPE,
        },
      };
    }
    return {
      ok: true,
      mode: 'jwt',
      reason: hasAuthWorker ? 'auth_worker' : 'local_jwt',
      userId: verified.userId,
      actor: verified.actor,
    };
  }

  return {
    ok: false,
    status: 401,
    reason: 'authentication_required',
    body: { error: 'Authentication required', code: 'authentication_required' },
  };
}
