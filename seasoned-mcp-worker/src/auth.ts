import { jwtVerify } from 'jose';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { Env } from './env';

// Must match auth-worker's issued tokens and user-management-worker's checks.
export const JWT_ISSUER = 'auth-worker.nolanfoster.workers.dev';
export const JWT_AUDIENCE = 'seasoned-app';

export type AuthResult =
  | { ok: true; auth: AuthInfo & { extra: { userId: string } } }
  | { ok: false; status: 401 | 503; message: string };

/**
 * v1 authentication: the caller presents the same Seasoned access token the
 * app uses (`Authorization: Bearer <jwt>`). The token is verified here so a
 * caller without one cannot reach any tool, including tools whose backends are
 * public, and is then forwarded unchanged to user-management-worker, which
 * verifies it again and scopes every query to its subject.
 *
 * The OAuth 2.1 flow with scoped, short-lived agent tokens (docs/AGENT_MCP.md
 * §3) replaces this; tool handlers already read identity only from AuthInfo,
 * so they will not change.
 */
export async function authenticate(request: Request, env: Env): Promise<AuthResult> {
  if (!env.JWT_SECRET) return { ok: false, status: 503, message: 'Authentication is not configured on this deployment' };
  const header = request.headers.get('Authorization') ?? '';
  if (!header.startsWith('Bearer ')) return { ok: false, status: 401, message: 'Send a Seasoned access token as a Bearer token' };
  const token = header.slice('Bearer '.length).trim();
  if (!token || token.length > 4096) return { ok: false, status: 401, message: 'Invalid access token' };
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(env.JWT_SECRET), {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      algorithms: ['HS256'],
    });
    if (typeof payload.sub !== 'string' || !payload.sub) return { ok: false, status: 401, message: 'Invalid access token' };
    return {
      ok: true,
      auth: {
        token,
        clientId: 'seasoned-session',
        scopes: [],
        expiresAt: typeof payload.exp === 'number' ? payload.exp : undefined,
        extra: { userId: payload.sub },
      },
    };
  } catch {
    return { ok: false, status: 401, message: 'Invalid or expired access token' };
  }
}
