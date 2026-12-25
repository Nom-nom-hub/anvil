import { readSecret } from "./auth.js";
import { config as defaultConfig, type ServerConfig } from "./config.js";
import { ToolError } from "./errors.js";
import { redactString } from "./redact.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface HttpRequestOptions {
  method?: HttpMethod;
  /** Path relative to the configured API base URL. Must start with "/". */
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** Name of the secret (environment variable or keychain entry) to send with this request. */
  secret?: string;
  /** Per-request timeout in milliseconds. Defaults to the server config. */
  timeoutMs?: number;
  /** Per-request retry count. Defaults to the server config. */
  retries?: number;
  /** Set true when a non-GET request is safe to repeat (idempotent). */
  idempotent?: boolean;
  headers?: Record<string, string>;
}

export interface ToolContext {
  readonly baseUrl: string;
  hasSecret(name: string): boolean;
  /** Secret values seen by this context. Used to scrub tool output. */
  knownSecrets(): string[];
  request<T = unknown>(options: HttpRequestOptions): Promise<T>;
}

export interface ContextOptions extends Partial<ServerConfig> {
  /** Test hook: replaces the real network call. */
  fetchImpl?: typeof fetch;
}

export const DEFAULT_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const MAX_RETRY_DELAY_MS = 10_000;

function assertSafeBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError("CONFIG_ERROR", "API_BASE_URL is not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ToolError("BLOCKED_URL", "API_BASE_URL must use https. Plain http is allowed only for localhost.");
  }
  if (url.username || url.password) {
    throw new ToolError("CONFIG_ERROR", "API_BASE_URL must not contain credentials.");
  }
  if (url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname.toLowerCase())) {
    throw new ToolError("BLOCKED_URL", "Plain http is allowed only for localhost. Use https for remote APIs.");
  }
  return url;
}

function buildUrl(base: URL, path: string, query?: HttpRequestOptions["query"]): URL {
  if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("://") ||
    path.includes("\\") ||
    /%2e|%2f|%5c/i.test(path)
  ) {
    throw new ToolError("BLOCKED_URL", "Tool paths must be relative to the configured API base URL.");
  }
  if (path.split("/").some((segment) => segment === ".." || segment === ".")) {
    throw new ToolError("BLOCKED_URL", "Path traversal segments are not allowed in tool paths.");
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  const url = new URL(base.origin);
  url.pathname = `${basePath}${path}`;
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
  }
  if (url.host !== base.host) {
    throw new ToolError("BLOCKED_URL", "The resolved URL left the configured API host.");
  }
  return url;
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function backoffDelay(attempt: number, baseDelayMs: number, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined) return Math.min(Math.max(retryAfterMs, 0), MAX_RETRY_DELAY_MS);
  const ceiling = Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt);
  return Math.round(ceiling * (0.75 + Math.random() * 0.25));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorMessage(bodyText: string): string {
  if (!bodyText) return "";
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const candidates = [
      (parsed.error as { message?: unknown } | undefined)?.message,
      parsed.message,
      typeof parsed.error === "string" ? parsed.error : undefined,
      parsed.detail,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return bodyText.trim();
}

function mapStatus(status: number, detail: string, retryAfterMs?: number): ToolError {
  const suffix = detail ? `: ${detail}` : ".";
  if (status === 400) return new ToolError("UPSTREAM_ERROR", `The upstream API rejected the request (400)${suffix}`, { status });
  if (status === 401) return new ToolError("UNAUTHORIZED", `The upstream API rejected the credentials (401)${suffix}`, { status });
  if (status === 403) return new ToolError("FORBIDDEN", `The upstream API denied access (403)${suffix}`, { status });
  if (status === 404) return new ToolError("NOT_FOUND", `The requested resource was not found (404)${suffix}`, { status });
  if (status === 429) {
    const wait = retryAfterMs !== undefined ? ` Retry after ${Math.ceil(retryAfterMs / 1000)}s.` : "";
    return new ToolError("RATE_LIMITED", `The upstream API rate-limited this request (429).${wait}${detail ? ` ${detail}` : ""}`, { status, retryable: true });
  }
  if (DEFAULT_RETRY_STATUSES.has(status)) {
    return new ToolError("UPSTREAM_ERROR", `The upstream API is unavailable (${status})${suffix}`, { status, retryable: true });
  }
  return new ToolError("UPSTREAM_ERROR", `The upstream API returned an unexpected status (${status})${suffix}`, { status });
}

/**
 * Creates the runtime context used by tool handlers.
 * All network access goes through request(): it enforces the configured host,
 * adds credentials, applies timeouts, retries with backoff and rate-limit waits,
 * and scrubs secrets from every error message.
 */
export function createContext(options: ContextOptions = {}): ToolContext {
  const settings: ServerConfig = {
    baseUrl: options.baseUrl ?? defaultConfig.baseUrl,
    timeoutMs: options.timeoutMs ?? defaultConfig.timeoutMs,
    retries: options.retries ?? defaultConfig.retries,
    retryBaseDelayMs: options.retryBaseDelayMs ?? defaultConfig.retryBaseDelayMs,
  };
  const base = assertSafeBaseUrl(settings.baseUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const seenSecrets = new Set<string>();

  return {
    baseUrl: base.toString().replace(/\/+$/, ""),
    hasSecret: (name: string) => readSecret(name) !== undefined,
    knownSecrets: () => [...seenSecrets],
    async request<T>(requestOptions: HttpRequestOptions): Promise<T> {
      const method: HttpMethod = requestOptions.method ?? "GET";
      const url = buildUrl(base, requestOptions.path, requestOptions.query);
      const secretValue = requestOptions.secret ? readSecret(requestOptions.secret) : undefined;
      if (requestOptions.secret && !secretValue) {
        throw new ToolError(
          "AUTH_MISSING",
          `Secret ${requestOptions.secret} is not set. Store it in the OS keychain with "npm run set-secret -- ${requestOptions.secret}" or set the ${requestOptions.secret} environment variable.`,
        );
      }
      if (secretValue) seenSecrets.add(secretValue);

      const headers: Record<string, string> = { accept: "application/json", ...requestOptions.headers };
      if (requestOptions.body !== undefined) headers["content-type"] = "application/json";
      __AUTH_HEADER_LINE__

      const retries = Math.max(0, Math.min(5, requestOptions.retries ?? settings.retries));
      const canRetry = method === "GET" || requestOptions.idempotent === true;
      const timeoutMs = requestOptions.timeoutMs ?? settings.timeoutMs;
      let lastError: ToolError | undefined;

      for (let attempt = 0; attempt <= retries; attempt += 1) {
        let response: Response;
        try {
          response = await doFetch(url, {
            method,
            headers,
            body: requestOptions.body === undefined ? undefined : JSON.stringify(requestOptions.body),
            signal: AbortSignal.timeout(timeoutMs),
            redirect: "error",
          });
        } catch (error) {
          const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
          lastError = isTimeout
            ? new ToolError("TIMEOUT", `The request to ${base.host} timed out after ${timeoutMs} ms.`, { retryable: true, cause: error })
            : new ToolError("NETWORK_ERROR", `Could not reach ${base.host}.`, { retryable: true, cause: error });
          if (!canRetry || attempt === retries) throw lastError;
          await sleep(backoffDelay(attempt, settings.retryBaseDelayMs));
          continue;
        }

        if (response.ok) {
          const text = await response.text();
          if (!text) return undefined as T;
          try {
            return JSON.parse(text) as T;
          } catch {
            return text as unknown as T;
          }
        }

        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        const rawBody = await response.text().catch(() => "");
        const detail = redactString(extractErrorMessage(rawBody), [secretValue]).slice(0, 300);
        const mapped = mapStatus(response.status, detail, retryAfterMs);
        if (!mapped.retryable || !canRetry || attempt === retries) throw mapped;
        lastError = mapped;
        const waitHint = response.status === 429 || response.status === 503 ? retryAfterMs : undefined;
        await sleep(backoffDelay(attempt, settings.retryBaseDelayMs, waitHint));
      }
      throw lastError ?? new ToolError("UPSTREAM_ERROR", "The upstream request failed.");
    },
  };
}
