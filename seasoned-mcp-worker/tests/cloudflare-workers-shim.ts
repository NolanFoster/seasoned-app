/** Minimal Node Vitest shim for `cloudflare:workers` used by @cloudflare/workers-oauth-provider. */
export class WorkerEntrypoint<Env = unknown> {
  constructor(readonly ctx?: ExecutionContext, readonly env?: Env) {}
}
