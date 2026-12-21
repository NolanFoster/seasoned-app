import type { Env } from '../types/env';

// Calls user-management-worker through the USER_MGMT service binding when one
// is configured, falling back to USER_MANAGEMENT_WORKER_URL otherwise.
// When auth-worker is served from workers.dev, its fetches to another Worker's
// workers.dev URL on the same account never arrive (Cloudflare's same-account
// subrequest block, error 1042), so those environments need the binding.
// Production is served from a custom domain and reaches the public URL fine.
export function fetchUserManagement(env: Env, path: string, init?: RequestInit): Promise<Response> {
  const url = `${env.USER_MANAGEMENT_WORKER_URL}${path}`;
  if (env.USER_MGMT) return env.USER_MGMT.fetch(url, init);
  return fetch(url, init);
}
