import { describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import worker from '../src/index';
import { JWT_AUDIENCE, JWT_ISSUER, mintDownstreamAgentToken } from '../src/auth';
import { handleOAuthRoute } from '../src/oauth-ui';
import { isToolAllowed } from '../src/scopes';
import { isoDate } from '../src/text';
import { fakeService, jsonResponse, makeEnv, SECRET, tokenFor } from './helpers';

/** Minimal in-memory Cloudflare KVNamespace stand-in for testing OAuthProvider. */
function memoryKv(): KVNamespace {
  const store = new Map<string, { value: string; metadata?: unknown }>();
  return {
    async get(key: string, options?: unknown) {
      const entry = store.get(key);
      if (!entry) return null;
      const type = typeof options === 'string' ? options : (options as { type?: string } | undefined)?.type;
      return type === 'json' ? JSON.parse(entry.value) : entry.value;
    },
    async put(key: string, value: string, options?: { metadata?: unknown }) {
      store.set(key, { value: String(value), metadata: options?.metadata });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? '';
      const keys = [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([name, entry]) => ({ name, metadata: entry.metadata }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString('base64url');
}

function cookieHeaderFrom(response: Response): string {
  const setCookie = response.headers.get('Set-Cookie');
  if (!setCookie) return '';
  return setCookie.split(';')[0];
}

function extractHidden(html: string, name: string): string {
  const match = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  return match ? match[1] : '';
}

function makeAuthWorker() {
  return fakeService({
    'POST /otp/generate': ({ body }) => ({ success: true, email: body.email }),
    'POST /otp/verify': ({ body }) => {
      if (body.otp !== '123456') return jsonResponse({ success: false, message: 'Invalid verification code' }, 400);
      return { success: true, user: { id: 'user-hash-42', email: body.email } };
    },
    'POST /internal/agent-token': async ({ body }) => {
      const token = await new SignJWT({
        email: body.email,
        scope: (body.scopes as string[]).join(' '),
        act: { sub: `mcp:${body.clientId}` },
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(body.userId)
        .setIssuer(JWT_ISSUER)
        .setAudience(JWT_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode(SECRET));
      return { success: true, token, expiresAt: Math.floor(Date.now() / 1000) + 300 };
    },
  });
}

describe('OAuth 2.1 flow and scoped MCP access', () => {
  it('serves RFC 9728 protected resource & RFC 8414 auth server metadata, and runs full PKCE + OTP + scope flow', async () => {
    const kv = memoryKv();
    const authWorker = makeAuthWorker();
    const userMgmt = fakeService({
      'GET /me/pantry-items': () => ({ success: true, data: [{ id: 1, name: 'Milk', quantity: 1, unit: 'l', location: 'fridge', expires_on: null, tags: [] }] }),
    });
    const env = makeEnv({
      OAUTH_KV: kv,
      AUTH_WORKER: authWorker.binding,
      USER_MGMT: userMgmt.binding,
      MCP_INTERNAL_TOKEN: 'internal-tok',
      MCP_RESOURCE_URL: 'https://mcp.test/mcp',
    });

    // 1. Unauthenticated /mcp returns 401 with RFC 9728 resource_metadata challenge
    const unauth = await worker.fetch(new Request('https://mcp.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }),
    }), env);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('WWW-Authenticate')).toContain('resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp"');

    // Discovery metadata (RFC 9728 path-appended for /mcp + RFC 8414)
    const prm = await worker.fetch(new Request('https://mcp.test/.well-known/oauth-protected-resource/mcp'), env);
    expect(prm.status).toBe(200);
    expect(await prm.json()).toMatchObject({
      resource: 'https://mcp.test/mcp',
      authorization_servers: ['https://mcp.test'],
    });

    const asm = await worker.fetch(new Request('https://mcp.test/.well-known/oauth-authorization-server'), env);
    expect(asm.status).toBe(200);
    expect(await asm.json()).toMatchObject({
      authorization_endpoint: 'https://mcp.test/authorize',
      token_endpoint: 'https://mcp.test/token',
      registration_endpoint: 'https://mcp.test/register',
    });

    // 2. Dynamic Client Registration
    const regRes = await worker.fetch(new Request('https://mcp.test/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Test',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
      }),
    }), env);
    expect(regRes.status).toBe(201);
    const client = await regRes.json() as { client_id: string };
    expect(client.client_id).toBeTruthy();

    // 3. GET /authorize -> email form with browser-bound consent cookie
    const verifier = 'a'.repeat(48);
    const challenge = await pkceChallenge(verifier);
    const authUrl = new URL('https://mcp.test/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://claude.ai/api/mcp/auth_callback');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'xyz-state');
    authUrl.searchParams.set('scope', 'pantry:read grocery:read');
    authUrl.searchParams.set('resource', 'https://mcp.test/mcp');

    const step1 = await worker.fetch(new Request(authUrl), env);
    expect(step1.status).toBe(200);
    const cookie = cookieHeaderFrom(step1);
    expect(cookie).toContain('__Host-oauth-consent-');
    const step1Html = await step1.text();
    expect(step1Html).toContain('Claude Test');
    const handle = extractHidden(step1Html, 'handle');
    expect(handle).toBeTruthy();

    // 4. POST /authorize/otp -> sends OTP and renders consent form
    const otpForm = new FormData();
    otpForm.set('handle', handle);
    otpForm.set('email', 'chef@example.com');
    otpForm.set('client_name', 'Claude Test');
    otpForm.set('redirect_host', 'claude.ai');
    otpForm.set('requested_scopes', 'pantry:read grocery:read');
    const step2 = await worker.fetch(new Request('https://mcp.test/authorize/otp', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: otpForm,
    }), env);
    expect(step2.status).toBe(200);
    const step2Html = await step2.text();
    expect(step2Html).toContain('6-digit verification code');
    // The consent form asks for a time zone and fills it in from the browser.
    expect(step2Html).toContain('name="time_zone"');
    expect(step2Html).toContain('Intl.DateTimeFormat().resolvedOptions().timeZone');

    // 5. An unknown time zone is refused before the code is checked.
    const badZone = new FormData();
    badZone.set('handle', handle);
    badZone.set('email', 'chef@example.com');
    badZone.set('otp', '123456');
    badZone.set('time_zone', 'Mars/Olympus_Mons');
    badZone.append('scope', 'pantry:read');
    const badZoneRes = await worker.fetch(new Request('https://mcp.test/authorize/approve', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: badZone,
    }), env);
    expect(badZoneRes.status).toBe(400);
    const badZoneHtml = await badZoneRes.text();
    expect(badZoneHtml).toContain('Unknown time zone &quot;Mars/Olympus_Mons&quot;');
    expect(badZoneHtml).toContain('value="Mars/Olympus_Mons"');

    // 5a. Wrong OTP -> re-renders form without consuming handle
    const badApprove = new FormData();
    badApprove.set('handle', handle);
    badApprove.set('email', 'chef@example.com');
    badApprove.set('otp', '000000');
    badApprove.append('scope', 'pantry:read');
    const badRes = await worker.fetch(new Request('https://mcp.test/authorize/approve', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: badApprove,
    }), env);
    expect(badRes.status).toBe(400);
    expect(await badRes.text()).toContain('Invalid verification code');

    // 5b. Valid OTP + read-only pantry scope -> redirects with authorization code
    const approveForm = new FormData();
    approveForm.set('handle', handle);
    approveForm.set('email', 'chef@example.com');
    approveForm.set('otp', '123456');
    approveForm.set('time_zone', 'pacific/kiritimati');
    approveForm.append('scope', 'pantry:read');
    const approved = await worker.fetch(new Request('https://mcp.test/authorize/approve', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: approveForm,
    }), env);
    expect(approved.status).toBe(302);
    const redirect = new URL(approved.headers.get('Location')!);
    expect(redirect.origin + redirect.pathname).toBe('https://claude.ai/api/mcp/auth_callback');
    expect(redirect.searchParams.get('state')).toBe('xyz-state');
    const code = redirect.searchParams.get('code')!;
    expect(code).toBeTruthy();

    // 6. Exchange code + PKCE verifier at /token
    const tokenParams = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_verifier: verifier,
      resource: 'https://mcp.test/mcp',
    });
    const tokenRes = await worker.fetch(new Request('https://mcp.test/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenParams,
    }), env);
    expect(tokenRes.status).toBe(200);
    const tokenBody = await tokenRes.json() as { access_token: string; scope: string };
    expect(tokenBody.access_token).toBeTruthy();
    expect(tokenBody.scope).toBe('pantry:read');

    // 7. Call /mcp with OAuth access token -> only pantry:read tools are exposed!
    const listRes = await worker.fetch(new Request('https://mcp.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${tokenBody.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }), env);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { result: { tools: Array<{ name: string }> } };
    expect(listBody.result.tools.map((t) => t.name).sort()).toEqual(['pantry_history', 'pantry_list']);

    // Call pantry_list -> mints 5-min downstream JWT and calls USER_MGMT
    const callRes = await worker.fetch(new Request('https://mcp.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${tokenBody.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pantry_list', arguments: {} } }),
    }), env);
    expect(callRes.status).toBe(200);
    const callBody = await callRes.json() as { result: { structuredContent: { items: Array<{ name: string }> } } };
    expect(callBody.result.structuredContent.items[0].name).toBe('Milk');
    // "today" is the date in the time zone saved with the grant (UTC+14 here).
    expect((callBody.result.structuredContent as unknown as { today: string }).today)
      .toBe(isoDate(0, new Date(), 'Pacific/Kiritimati'));
    expect(authWorker.calls.some((c) => c.path === '/internal/agent-token')).toBe(true);

    // 8. Legacy Seasoned session JWT still works via resolveExternalToken (full tool list)
    const legacyJwt = await tokenFor('legacy-user');
    const legacyRes = await worker.fetch(new Request('https://mcp.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${legacyJwt}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    }), env);
    expect(legacyRes.status).toBe(200);
    const legacyBody = await legacyRes.json() as { result: { tools: Array<{ name: string }> } };
    expect(legacyBody.result.tools).toHaveLength(34);
  });

  it('handles consent denial cleanly and redirects with error=access_denied', async () => {
    const kv = memoryKv();
    const env = makeEnv({ OAUTH_KV: kv, MCP_RESOURCE_URL: 'https://mcp.test/mcp' });

    const regRes = await worker.fetch(new Request('https://mcp.test/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Decline App',
        redirect_uris: ['https://example.com/cb'],
        token_endpoint_auth_method: 'none',
      }),
    }), env);
    const client = await regRes.json() as { client_id: string };
    const challenge = await pkceChallenge('b'.repeat(48));

    const authUrl = new URL('https://mcp.test/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', 'https://example.com/cb');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'deny-state');

    const step1 = await worker.fetch(new Request(authUrl), env);
    const cookie = cookieHeaderFrom(step1);
    const handle = extractHidden(await step1.text(), 'handle');

    const denyForm = new FormData();
    denyForm.set('handle', handle);
    const denied = await worker.fetch(new Request('https://mcp.test/authorize/deny', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: denyForm,
    }), env);
    expect(denied.status).toBe(302);
    const loc = new URL(denied.headers.get('Location')!);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('state')).toBe('deny-state');
  });

  it('serves /health and 404 when OAuthProvider is active and validates bad email / empty scopes', async () => {
    const kv = memoryKv();
    const env = makeEnv({ OAUTH_KV: kv, MCP_RESOURCE_URL: 'https://mcp.test/mcp' });

    const health = await worker.fetch(new Request('https://mcp.test/health'), env);
    expect(health.status).toBe(200);

    const notFound = await worker.fetch(new Request('https://mcp.test/unknown'), env);
    expect(notFound.status).toBe(404);

    const badEmailForm = new FormData();
    badEmailForm.set('handle', 'h1');
    badEmailForm.set('email', 'not-an-email');
    const badEmail = await worker.fetch(new Request('https://mcp.test/authorize/otp', { method: 'POST', body: badEmailForm }), env);
    expect(badEmail.status).toBe(400);

    const noScopeForm = new FormData();
    noScopeForm.set('handle', 'h1');
    noScopeForm.set('email', 'a@b.com');
    noScopeForm.set('otp', '123456');
    const noScope = await worker.fetch(new Request('https://mcp.test/authorize/approve', { method: 'POST', body: noScopeForm }), env);
    expect(noScope.status).toBe(400);

    // CORS preflight on defaultHandler & apiHandler
    const optAuth = await worker.fetch(new Request('https://mcp.test/authorize', { method: 'OPTIONS' }), env);
    expect(optAuth.status).toBe(204);
    const optMcp = await worker.fetch(new Request('https://mcp.test/mcp', { method: 'OPTIONS' }), env);
    expect(optMcp.status).toBe(204);

    // Invalid external Bearer token falls through resolveExternalToken -> 401
    const badBearer = await worker.fetch(new Request('https://mcp.test/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer not.a.valid.jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }), env);
    expect(badBearer.status).toBe(401);
  });

  it('covers OAuth UI edge cases, loopback warning, error paths, and downstream minting failures', async () => {
    const kv = memoryKv();
    const failingAuth = fakeService({
      'POST /otp/generate': () => jsonResponse({ success: false, message: 'Rate limited' }, 429),
      'POST /internal/agent-token': () => jsonResponse({ success: false, message: 'Unauthorized internal caller' }, 401),
    });
    const envNoAuth = makeEnv({ OAUTH_KV: kv, MCP_RESOURCE_URL: 'https://mcp.test/mcp' });
    const envFailAuth = makeEnv({ OAUTH_KV: kv, AUTH_WORKER: failingAuth.binding, MCP_RESOURCE_URL: 'https://mcp.test/mcp' });

    // Missing OAUTH_PROVIDER on handleOAuthRoute directly -> 503
    const noProvider = await handleOAuthRoute(new Request('https://mcp.test/authorize'), envNoAuth);
    expect(noProvider?.status).toBe(503);

    // Invalid GET /authorize params -> AuthorizationError rendered as 400 HTML
    const badAuth = await worker.fetch(new Request('https://mcp.test/authorize?response_type=code'), envNoAuth);
    expect(badAuth.status).toBe(400);
    expect(await badAuth.text()).toContain('Could not complete authorization');

    // Method not allowed on /authorize/otp -> 405
    const wrongMethod = await worker.fetch(new Request('https://mcp.test/authorize/otp', { method: 'GET' }), envNoAuth);
    expect(wrongMethod.status).toBe(405);

    // Loopback redirect notice on GET /authorize
    const reg = await worker.fetch(new Request('https://mcp.test/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Local CLI',
        redirect_uris: ['http://127.0.0.1:8787/cb'],
        token_endpoint_auth_method: 'none',
      }),
    }), envNoAuth);
    const { client_id } = await reg.json() as { client_id: string };
    const challenge = await pkceChallenge('c'.repeat(48));
    const loopbackUrl = new URL('https://mcp.test/authorize');
    loopbackUrl.searchParams.set('response_type', 'code');
    loopbackUrl.searchParams.set('client_id', client_id);
    loopbackUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:8787/cb');
    loopbackUrl.searchParams.set('code_challenge', challenge);
    loopbackUrl.searchParams.set('code_challenge_method', 'S256');
    const loopbackPage = await worker.fetch(new Request(loopbackUrl), envNoAuth);
    expect(loopbackPage.status).toBe(200);
    expect(await loopbackPage.text()).toContain('Local app notice');

    // Missing handle on /authorize/otp, /authorize/approve, /authorize/deny
    expect((await worker.fetch(new Request('https://mcp.test/authorize/otp', { method: 'POST', body: new FormData() }), envNoAuth)).status).toBe(400);
    expect((await worker.fetch(new Request('https://mcp.test/authorize/approve', { method: 'POST', body: new FormData() }), envNoAuth)).status).toBe(400);
    expect((await worker.fetch(new Request('https://mcp.test/authorize/deny', { method: 'POST', body: new FormData() }), envNoAuth)).status).toBe(400);

    // /authorize/otp with missing AUTH_WORKER -> 503, and failing OTP -> 400
    const otpForm = new FormData();
    otpForm.set('handle', 'h1');
    otpForm.set('email', 'chef@example.com');
    expect((await worker.fetch(new Request('https://mcp.test/authorize/otp', { method: 'POST', body: otpForm }), envNoAuth)).status).toBe(503);
    const failedOtp = await worker.fetch(new Request('https://mcp.test/authorize/otp', { method: 'POST', body: otpForm }), envFailAuth);
    expect(failedOtp.status).toBe(400);
    expect(await failedOtp.text()).toContain('Rate limited');

    // /authorize/approve with bad OTP format -> 400, and missing AUTH_WORKER -> 503
    const badOtpFmt = new FormData();
    badOtpFmt.set('handle', 'h1');
    badOtpFmt.set('email', 'chef@example.com');
    badOtpFmt.set('otp', 'abc');
    badOtpFmt.append('scope', 'pantry:read');
    expect((await worker.fetch(new Request('https://mcp.test/authorize/approve', { method: 'POST', body: badOtpFmt }), envNoAuth)).status).toBe(400);

    const noAuthApprove = new FormData();
    noAuthApprove.set('handle', 'h1');
    noAuthApprove.set('email', 'chef@example.com');
    noAuthApprove.set('otp', '123456');
    noAuthApprove.append('scope', 'pantry:read');
    expect((await worker.fetch(new Request('https://mcp.test/authorize/approve', { method: 'POST', body: noAuthApprove }), envNoAuth)).status).toBe(503);

    // Downstream minting failures
    const props = { kind: 'oauth' as const, userId: 'u1', email: 'a@b.com', clientId: 'c1', scopes: ['pantry:read'] };
    expect(await mintDownstreamAgentToken(envNoAuth, props)).toMatchObject({ ok: false, status: 503 });
    expect(await mintDownstreamAgentToken(envFailAuth, props)).toMatchObject({ ok: false, status: 503, message: 'Unauthorized internal caller' });

    // Scope helper edge cases
    expect(isToolAllowed('pantry_list', null)).toBe(true);
    expect(isToolAllowed('unknown_tool', ['pantry:read'])).toBe(false);
    expect(isToolAllowed('pantry_record_usage', ['pantry:read'])).toBe(false);
    expect(isToolAllowed('pantry_record_usage', ['pantry:read', 'pantry:write'])).toBe(true);
    expect(isToolAllowed('pantry_batch_update_items', ['pantry:write'])).toBe(true);
    expect(isToolAllowed('pantry_batch_update_items', ['pantry:read'])).toBe(false);
  });
});

describe('mintDownstreamAgentToken scope mismatch', () => {
  const props = { kind: 'oauth' as const, userId: 'u1', email: 'u1@example.com', clientId: 'c1', scopes: ['recipes:write', 'profile:read'] };

  it('warns (scope names only) when auth-worker returns a token without a granted scope, but still mints it', async () => {
    const stale = fakeService({
      'POST /internal/agent-token': () => ({ success: true, token: 'secret-token-value', expiresAt: 1, scope: 'recipes:write' }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const minted = await mintDownstreamAgentToken(makeEnv({ AUTH_WORKER: stale.binding }), props);
      expect(minted).toMatchObject({ ok: true, token: 'secret-token-value' });
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('profile:read');
      expect(message).not.toContain('recipes:write');
      expect(message).not.toContain('secret-token-value');
    } finally {
      warn.mockRestore();
    }
  });

  it('stays quiet when every granted scope is present, or when auth-worker does not report scope', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const full = fakeService({ 'POST /internal/agent-token': () => ({ success: true, token: 't', scope: 'profile:read recipes:write' }) });
      expect((await mintDownstreamAgentToken(makeEnv({ AUTH_WORKER: full.binding }), props)).ok).toBe(true);
      const silent = fakeService({ 'POST /internal/agent-token': () => ({ success: true, token: 't' }) });
      expect((await mintDownstreamAgentToken(makeEnv({ AUTH_WORKER: silent.binding }), props)).ok).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
