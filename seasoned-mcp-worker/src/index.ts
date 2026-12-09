import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { authenticate } from './auth';
import type { Env } from './env';
import { createServer, SERVER_INFO } from './server';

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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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

    // Stateless: no MCP session to keep between requests, so each request gets
    // its own server and transport. All state lives in the backends.
    const server = createServer(env, auth.auth.token);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return withCors(await transport.handleRequest(request, { authInfo: auth.auth }));
    } finally {
      // JSON responses are complete once handleRequest resolves.
      await server.close();
    }
  },
};
