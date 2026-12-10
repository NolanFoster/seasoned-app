import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SignJWT } from 'jose';
import worker from '../src/index';
import { JWT_AUDIENCE, JWT_ISSUER } from '../src/auth';
import type { Env } from '../src/env';

export const SECRET = 'test-secret-that-is-long-enough-for-hs256';

export async function tokenFor(userId = 'user-a', { secret = SECRET, expiresIn = '1h' } = {}) {
  return new SignJWT({ email: `${userId}@example.com` })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(new TextEncoder().encode(secret));
}

export type Recorded = { method: string; path: string; body: any; authorization: string | null };
type Handler = (request: { method: string; path: string; body: any }) => unknown | Response;

/**
 * A service-binding stand-in. Routes are "METHOD /path" (query string
 * excluded); a handler returns a JSON body (status 200) or a Response.
 */
export function fakeService(routes: Record<string, Handler>) {
  const calls: Recorded[] = [];
  const binding = {
    async fetch(input: Request) {
      const url = new URL(input.url);
      const text = await input.text();
      const body = text ? JSON.parse(text) : undefined;
      calls.push({ method: input.method, path: url.pathname + url.search, body, authorization: input.headers.get('Authorization') });
      const handler = routes[`${input.method} ${url.pathname}`];
      if (!handler) return new Response(JSON.stringify({ success: false, message: `no fake for ${input.method} ${url.pathname}` }), { status: 404 });
      const result = await handler({ method: input.method, path: url.pathname + url.search, body });
      return result instanceof Response ? result : new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
    },
  };
  return { binding: binding as unknown as Fetcher, calls };
}

export function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export function makeEnv(overrides: Partial<Env> = {}): Env {
  const empty = fakeService({}).binding;
  return { USER_MGMT: empty, RECIPE_SAVE: empty, SEARCH_DB: empty, JWT_SECRET: SECRET, ENVIRONMENT: 'test', ...overrides };
}

/** A real MCP client speaking Streamable HTTP to the worker's fetch handler, in-process. */
export async function connect(env: Env, token?: string) {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('https://mcp.test/mcp'), {
    fetch: (url, init) => worker.fetch(new Request(url, init), env),
    requestInit: { headers: { Authorization: `Bearer ${token ?? (await tokenFor())}` } },
  });
  await client.connect(transport);
  return client;
}

/** Calls a tool and returns its parsed JSON payload (the text after the summary line). */
export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
  const split = text.indexOf('\n\n');
  const summary = split >= 0 ? text.slice(0, split) : text;
  let data: any;
  try {
    data = split >= 0 ? JSON.parse(text.slice(split + 2)) : undefined;
  } catch {
    data = undefined;
  }
  return { isError: Boolean(result.isError), summary, data, text };
}
