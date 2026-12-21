import type { EmailMessage } from 'cloudflare:email';

export interface SendEmailBinding {
  send(message: EmailMessage): Promise<void>;
}

export interface Env {
  // KV Namespace binding
  OTP_KV: KVNamespace;
  OTP_KV_PREFIX?: string;
  PASSKEY_CHALLENGE_DO?: DurableObjectNamespace;
  
  // Environment variables
  ENVIRONMENT: 'development' | 'preview' | 'staging' | 'production';
  USER_MANAGEMENT_WORKER_URL: string;
  // Service binding to user-management-worker. Used in place of the URL when set;
  // required wherever auth-worker is served from workers.dev (see utils/user-management).
  USER_MGMT?: Fetcher;
  
  // Cloudflare Email Workers send_email binding
  send_email: SendEmailBinding;
  FROM_EMAIL?: string;
  
  // JWT configuration
  JWT_SECRET: string;

  // Base64-encoded 32-byte AES-GCM key. Required only for usernameless passkey
  // sign-in, which has to recover the address behind a user handle.
  EMAIL_ENCRYPTION_KEY?: string;

  // WebAuthn relying-party configuration. Defaults are for local development only.
  WEBAUTHN_RP_ID?: string;
  WEBAUTHN_RP_NAME?: string;
  WEBAUTHN_ORIGIN?: string;
  PASSKEY_SERVICE_TOKEN?: string;
  // Shared secret for seasoned-mcp-worker -> auth-worker /internal/agent-token
  MCP_INTERNAL_TOKEN?: string;
}