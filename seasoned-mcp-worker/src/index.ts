import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { authenticate, mintDownstreamAgentToken, verifySessionJwt, type McpAuthProps } from './auth';
import type { Env } from './env';
import { handleOAuthRoute } from './oauth-ui';
import { MCP_SCOPES } from './scopes';
import { createServer, SERVER_INFO } from './server';
import { DEFAULT_TIME_ZONE, normalizeTimeZone } from './text';

const DEFAULT_RESOURCE_URL = 'https://mcp.seasonedapp.com/mcp';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS, ...headers },
  });
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function runMcpRequest(
  request: Request,
  env: Env,
  downstreamToken: string,
  authInfo: AuthInfo,
  grantedScopes: readonly string[] | null,
  timeZone?: string,
): Promise<Response> {
  // Stateless: no MCP session to keep between requests, so each request gets
  // its own server and transport. All state lives in the backends.
  const userId = String((authInfo.extra as { userId?: unknown } | undefined)?.userId ?? 'anonymous');
  const server = createServer(env, downstreamToken, () => new Date(), grantedScopes, userId, normalizeTimeZone(timeZone) ?? DEFAULT_TIME_ZONE);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return withCors(await transport.handleRequest(request, { authInfo }));
  } finally {
    // JSON responses are complete once handleRequest resolves.
    await server.close();
  }
}

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    const props = (ctx as ExecutionContext<McpAuthProps | undefined>).props;
    if (!props) {
      return json({ jsonrpc: '2.0', error: { code: -32001, message: 'Authentication required' }, id: null }, 401);
    }
    if (props.kind === 'session') {
      return runMcpRequest(
        request,
        env,
        props.token,
        { token: props.token, clientId: 'seasoned-session', scopes: [], extra: { userId: props.userId } },
        null,
      );
    }
    const minted = await mintDownstreamAgentToken(env, props);
    if (!minted.ok) {
      return json({ jsonrpc: '2.0', error: { code: -32001, message: minted.message }, id: null }, minted.status);
    }
    return runMcpRequest(
      request,
      env,
      minted.token,
      {
        token: minted.token,
        clientId: props.clientId,
        scopes: props.scopes,
        expiresAt: minted.expiresAt,
        extra: { userId: props.userId, email: props.email },
      },
      props.scopes,
      props.timeZone,
    );
  },
};

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (pathname === '/health') return json({ status: 'ok', server: SERVER_INFO, environment: env.ENVIRONMENT ?? 'unknown' });
    const oauthResponse = await handleOAuthRoute(request, env);
    if (oauthResponse) return oauthResponse;
    return json({ error: 'Not found. The MCP endpoint is /mcp.' }, 404);
  },
};

const providerCache = new Map<string, OAuthProvider<Env>>();

function getProvider(resourceUrl: string): OAuthProvider<Env> {
  let provider = providerCache.get(resourceUrl);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler,
      defaultHandler,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      scopesSupported: [...MCP_SCOPES],
      allowPrivateUseRedirectUris: true,
      accessTokenTTL: 3600,
      refreshTokenTTL: 2_592_000,
      resourceMetadata: {
        resource: resourceUrl,
        resource_name: 'Seasoned Kitchen MCP',
      },
      async resolveExternalToken({ token, env }) {
        const verified = await verifySessionJwt(token, env);
        if (!verified) return null;
        return {
          audience: resourceUrl,
          props: { kind: 'session', userId: verified.userId, token } satisfies McpAuthProps,
        };
      },
    });
    providerCache.set(resourceUrl, provider);
  }
  return provider;
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    if (env.OAUTH_KV) {
      const resourceUrl = env.MCP_RESOURCE_URL || DEFAULT_RESOURCE_URL;
      const executionCtx = ctx ?? ({ waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
      return getProvider(resourceUrl).fetch(request, env, executionCtx);
    }

    // Fallback when OAUTH_KV is unbound (local dev / unit tests without KV):
    // direct Bearer session JWT auth.
    const { pathname } = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (pathname === '/health') return json({ status: 'ok', server: SERVER_INFO, environment: env.ENVIRONMENT ?? 'unknown' });
    if (pathname !== '/mcp') return json({ error: 'Not found. The MCP endpoint is /mcp.' }, 404);

    const auth = await authenticate(request, env);
    if (!auth.ok) {
      return json(
        { jsonrpc: '2.0', error: { code: -32001, message: auth.message }, id: null },
        auth.status,
        auth.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="seasoned-mcp"' } : {},
      );
    }
    return runMcpRequest(request, env, auth.auth.token, auth.auth, null);
  },
};
