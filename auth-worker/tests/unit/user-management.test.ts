import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchUserManagement } from '@/utils/user-management';
import type { Env } from '@/types/env';

const baseEnv = {
  OTP_KV: {} as KVNamespace,
  USER_MANAGEMENT_WORKER_URL: 'https://user-management-worker-staging.example.workers.dev',
  ENVIRONMENT: 'staging',
  JWT_SECRET: 'test-jwt-secret',
  send_email: { send: async () => {} },
} as Env;

describe('fetchUserManagement', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the USER_MGMT service binding when configured', async () => {
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const bindingFetch = vi.fn(async () => new Response('ok'));
    const env = { ...baseEnv, USER_MGMT: { fetch: bindingFetch } as unknown as Fetcher };

    const init = { method: 'POST', body: '{}' };
    await fetchUserManagement(env, '/users', init);

    expect(bindingFetch).toHaveBeenCalledWith(
      'https://user-management-worker-staging.example.workers.dev/users',
      init,
    );
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('falls back to the public URL without a binding', async () => {
    const globalFetch = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', globalFetch);

    await fetchUserManagement(baseEnv, '/health');

    expect(globalFetch).toHaveBeenCalledWith(
      'https://user-management-worker-staging.example.workers.dev/health',
      undefined,
    );
  });
});
