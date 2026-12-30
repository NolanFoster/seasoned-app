import { describe, it, expect, beforeEach, vi } from 'vitest';
import app from '../../src/index';

// Mock environment with JWT_SECRET
const mockEnv = {
  OTP_KV: {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn()
  } as any,
  USER_MANAGEMENT_WORKER_URL: 'http://localhost:8787',
  ENVIRONMENT: 'preview' as const,
  JWT_SECRET: 'test-secret-key-for-jwt-signing-32-chars-long',
  FROM_EMAIL: 'test@example.com',
  send_email: {
    send: vi.fn().mockResolvedValue(undefined)
  }
};

describe('JWT Endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, data: { status: 'ACTIVE' } }),
    }));
  });

  describe('POST /auth/validate', () => {
    it('should validate a valid JWT token', async () => {
      // Create a valid token first
      const { JWTService } = await import('../../src/services/jwt-service');
      const jwtService = new JWTService(mockEnv);
      const tokenResult = await jwtService.createToken('test-user-id', 'test@example.com');
      
      expect(tokenResult.success).toBe(true);
      const token = tokenResult.token!;

      // Validate the token
      const request = new Request('http://localhost/auth/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(200);
      expect(result.success).toBe(true);
      expect(result.valid).toBe(true);
      expect(result.user.id).toBe('test-user-id');
      expect(result.user.email).toBe('test@example.com');
      expect(result.expiresAt).toBeDefined();
      expect(result.timeUntilExpiration).toBeGreaterThan(0);
    });

    it('should reject request without token', async () => {
      const request = new Request('http://localhost/auth/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(400);
      expect(result.success).toBe(false);
      expect(result.message).toBe('Token is required and must be a string');
    });

    it('should reject request with invalid token type', async () => {
      const request = new Request('http://localhost/auth/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 123 })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(400);
      expect(result.success).toBe(false);
      expect(result.message).toBe('Token is required and must be a string');
    });

    it('should reject invalid JWT tokens', async () => {
      const request = new Request('http://localhost/auth/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'invalid.jwt.token' })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(200);
      expect(result.success).toBe(false);
      expect(result.valid).toBe(false);
      expect(result.message).toBeDefined();
    });

    it('should reject valid tokens for suspended users', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true, data: { status: 'SUSPENDED' } }),
      }));
      const { JWTService } = await import('../../src/services/jwt-service');
      const tokenResult = await new JWTService(mockEnv).createToken('test-user-id', 'test@example.com');

      const response = await app.fetch(new Request('http://localhost/auth/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tokenResult.token }),
      }), mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(200);
      expect(result.success).toBe(false);
      expect(result.valid).toBe(false);
    });

    const validate = async (env = mockEnv) => {
      const { JWTService } = await import('../../src/services/jwt-service');
      const { token } = await new JWTService(mockEnv).createToken('test-user-id', 'test@example.com');
      const response = await app.fetch(new Request('http://localhost/auth/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }), env);
      return { status: response.status, body: await response.json() as any };
    };

    it('should reject valid tokens for users that no longer exist', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 404 })));
      expect(await validate()).toMatchObject({ status: 200, body: { success: false, valid: false } });
    });

    it('should answer 503 without a verdict when validation cannot be completed', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 500 })));
      const lookupFailed = await validate();
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
      const lookupThrew = await validate();
      const unconfigured = await validate({ ...mockEnv, JWT_SECRET: undefined as any });

      for (const result of [lookupFailed, lookupThrew, unconfigured]) {
        expect(result.status).toBe(503);
        expect(result.body.success).toBe(false);
        expect(result.body).not.toHaveProperty('valid');
      }
    });

    it('should reject expired JWT tokens', async () => {
      // Create a token that expires in 1 second
      const { JWTService } = await import('../../src/services/jwt-service');
      const jwtService = new JWTService(mockEnv);
      const tokenResult = await jwtService.createToken('test-user-id', 'test@example.com', 1);
      
      expect(tokenResult.success).toBe(true);
      const token = tokenResult.token!;

      // Wait for token to expire
      await new Promise(resolve => setTimeout(resolve, 1100));

      // Try to validate the expired token
      const request = new Request('http://localhost/auth/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(200);
      expect(result.success).toBe(false);
      expect(result.valid).toBe(false);
      expect(result.message).toBeDefined();
    });
  });

  describe('POST /auth/refresh', () => {
    it('should refresh a valid token that is close to expiration', async () => {
      // Create a token that expires in 30 minutes
      const { JWTService } = await import('../../src/services/jwt-service');
      const jwtService = new JWTService(mockEnv);
      const tokenResult = await jwtService.createToken('test-user-id', 'test@example.com', 1800);
      
      expect(tokenResult.success).toBe(true);
      const token = tokenResult.token!;

      // Refresh the token
      const request = new Request('http://localhost/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(200);
      expect(result.success).toBe(true);
      expect(result.message).toBe('Token refreshed successfully');
      expect(result.token).toBeDefined();
      expect(result.token).not.toBe(token); // Should be a new token
      expect(result.expiresIn).toBe(604800);
      expect(result.user.id).toBe('test-user-id');
      expect(result.user.email).toBe('test@example.com');
    });

    it('should reject request without token', async () => {
      const request = new Request('http://localhost/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(400);
      expect(result.success).toBe(false);
      expect(result.message).toBe('Token is required and must be a string');
    });

    it('should reject request with invalid token type', async () => {
      const request = new Request('http://localhost/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 123 })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(400);
      expect(result.success).toBe(false);
      expect(result.message).toBe('Token is required and must be a string');
    });

    it('should reject invalid JWT tokens', async () => {
      const request = new Request('http://localhost/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'invalid.jwt.token' })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(400);
      expect(result.success).toBe(false);
      expect(result.message).toBeDefined();
    });

    it('should refresh a valid token regardless of time until expiration', async () => {
      // Create a token that expires in 2 hours (sliding window refreshes any valid token)
      const { JWTService } = await import('../../src/services/jwt-service');
      const jwtService = new JWTService(mockEnv);
      const tokenResult = await jwtService.createToken('test-user-id', 'test@example.com', 7200);

      expect(tokenResult.success).toBe(true);
      const token = tokenResult.token!;

      // Refresh the token — sliding window allows refresh at any time
      const request = new Request('http://localhost/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(200);
      expect(result.success).toBe(true);
      expect(result.token).toBeDefined();
      expect(result.token).not.toBe(token);
      expect(result.expiresIn).toBe(604800);
    });

    it('should not refresh tokens for suspended users', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true, data: { status: 'SUSPENDED' } }),
      }));
      const { JWTService } = await import('../../src/services/jwt-service');
      const tokenResult = await new JWTService(mockEnv).createToken('test-user-id', 'test@example.com');

      const response = await app.fetch(new Request('http://localhost/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tokenResult.token }),
      }), mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(401);
      expect(result.success).toBe(false);
    });

    it('should reject expired tokens', async () => {
      // Create a token that expires in 1 second
      const { JWTService } = await import('../../src/services/jwt-service');
      const jwtService = new JWTService(mockEnv);
      const tokenResult = await jwtService.createToken('test-user-id', 'test@example.com', 1);
      
      expect(tokenResult.success).toBe(true);
      const token = tokenResult.token!;

      // Wait for token to expire
      await new Promise(resolve => setTimeout(resolve, 1100));

      // Try to refresh the expired token
      const request = new Request('http://localhost/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });

      const response = await app.fetch(request, mockEnv);
      const result = await response.json() as any;

      expect(response.status).toBe(400);
      expect(result.success).toBe(false);
      expect(result.message).toBeDefined();
    });
  });

  describe('POST /internal/agent-token', () => {
    it('requires internal auth outside development and mints a short-lived scoped JWT', async () => {
      const prodEnv = { ...mockEnv, ENVIRONMENT: 'production' as const, MCP_INTERNAL_TOKEN: 'internal-secret-123' };

      const forbidden = await app.fetch(new Request('http://localhost/internal/agent-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'u1', email: 'a@b.com', clientId: 'c1', scopes: ['pantry:read'] }),
      }), prodEnv);
      expect(forbidden.status).toBe(403);

      const minted = await app.fetch(new Request('http://localhost/internal/agent-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Auth': 'internal-secret-123' },
        body: JSON.stringify({ userId: 'u1', email: 'a@b.com', clientId: 'claude', scopes: ['pantry:read', 'grocery:write'] }),
      }), prodEnv);
      expect(minted.status).toBe(200);
      const data = await minted.json() as any;
      expect(data.success).toBe(true);
      expect(data.scope).toBe('pantry:read grocery:write');
      expect(data.act).toEqual({ sub: 'mcp:claude' });
      expect(typeof data.token).toBe('string');

      const badInput = await app.fetch(new Request('http://localhost/internal/agent-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Auth': 'internal-secret-123' },
        body: JSON.stringify({ userId: 'u1', email: 'a@b.com', clientId: 'claude', scopes: [] }),
      }), prodEnv);
      expect(badInput.status).toBe(400);
    });
  });
});
