export type ToolErrorCode =
  | "INVALID_INPUT"
  | "INVALID_OUTPUT"
  | "AUTH_MISSING"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "UPSTREAM_ERROR"
  | "NETWORK_ERROR"
  | "BLOCKED_URL"
  | "CONFIG_ERROR"
  | "INTERNAL_ERROR";

/** Typed error that is safe to show to an MCP client. Messages never contain secrets. */
export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(code: ToolErrorCode, message: string, options: { status?: number; retryable?: boolean; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ToolError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

/**
 * Normalizes any thrown value into a ToolError. Unexpected errors get a generic
 * message so internal details and secrets never reach the client.
 */
export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new ToolError("TIMEOUT", "The request timed out.");
  }
  return new ToolError("INTERNAL_ERROR", "Unexpected server error.");
}

export function errorPayload(error: unknown): { ok: false; error: { code: ToolErrorCode; message: string } } {
  const typed = toToolError(error);
  return { ok: false, error: { code: typed.code, message: typed.message } };
}
