export const REDACTED = "[REDACTED]";

const TOKEN_PATTERNS: RegExp[] = [
  /sk_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /rk_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}/g,
];

const PREFIXED_PATTERNS: RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /((?:api[_-]?key|access[_-]?token|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi,
];

/**
 * Removes known secret values and common token shapes from a string.
 * Every tool result and error message passes through this function.
 */
export function redactString(input: string, secrets: Array<string | undefined | null> = []): string {
  let output = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) output = output.split(secret).join(REDACTED);
  }
  for (const pattern of TOKEN_PATTERNS) output = output.replace(pattern, REDACTED);
  for (const pattern of PREFIXED_PATTERNS) {
    output = output.replace(pattern, (_match, prefix: string) => `${prefix}${REDACTED}`);
  }
  return output;
}

/** Removes secrets and token shapes from every string inside a JSON-like value. */
export function redactValue(value: unknown, secrets: Array<string | undefined | null> = []): unknown {
  if (typeof value === "string") return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) output[key] = redactValue(item, secrets);
    return output;
  }
  return value;
}
