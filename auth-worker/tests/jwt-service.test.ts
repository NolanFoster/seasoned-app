import { describe, it, expect, beforeEach, vi } from 'vitest';
import { JWTService, CustomJWTPayload } from '../src/services/jwt-service';

// Mock environment
const mockEnv = {
  JWT_SECRET: 'test-secret-key-for-jwt-signing-32-chars-long',
  OTP_KV: {} as any,
  ENVIRONMENT: 'development' as const,
  USER_MANAGEMENT_WORKER_URL: 'http://localhost:8787',
  FROM_EMAIL: 'test@example.com',
  send_email: {
    send: vi.fn().mockResolvedValue(undefined)
  }
};

describe('JWTService', () => {
  let jwtService: JWTService;

  beforeEach(() => {
    jwtService = new JWTService(mockEnv);
  });

  describe('constructor', () => {
    it('should throw error when JWT_SECRET is missing', () => {
      expect(() => {
        new JWTService({
          ...mockEnv,
          JWT_SECRET: undefined as any
        });
      }).toThrow('JWT_SECRET not configured');
    });

    it('should initialize with valid JWT_SECRET', () => {
      expect(jwtService).toBeInstanceOf(JWTService);
    });
  });

  describe('createToken', () => {
    it('should create a valid JWT token', async () => {
      const userId = 'test-user-id';
      const email = 'test@example.com';
      const expiresIn = 3600; // 1 hour

      const result = await jwtService.createToken(userId, email, expiresIn);

      expect(result.success).toBe(true);
      expect(result.token).toBeDefined();
      expect(result.payload).toBeDefined();
      expect(result.payload?.sub).toBe(userId);
      expect(result.payload?.email).toBe(email);
      expect(result.payload?.aud).toBe('seasoned-app');
      expect(result.payload?.iss).toBe('auth-worker.nolanfoster.workers.dev');
    });

    it('should create token with default expiration (24 hours)', async () => {
      const userId = 'test-user-id';
      const email = 'test@example.com';

      const result = await jwtService.createToken(userId, email);

      expect(result.success).toBe(true);
      expect(result.payload?.exp).toBeGreaterThan(result.payload!.iat + 86399); // 24 hours - 1 second
      expect(result.payload?.exp).toBeLessThanOrEqual(result.payload!.iat + 86401); // 24 hours + 1 second
    });

    it('should generate unique JWT IDs for different tokens', async () => {
      const userId = 'test-user-id';
      const email = 'test@example.com';

      const result1 = await jwtService.createToken(userId, email);
      const result2 = await jwtService.createToken(userId, email);

      expect(result1.success).toBe(true);
      expect(result2.success).toBe(true);
      expect(result1.payload?.jti).not.toBe(result2.payload?.jti);
    });
  });

  describe('verifyToken', () => {
    it('should verify a valid token', async () => {
      const userId = 'test-user-id';
      const email = 'test@example.com';

      const createResult = await jwtService.createToken(userId, email);
      expect(createResult.success).toBe(true);

      const verifyResult = await jwtService.verifyToken(createResult.token!);
      
      expect(verifyResult.success).toBe(true);
      expect(verifyResult.payload?.sub).toBe(userId);
      expect(verifyResult.payload?.email).toBe(email);
    });

    it('should reject invalid tokens', async () => {
      const verifyResult = await jwtService.verifyToken('invalid-token');
      
      expect(verifyResult.success).toBe(false);
      expect(verifyResult.error).toBeDefined();
    });

    it('should reject tokens with wrong signature', async () => {
      // Create token with different secret
      const differentEnv = {
        ...mockEnv,
        JWT_SECRET: 'different-secret-key-for-jwt-signing-32-chars'
      };
      const differentService = new JWTService(differentEnv);
      
      const token = await differentService.createToken('test-user', 'test@example.com');
      expect(token.success).toBe(true);

      // Try to verify with original service
      const verifyResult = await jwtService.verifyToken(token.token!);
      
      expect(verifyResult.success).toBe(false);
      expect(verifyResult.error).toBeDefined();
    });

    it('should reject expired tokens', async () => {
      const userId = 'test-user-id';
      const email = 'test@example.com';
      const expiresIn = 1; // 1 second

      const createResult = await jwtService.createToken(userId, email, expiresIn);
      expect(createResult.success).toBe(true);

      // Wait for token to expire
      await new Promise(resolve => setTimeout(resolve, 1100));

      const verifyResult = await jwtService.verifyToken(createResult.token!);
      
      expect(verifyResult.success).toBe(false);
      expect(verifyResult.error).toBeDefined();
    });
  });

  describe('decodeToken', () => {
    it('should decode token without verification', async () => {
      const userId = 'test-user-id';
      const email = 'test@example.com';

      const createResult = await jwtService.createToken(userId, email);
      expect(createResult.success).toBe(true);

      const decodeResult = jwtService.decodeToken(createResult.token!);
      
      expect(decodeResult.success).toBe(true);
      expect(decodeResult.payload?.sub).toBe(userId);
      expect(decodeResult.payload?.email).toBe(email);
    });

    it('should decode invalid format tokens', () => {
      const decodeResult = jwtService.decodeToken('invalid.format.token');
      
      expect(decodeResult.success).toBe(false);
      expect(decodeResult.error).toBeDefined();
    });
  });

  describe('token expiration utilities', () => {
    it('should correctly identify expired tokens', () => {
      const payload: CustomJWTPayload = {
        sub: 'test-user',
        email: 'test@example.com',
        iat: Math.floor(Date.now() / 1000) - 3600, // 1 hour ago
        exp: Math.floor(Date.now() / 1000) - 1800, // 30 minutes ago
        jti: 'test-jti',
        aud: 'seasoned-app',
        iss: 'auth-worker.nolanfoster.workers.dev'
      };

      expect(jwtService.isTokenExpired(payload)).toBe(true);
    });

    it('should correctly identify valid tokens', () => {
      const payload: CustomJWTPayload = {
        sub: 'test-user',
        email: 'test@example.com',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600, // 1 hour from now
        jti: 'test-jti',
        aud: 'seasoned-app',
        iss: 'auth-worker.nolanfoster.workers.dev'
      };

      expect(jwtService.isTokenExpired(payload)).toBe(false);
    });

    it('should calculate correct time until expiration', () => {
      const now = Math.floor(Date.now() / 1000);
      const payload: CustomJWTPayload = {
        sub: 'test-user',
        email: 'test@example.com',
        iat: now,
        exp: now + 3600, // 1 hour from now
        jti: 'test-jti',
        aud: 'seasoned-app',
        iss: 'auth-worker.nolanfoster.workers.dev'
      };

      const timeUntilExpiration = jwtService.getTimeUntilExpiration(payload);
      expect(timeUntilExpiration).toBeGreaterThan(3590); // Within 10 seconds of 3600
      expect(timeUntilExpiration).toBeLessThanOrEqual(3600);
    });

    it('should return 0 for expired tokens', () => {
      const payload: CustomJWTPayload = {
        sub: 'test-user',
        email: 'test@example.com',
        iat: Math.floor(Date.now() / 1000) - 3600, // 1 hour ago
        exp: Math.floor(Date.now() / 1000) - 1800, // 30 minutes ago
        jti: 'test-jti',
        aud: 'seasoned-app',
        iss: 'auth-worker.nolanfoster.workers.dev'
      };

      expect(jwtService.getTimeUntilExpiration(payload)).toBe(0);
    });
  });

  describe('createAgentToken', () => {
    it('mints a short-lived scoped JWT with act claim and clamps TTL to 300s', async () => {
      const result = await jwtService.createAgentToken(
        'user-hash-1',
        'chef@example.com',
        ['pantry:read', 'grocery:write', 'invalid:scope'],
        'mcp:claude-client',
        9999,
      );
      expect(result.success).toBe(true);
      expect(result.token).toBeDefined();
      expect(result.payload?.scope).toBe('pantry:read grocery:write');
      expect(result.payload?.act).toEqual({ sub: 'mcp:claude-client' });
      expect((result.payload!.exp - result.payload!.iat)).toBe(300);

      const verified = await jwtService.verifyToken(result.token!);
      expect(verified.success).toBe(true);
      expect(verified.payload?.act).toEqual({ sub: 'mcp:claude-client' });
    });

    it('rejects empty or invalid scopes and missing actor', async () => {
      const noScopes = await jwtService.createAgentToken('u1', 'a@b.com', ['bogus'], 'mcp:c1');
      expect(noScopes.success).toBe(false);
      const noActor = await jwtService.createAgentToken('u1', 'a@b.com', ['pantry:read'], '');
      expect(noActor.success).toBe(false);
    });

    it('mints profile:read, which seasoned-mcp-worker uses to apply saved allergies when generating recipes', async () => {
      const result = await jwtService.createAgentToken('u1', 'a@b.com', ['recipes:write', 'profile:read'], 'mcp:c1');
      expect(result.success).toBe(true);
      expect(result.payload?.scope).toBe('recipes:write profile:read');
    });

    it('warns when dropping unknown scopes (stale AGENT_SCOPES would drop profile:read the same way)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await jwtService.createAgentToken(
          'u1',
          'a@b.com',
          ['recipes:write', 'profile:read', 'not:a-real-scope'],
          'mcp:c1',
        );
        expect(result.success).toBe(true);
        expect(result.payload?.scope).toBe('recipes:write profile:read');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('not:a-real-scope');
        expect(String(warn.mock.calls[0][0])).not.toContain('profile:read');
      } finally {
        warn.mockRestore();
      }
    });
  });
});
