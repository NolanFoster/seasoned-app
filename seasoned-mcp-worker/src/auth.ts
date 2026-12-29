import { jwtVerify } from 'jose';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { Env } from './env';

// Must match auth-worker's issued tokens and user-management-worker's checks.
export const JWT_ISSUER = 'auth-worker.nolanfoster.workers.dev';
export const JWT_AUDIENCE = 'seasoned-app';

export type AuthResult =
  | { ok: true; auth: AuthInfo & { extra: { userId: string } } }
  | { ok: false; status: 401 | 503; message: string };

export interface OAuthGrantProps {
  kind: 'oauth';
  userId: string;
  email: string;
  clientId: string;
  scopes: string[];
  /**
   * IANA time zone chosen on the consent page, which decides the calendar day
   * tools treat as "today". Absent on grants made before the setting existed.
   */
  timeZone?: string;
}

export interface SessionJwtProps {
  kind: 'session';
  userId: string;
  token: string;
}

export type McpAuthProps = OAuthGrantProps | SessionJwtProps;

/** Verify a legacy Seasoned session JWT issued by auth-worker. */
export async function verifySessionJwt(
  token: string,
  env: Env,
): Promise<{ userId: string; expiresAt?: number } | null> {
  if (!env.JWT_SECRET || !token || token.length > 4096) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(env.JWT_SECRET), {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      algorithms: ['HS256'],
    });
    if (typeof payload.sub !== 'string' || !payload.sub) return null;
    return {
      userId: payload.sub,
      expiresAt: typeof payload.exp === 'number' ? payload.exp : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Direct Bearer JWT verification used when OAuth KV is not configured (e.g.
 * local dev / unit tests without KV). Production uses OAuthProvider with
 * resolveExternalToken falling back to verifySessionJwt for v1 tokens.
 */
export async function authenticate(request: Request, env: Env): Promise<AuthResult> {
  if (!env.JWT_SECRET) return { ok: false, status: 503, message: 'Authentication is not configured on this deployment' };
  const header = request.headers.get('Authorization') ?? '';
  if (!header.startsWith('Bearer ')) return { ok: false, status: 401, message: 'Send a Seasoned access token as a Bearer token' };
  const token = header.slice('Bearer '.length).trim();
  const verified = await verifySessionJwt(token, env);
  if (!verified) return { ok: false, status: 401, message: 'Invalid or expired access token' };
  return {
    ok: true,
    auth: {
      token,
      clientId: 'seasoned-session',
      scopes: [],
      expiresAt: verified.expiresAt,
      extra: { userId: verified.userId },
    },
  };
}

/**
 * Ask auth-worker over the AUTH_WORKER service binding to mint a short-lived
 * (<= 5 min) downstream JWT carrying the user's id, granted scopes, and
 * act: { sub: "mcp:<client_id>" }. Only auth-worker needs JWT_SECRET for OAuth.
 */
export async function mintDownstreamAgentToken(
  env: Env,
  props: OAuthGrantProps,
): Promise<{ ok: true; token: string; expiresAt?: number } | { ok: false; status: 503; message: string }> {
  if (!env.AUTH_WORKER) {
    return { ok: false, status: 503, message: 'AUTH_WORKER binding is not configured on this deployment' };
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (env.MCP_INTERNAL_TOKEN) headers['X-Internal-Auth'] = env.MCP_INTERNAL_TOKEN;

  const response = await env.AUTH_WORKER.fetch(new Request('https://auth-worker.internal/internal/agent-token', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      userId: props.userId,
      email: props.email,
      clientId: props.clientId,
      scopes: props.scopes,
      expiresIn: 300,
    }),
  }));

  const body = await response.json().catch(() => ({})) as { success?: boolean; token?: string; expiresAt?: number; message?: string; scope?: string };
  if (!response.ok || !body.success || !body.token) {
    return { ok: false, status: 503, message: body.message || 'Unable to mint downstream agent token' };
  }
  warnOnDroppedScopes(props, body.scope);
  return { ok: true, token: body.token, expiresAt: body.expiresAt };
}

/**
 * auth-worker silently drops scopes it does not know, so an auth-worker that is
 * older than this worker hands back a token without them while the grant still
 * lists them. Tools that need such a scope then fail with an opaque 403 from
 * user-management-worker. Log the mismatch (scope names only, never the token)
 * so it can be spotted in the worker logs.
 */
function warnOnDroppedScopes(props: OAuthGrantProps, returnedScope: unknown): void {
  if (typeof returnedScope !== 'string') return;
  const returned = new Set(returnedScope.split(/\s+/).filter(Boolean));
  const dropped = props.scopes.filter((scope) => !returned.has(scope));
  if (dropped.length > 0) {
    console.warn(`auth-worker minted a downstream token without granted scope(s): ${dropped.join(', ')}. Deploy auth-worker before seasoned-mcp-worker when MCP_SCOPES gains a scope.`);
  }
}
