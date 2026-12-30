import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker, { RecipeSaver } from '../src/index.js';
import {
  JWT_AUDIENCE,
  JWT_ISSUER,
  verifySeasonedJwt,
  verifyViaAuthWorker,
  authorizeWriteRequest,
} from '../src/auth.js';

const TEST_SECRET = 'test-jwt-secret-for-recipe-save-worker-32b';
const AUTH_WORKER_SECRET = 'auth-worker-issuer-secret-for-tests-32b';
const STALE_LOCAL_SECRET = 'stale-local-jwt-secret-does-not-match-32';

function base64Url(str) {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signJwt(payload, secret = TEST_SECRET, header = { alg: 'HS256', typ: 'JWT' }) {
  const headerB64 = base64Url(JSON.stringify(header));
  const payloadB64 = base64Url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${headerB64}.${payloadB64}`));
  return `${headerB64}.${payloadB64}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

describe('recipe-save-worker write authentication (R1)', () => {
  let mockEnv;
  let mockCtx;
  let mockDOStub;

  beforeEach(() => {
    mockEnv = createMockEnv();
    mockEnv.JWT_SECRET = TEST_SECRET;
    mockEnv.INTERNAL_API_TOKEN = 'internal-clipper-secret';
    mockEnv.ENVIRONMENT = 'production';
    mockCtx = createMockContext();
    mockDOStub = {
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, id: 'r1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })),
    };
    mockEnv.RECIPE_SAVER.get.mockReturnValue(mockDOStub);
  });

  it('rejects unauthenticated write routes with 401 while keeping reads public', async () => {
    for (const [method, path] of [
      ['POST', '/recipe/save'],
      ['PUT', '/recipe/update'],
      ['DELETE', '/recipe/delete'],
      ['POST', '/batch'],
    ]) {
      const res = await worker.fetch(new Request(`https://worker.dev${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }), mockEnv, mockCtx);
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toContain('Bearer');
    }

    const readRes = await worker.fetch(new Request('https://worker.dev/api/recipes/r1'), mockEnv, mockCtx);
    expect(readRes.status).toBe(200);

    const getRes = await worker.fetch(new Request('https://worker.dev/recipe/get?id=r1'), mockEnv, mockCtx);
    expect(getRes.status).toBe(200);
  });

  it('accepts a valid Seasoned session JWT on write routes', async () => {
    const token = await signJwt({
      sub: 'user-1',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const res = await worker.fetch(new Request('https://worker.dev/recipe/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ recipe: { url: 'https://example.com/r1', title: 'Dal' } }),
    }), mockEnv, mockCtx);
    expect(res.status).toBe(200);
    expect(mockDOStub.fetch).toHaveBeenCalled();
  });

  it('enforces recipes:write scope on MCP agent tokens carrying act', async () => {
    const readOnlyAgentJwt = await signJwt({
      sub: 'user-1',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 300,
      act: { sub: 'mcp:claude' },
      scope: 'recipes:read pantry:read',
    });
    const denied = await worker.fetch(new Request('https://worker.dev/recipe/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readOnlyAgentJwt}` },
      body: JSON.stringify({}),
    }), mockEnv, mockCtx);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'forbidden_scope', requiredScope: 'recipes:write' });

    const writeAgentJwt = await signJwt({
      sub: 'user-1',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 300,
      act: { sub: 'mcp:claude' },
      scope: 'recipes:read recipes:write',
    });
    const allowed = await worker.fetch(new Request('https://worker.dev/recipe/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${writeAgentJwt}` },
      body: JSON.stringify({}),
    }), mockEnv, mockCtx);
    expect(allowed.status).toBe(200);
  });

  it('accepts valid X-Internal-Auth and rejects wrong token', async () => {
    const bad = await worker.fetch(new Request('https://worker.dev/recipe/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Auth': 'wrong-secret' },
      body: JSON.stringify({}),
    }), mockEnv, mockCtx);
    expect(bad.status).toBe(401);

    const good = await worker.fetch(new Request('https://worker.dev/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Auth': 'internal-clipper-secret' },
      body: JSON.stringify({ operations: [{ type: 'save', data: { recipe: { url: 'https://example.com/a' } } }] }),
    }), mockEnv, mockCtx);
    expect(good.status).toBe(200);
  });

  it('fails closed with 503 when unconfigured outside test env and validates malformed JWTs', async () => {
    const unconfiguredEnv = {
      ...mockEnv,
      JWT_SECRET: '',
      INTERNAL_API_TOKEN: '',
      AUTH_WORKER: undefined,
      ENVIRONMENT: 'production',
    };
    const res = await authorizeWriteRequest(new Request('https://worker.dev/recipe/save', { method: 'POST' }), unconfiguredEnv);
    expect(res).toMatchObject({ ok: false, status: 503, reason: 'auth_unconfigured' });

    const expiredJwt = await signJwt({
      sub: 'user-1',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    const wrongSig = await signJwt({
      sub: 'user-1',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 60,
    }, 'other-secret');
    const wrongAlg = await signJwt({
      sub: 'user-1',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 60,
    }, TEST_SECRET, { alg: 'none' });
    const wrongIss = await signJwt({
      sub: 'user-1',
      iss: 'other-issuer',
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const wrongAud = await signJwt({
      sub: 'user-1',
      iss: JWT_ISSUER,
      aud: 'other-audience',
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const futureNbf = await signJwt({
      sub: 'user-1',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      nbf: Math.floor(Date.now() / 1000) + 600,
      exp: Math.floor(Date.now() / 1000) + 1200,
    });

    expect(await verifySeasonedJwt('', TEST_SECRET)).toBeNull();
    expect(await verifySeasonedJwt('not-three-parts', TEST_SECRET)).toBeNull();
    expect(await verifySeasonedJwt('!!!.!!!.!!!', TEST_SECRET)).toBeNull();
    expect(await verifySeasonedJwt(expiredJwt, TEST_SECRET)).toBeNull();
    expect(await verifySeasonedJwt(wrongSig, TEST_SECRET)).toBeNull();
    expect(await verifySeasonedJwt(wrongAlg, TEST_SECRET)).toBeNull();
    expect(await verifySeasonedJwt(wrongIss, TEST_SECRET)).toBeNull();
    expect(await verifySeasonedJwt(wrongAud, TEST_SECRET)).toBeNull();
    expect(await verifySeasonedJwt(futureNbf, TEST_SECRET)).toBeNull();

    const invalidBearer = await worker.fetch(new Request('https://worker.dev/recipe/save', {
      method: 'POST',
      headers: { Authorization: `Bearer ${expiredJwt}` },
    }), mockEnv, mockCtx);
    expect(invalidBearer.status).toBe(401);
    expect(await invalidBearer.json()).toMatchObject({ code: 'token_rejected' });
  });

  it('forwards SEARCH_DB_INTERNAL_TOKEN on search DB sync and delete', async () => {
    const state = { id: 'do-1', storage: {}, blockConcurrencyWhile: async (fn) => fn() };
    const envWithSearchToken = { ...mockEnv, SEARCH_DB_INTERNAL_TOKEN: 'search-db-secret' };
    const saver = new RecipeSaver(state, envWithSearchToken);
    global.fetch.mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));

    await saver.syncWithSearchDB({ id: 'r1', title: 'Soup', url: 'https://example.com/soup' }, 'create', 'req-1');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://test-search-db.workers.dev/api/nodes',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'X-Internal-Auth': 'search-db-secret' }),
      })
    );

    global.fetch.mockClear();
    await saver.syncWithSearchDB({ id: 'r1' }, 'delete', 'req-2');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://test-search-db.workers.dev/api/nodes/r1',
      expect.objectContaining({
        method: 'DELETE',
        headers: { 'X-Internal-Auth': 'search-db-secret' },
      })
    );
  });

  it('verifies JWTs via AUTH_WORKER service binding when JWT_SECRET is not set', async () => {
    const authWorker = {
      fetch: vi.fn(async (req) => {
        const { token } = await req.json();
        if (token === 'invalid-tok') {
          return new Response(JSON.stringify({ success: false, valid: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true, valid: true, user: { id: 'u-42', email: 'a@b.com' } }), { status: 200 });
      }),
    };
    const bindingEnv = { ...mockEnv, JWT_SECRET: '', AUTH_WORKER: authWorker };

    const invalid = await worker.fetch(new Request('https://worker.dev/recipe/save', {
      method: 'POST',
      headers: { Authorization: 'Bearer invalid-tok' },
      body: JSON.stringify({}),
    }), bindingEnv, mockCtx);
    expect(invalid.status).toBe(401);

    const scopedReadOnly = await signJwt({
      sub: 'u-42',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 300,
      act: { sub: 'mcp:claude' },
      scope: 'recipes:read',
    });
    const forbidden = await worker.fetch(new Request('https://worker.dev/recipe/save', {
      method: 'POST',
      headers: { Authorization: `Bearer ${scopedReadOnly}` },
      body: JSON.stringify({}),
    }), bindingEnv, mockCtx);
    expect(forbidden.status).toBe(403);

    const sessionTok = await signJwt({
      sub: 'u-42',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const okRes = await worker.fetch(new Request('https://worker.dev/recipe/save', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionTok}` },
      body: JSON.stringify({}),
    }), bindingEnv, mockCtx);
    expect(okRes.status).toBe(200);
    expect(authWorker.fetch).toHaveBeenCalled();
  });

  it('accepts tokens from AUTH_WORKER even when a stale local JWT_SECRET is set (mismatched-secret regression)', async () => {
    // Reproduces the live MCP recipe_save 401: a valid agent token from
    // auth-worker is rejected when recipe-save prefers a divergent local secret.
    const validToken = await signJwt({
      sub: 'user-live',
      email: 'user@example.com',
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 300,
      act: { sub: 'mcp:claude' },
      scope: 'recipes:read recipes:write',
    }, AUTH_WORKER_SECRET);

    expect(await verifySeasonedJwt(validToken, STALE_LOCAL_SECRET)).toBeNull();

    const authWorker = {
      fetch: vi.fn(async (req) => {
        expect(req.headers.get('Content-Type')).toBe('application/json');
        const { token } = await req.json();
        const localOk = await verifySeasonedJwt(token, AUTH_WORKER_SECRET);
        if (!localOk) {
          return new Response(JSON.stringify({ success: false, valid: false }), { status: 200 });
        }
        return new Response(JSON.stringify({
          success: true,
          valid: true,
          user: { id: localOk.userId, email: 'user@example.com' },
        }), { status: 200 });
      }),
    };

    const mismatchedEnv = {
      ...mockEnv,
      JWT_SECRET: STALE_LOCAL_SECRET,
      AUTH_WORKER: authWorker,
    };

    for (const [method, path] of [
      ['POST', '/recipe/save'],
      ['PUT', '/recipe/update'],
      ['POST', '/recipe/archive'],
      ['POST', '/recipe/restore'],
    ]) {
      const res = await worker.fetch(new Request(`https://worker.dev${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${validToken}` },
        body: JSON.stringify({ id: 'r1' }),
      }), mismatchedEnv, mockCtx);
      expect(res.status, `${method} ${path}`).toBe(200);
    }
    expect(authWorker.fetch).toHaveBeenCalled();
  });

  it('rejects forged, expired, wrong-issuer, wrong-audience and missing-scope tokens via AUTH_WORKER', async () => {
    const authWorker = {
      fetch: vi.fn(async (req) => {
        const { token } = await req.json();
        const verified = await verifySeasonedJwt(token, AUTH_WORKER_SECRET);
        if (!verified) {
          return new Response(JSON.stringify({ success: false, valid: false }), { status: 200 });
        }
        return new Response(JSON.stringify({
          success: true,
          valid: true,
          user: { id: verified.userId, email: 'a@b.com' },
        }), { status: 200 });
      }),
    };
    const env = { ...mockEnv, JWT_SECRET: STALE_LOCAL_SECRET, AUTH_WORKER: authWorker };

    const cases = [
      {
        name: 'forged signature',
        token: await signJwt({
          sub: 'u1', iss: JWT_ISSUER, aud: JWT_AUDIENCE, exp: Math.floor(Date.now() / 1000) + 60,
        }, 'forged-secret-not-from-auth-worker-xx'),
        status: 401,
        code: 'token_rejected',
      },
      {
        name: 'expired',
        token: await signJwt({
          sub: 'u1', iss: JWT_ISSUER, aud: JWT_AUDIENCE, exp: Math.floor(Date.now() / 1000) - 30,
        }, AUTH_WORKER_SECRET),
        status: 401,
        code: 'token_rejected',
      },
      {
        name: 'wrong issuer',
        token: await signJwt({
          sub: 'u1', iss: 'evil.example', aud: JWT_AUDIENCE, exp: Math.floor(Date.now() / 1000) + 60,
        }, AUTH_WORKER_SECRET),
        status: 401,
        code: 'token_rejected',
      },
      {
        name: 'wrong audience',
        token: await signJwt({
          sub: 'u1', iss: JWT_ISSUER, aud: 'other-app', exp: Math.floor(Date.now() / 1000) + 60,
        }, AUTH_WORKER_SECRET),
        status: 401,
        code: 'token_rejected',
      },
      {
        name: 'missing write scope on agent token',
        token: await signJwt({
          sub: 'u1',
          iss: JWT_ISSUER,
          aud: JWT_AUDIENCE,
          exp: Math.floor(Date.now() / 1000) + 60,
          act: { sub: 'mcp:claude' },
          scope: 'recipes:read',
        }, AUTH_WORKER_SECRET),
        status: 403,
        code: 'forbidden_scope',
      },
    ];

    for (const { name, token, status, code } of cases) {
      const res = await worker.fetch(new Request('https://worker.dev/recipe/save', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }), env, mockCtx);
      expect(res.status, name).toBe(status);
      expect(await res.json(), name).toMatchObject({ code });
    }
  });

  it('returns retryable 503 when AUTH_WORKER is unavailable instead of unauthorized', async () => {
    const down = {
      fetch: vi.fn(async () => new Response(JSON.stringify({ message: 'boom' }), { status: 502 })),
    };
    const throwing = {
      fetch: vi.fn(async () => { throw new Error('binding failed'); }),
    };

    for (const authWorker of [down, throwing]) {
      const env = { ...mockEnv, JWT_SECRET: STALE_LOCAL_SECRET, AUTH_WORKER: authWorker };
      const res = await authorizeWriteRequest(new Request('https://worker.dev/recipe/save', {
        method: 'POST',
        headers: { Authorization: 'Bearer any-token-value' },
      }), env);
      expect(res).toMatchObject({
        ok: false,
        status: 503,
        reason: 'auth_worker_unavailable',
        body: { code: 'auth_worker_unavailable' },
      });
    }

    const unavailable = await verifyViaAuthWorker('tok', {
      fetch: async () => new Response('nope', { status: 503 }),
    });
    expect(unavailable).toMatchObject({ outcome: 'unavailable', reason: 'auth_worker_unavailable' });

    const clientError = await verifyViaAuthWorker('tok', {
      fetch: async () => new Response(JSON.stringify({ message: 'bad request' }), { status: 400 }),
    });
    expect(clientError).toMatchObject({ outcome: 'rejected', reason: 'token_rejected', status: 400 });

    for (const response of [
      new Response('<html>not json</html>', { status: 200 }),
      new Response(JSON.stringify({ valid: true }), { status: 200 }),
      new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 }),
      new Response('slow down', { status: 429 }),
    ]) {
      expect(await verifyViaAuthWorker('tok', { fetch: async () => response })).toMatchObject({
        outcome: 'unavailable',
        status: response.status,
      });
    }

    expect(await verifyViaAuthWorker('', { fetch: vi.fn() })).toMatchObject({
      outcome: 'rejected',
      reason: 'token_rejected',
    });
  });
});
