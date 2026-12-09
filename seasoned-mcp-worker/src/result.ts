import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { BackendError } from './backend';

/**
 * Every tool answers with one short sentence for the model to relay, then the
 * data as JSON. Ids in the data are the ones the other tools take.
 */
export function ok(summary: string, data: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }],
    structuredContent: isRecord(data) ? data : { result: data },
  };
}

export function fail(message: string, data?: unknown): CallToolResult {
  const text = data === undefined ? message : `${message}\n\n${JSON.stringify(data, null, 2)}`;
  return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * Turns backend failures into answers the model can act on: what went wrong
 * and whether to retry, re-read, or change the input. A 5xx is the only case
 * worth retrying as-is.
 */
export function fromError(error: unknown): CallToolResult {
  if (error instanceof ToolInputError) return fail(error.message, error.data);
  if (error instanceof BackendError) {
    if (error.status === 401) return fail('The Seasoned session token was rejected or has expired. Ask the user to sign in again.');
    if (error.status === 404) return fail(`Not found: ${error.message}`);
    if (error.status === 409) {
      return fail(
        `Conflict: ${error.message}. The data changed since it was read; read it again and retry with the current state.`,
        error.current === undefined ? undefined : { current: error.current },
      );
    }
    if (error.status >= 400 && error.status < 500) return fail(`Rejected (${error.status}): ${error.message}. Fix the input; retrying unchanged will fail again.`);
    return fail(`The ${error.service} service failed (${error.status}). This may be temporary; retrying once is reasonable.`);
  }
  console.error('Unexpected tool error', error);
  return fail('Unexpected error while running this tool.');
}

/** A problem with the tool input that schema validation cannot express. */
export class ToolInputError extends Error {
  constructor(message: string, readonly data?: unknown) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Runs a tool body, converting any thrown error into a tool error result. */
export async function guard(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    return fromError(error);
  }
}
