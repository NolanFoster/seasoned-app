/**
 * JWT Service for handling authentication tokens
 * Follows security best practices for JWT implementation
 */

import { SignJWT, jwtVerify, decodeJwt } from 'jose';
import { Env } from '../types/env';

export const AGENT_SCOPES = [
  'pantry:read',
  'pantry:write',
  'plan:read',
  'plan:write',
  'grocery:read',
  'grocery:write',
  'recipes:read',
  'recipes:write',
  'profile:read',
] as const;

export type AgentScope = (typeof AGENT_SCOPES)[number];
const AGENT_SCOPE_SET = new Set<string>(AGENT_SCOPES);
export const MAX_AGENT_TOKEN_TTL_SECONDS = 300;

export interface CustomJWTPayload {
  sub: string; // Subject (user ID)
  email: string; // User's email
  iat: number; // Issued at
  exp: number; // Expiration time
  jti: string; // JWT ID (unique identifier)
  aud: string; // Audience
  iss: string; // Issuer
  scope?: string; // Space-separated OAuth scopes (agent tokens)
  act?: { sub: string }; // Acting client identity, e.g. { sub: "mcp:<client_id>" }
}

export interface JWTResult {
  success: boolean;
  token?: string;
  payload?: CustomJWTPayload;
  error?: string;
}

export class JWTService {
  private secret: Uint8Array;
  private issuer: string;
  private audience: string;

  constructor(env: Env) {
    if (!env.JWT_SECRET) {
      throw new Error('JWT_SECRET not configured');
    }
    if ((env.ENVIRONMENT === 'staging' || env.ENVIRONMENT === 'production') && env.JWT_SECRET.length < 32) {
      throw new Error('JWT_SECRET must be at least 32 characters outside development and preview');
    }

    // Convert secret to Uint8Array for jose library
    this.secret = new TextEncoder().encode(env.JWT_SECRET);
    
    // Set issuer and audience for security
    this.issuer = 'auth-worker.nolanfoster.workers.dev';
    this.audience = 'seasoned-app';
  }

  /**
   * Create a JWT token for a user
   * @param userId - The user's ID (email hash)
   * @param email - The user's email address
   * @param expiresIn - Token expiration time in seconds (default: 24 hours)
   * @returns Promise<JWTResult>
   */
  async createToken(userId: string, email: string, expiresIn: number = 86400): Promise<JWTResult> {
    try {
      const now = Math.floor(Date.now() / 1000);
      const exp = now + expiresIn;

      const payload = {
        sub: userId,
        email: email,
        iat: now,
        exp: exp,
        jti: this.generateJWTId(),
        aud: this.audience,
        iss: this.issuer
      };

      const token = await new SignJWT(payload)
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuedAt(now)
        .setExpirationTime(exp)
        .setIssuer(this.issuer)
        .setAudience(this.audience)
        .setJti(payload.jti)
        .sign(this.secret);

      return {
        success: true,
        token,
        payload: payload as CustomJWTPayload
      };
    } catch (error) {
      console.error('Error creating JWT token:', error);
      return {
        success: false,
        error: 'Failed to create authentication token'
      };
    }
  }

  /**
   * Mint a short-lived (<= 5 min), scoped downstream JWT for an MCP agent
   * acting on behalf of a signed-in Seasoned user.
   */
  async createAgentToken(
    userId: string,
    email: string,
    scopes: string[],
    actorSub: string,
    expiresInSeconds: number = MAX_AGENT_TOKEN_TTL_SECONDS,
  ): Promise<JWTResult> {
    const uniqueRequested = [...new Set(scopes)];
    const validScopes = uniqueRequested.filter((s) => AGENT_SCOPE_SET.has(s));
    const droppedScopes = uniqueRequested.filter((s) => !AGENT_SCOPE_SET.has(s));
    // Unknown scopes are dropped (not rejected) so older auth-workers stay
    // forward-compatible — but a stale deploy that omits a real AGENT_SCOPE
    // (e.g. profile:read) then mints tokens that fail user-management checks.
    // Log the names only so operators can spot the mismatch in wrangler tail.
    if (droppedScopes.length > 0) {
      console.warn(`createAgentToken dropped unknown scope(s): ${droppedScopes.join(', ')}`);
    }
    if (validScopes.length === 0) {
      return { success: false, error: 'At least one valid agent scope is required' };
    }
    if (!actorSub || !actorSub.trim()) {
      return { success: false, error: 'Actor subject is required' };
    }
    const ttl = Math.max(30, Math.min(MAX_AGENT_TOKEN_TTL_SECONDS, Math.floor(expiresInSeconds || MAX_AGENT_TOKEN_TTL_SECONDS)));
    try {
      const now = Math.floor(Date.now() / 1000);
      const exp = now + ttl;
      const jti = this.generateJWTId();
      const scope = validScopes.join(' ');
      const act = { sub: actorSub.trim().slice(0, 120) };
      const payload: CustomJWTPayload = {
        sub: userId,
        email,
        iat: now,
        exp,
        jti,
        aud: this.audience,
        iss: this.issuer,
        scope,
        act,
      };
      const token = await new SignJWT(payload as unknown as Record<string, unknown>)
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuedAt(now)
        .setExpirationTime(exp)
        .setIssuer(this.issuer)
        .setAudience(this.audience)
        .setJti(jti)
        .sign(this.secret);
      return { success: true, token, payload };
    } catch (error) {
      console.error('Error creating agent JWT token:', error);
      return { success: false, error: 'Failed to create agent token' };
    }
  }

  /**
   * Verify and decode a JWT token
   * @param token - The JWT token to verify
   * @returns Promise<JWTResult>
   */
  async verifyToken(token: string): Promise<JWTResult> {
    try {
      const { payload } = await jwtVerify(token, this.secret, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ['HS256']
      });

      // Type assertion with validation
      const customPayload = payload as any;
      if (customPayload.email && customPayload.sub) {
        return {
          success: true,
          payload: customPayload as CustomJWTPayload
        };
      } else {
        throw new Error('Invalid payload structure');
      }
    } catch (error) {
      console.error('Error verifying JWT token:', error);
      return {
        success: false,
        error: 'Invalid or expired authentication token'
      };
    }
  }

  /**
   * Decode a JWT token without verification (for debugging/logging only)
   * @param token - The JWT token to decode
   * @returns JWTResult
   */
  decodeToken(token: string): JWTResult {
    try {
      const payload = decodeJwt(token) as any;
      
      // Validate payload structure
      if (payload.email && payload.sub) {
        return {
          success: true,
          payload: payload as CustomJWTPayload
        };
      } else {
        throw new Error('Invalid payload structure');
      }
    } catch (error) {
      console.error('Error decoding JWT token:', error);
      return {
        success: false,
        error: 'Invalid token format'
      };
    }
  }

  /**
   * Generate a unique JWT ID
   * @returns string
   */
  private generateJWTId(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2);
    return `${timestamp}-${random}`;
  }

  /**
   * Check if a token is expired
   * @param payload - The JWT payload
   * @returns boolean
   */
  isTokenExpired(payload: CustomJWTPayload): boolean {
    const now = Math.floor(Date.now() / 1000);
    return payload.exp < now;
  }

  /**
   * Get token expiration time in seconds from now
   * @param payload - The JWT payload
   * @returns number
   */
  getTimeUntilExpiration(payload: CustomJWTPayload): number {
    const now = Math.floor(Date.now() / 1000);
    return Math.max(0, payload.exp - now);
  }
}
