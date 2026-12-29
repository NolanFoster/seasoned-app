import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { BackendError } from './backend';

export type ErrorCode = 'invalid_input' | 'not_found' | 'conflict' | 'unauthorized' | 'forbidden' | 'rejected' | 'rate_limited' | 'safety_blocked' | 'unavailable' | 'internal_error';

/**
 * Every tool returns a concise human summary in `content[0].text` and the
 * machine-readable JSON once in `structuredContent` (no duplicated payload).
 */
export function ok(summary: string, data: unknown): CallToolResult {
  const structured = isRecord(data) ? data : { result: data };
  return {
    content: [{ type: 'text', text: summary }],
    structuredContent: structured,
  };
}

export function fail(message: string, data?: unknown, code: ErrorCode = 'invalid_input'): CallToolResult {
  const structured: Record<string, unknown> = {
    error: { code, message },
    ...(isRecord(data) ? data : data !== undefined ? { details: data } : {}),
  };
  // Many MCP clients only surface content[0].text on isError: true responses,
  // so include compact JSON there for error codes and 409 conflict payloads.
  return {
    isError: true,
    content: [{ type: 'text', text: `${message}\n\n${JSON.stringify(structured)}` }],
    structuredContent: structured,
  };
}

export interface GuardOptions {
  /** Normalize a 409 conflict's raw backend document into the tool's snake_case shape. */
  formatConflict?: (current: unknown) => unknown;
}

/**
 * Turns backend failures into answers the model can act on: what went wrong,
 * a machine-readable error code, and whether to retry, re-read, or change input.
 */
export function fromError(error: unknown, options: GuardOptions = {}): CallToolResult {
  if (error instanceof ToolInputError) return fail(error.message, error.data, error.code);
  if (error instanceof BackendError) {
    if (error.status === 401) {
      return fail('The Seasoned session token was rejected or has expired. Ask the user to sign in again.', undefined, 'unauthorized');
    }
    if (error.status === 403) return fail(`Not allowed: ${error.message}.`, undefined, 'forbidden');
    if (error.status === 404) return fail(`Not found: ${error.message}`, undefined, 'not_found');
    if (error.status === 409) {
      const current = error.current === undefined
        ? undefined
        : (options.formatConflict ? options.formatConflict(error.current) : error.current);
      const alreadyGuidesRetry = /re-?read|retry/i.test(error.message);
      const message = alreadyGuidesRetry
        ? `Conflict: ${error.message.replace(/\.$/, '')}.`
        : `Conflict: ${error.message}. Read it again and retry with the current state.`;
      return fail(message, current === undefined ? undefined : { current }, 'conflict');
    }
    if (error.status >= 400 && error.status < 500) {
      return fail(`Rejected (${error.status}): ${error.message}. Fix the input; retrying unchanged will fail again.`, undefined, 'rejected');
    }
    return fail(`The ${error.service} service failed (${error.status}). This may be temporary; retrying once is reasonable.`, undefined, 'unavailable');
  }
  console.error('Unexpected tool error', error);
  return fail('Unexpected error while running this tool.', undefined, 'internal_error');
}

/** A problem with the tool input that schema validation cannot express. */
export class ToolInputError extends Error {
  constructor(message: string, readonly data?: unknown, readonly code: ErrorCode = 'invalid_input') {
    super(message);
    this.name = 'ToolInputError';
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Runs a tool body, converting any thrown error into a structured tool error result. */
export async function guard(run: () => Promise<CallToolResult>, options?: GuardOptions): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    return fromError(error, options);
  }
}
