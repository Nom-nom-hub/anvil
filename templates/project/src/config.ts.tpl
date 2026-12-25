export interface ServerConfig {
  /** Upstream API root. Every request path is resolved against this URL. */
  baseUrl: string;
  timeoutMs: number;
  retries: number;
  retryBaseDelayMs: number;
}

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export const config: ServerConfig = {
  baseUrl: process.env.API_BASE_URL ?? "__DEFAULT_BASE_URL__",
  timeoutMs: intFromEnv("API_TIMEOUT_MS", 10_000, 500, 60_000),
  retries: intFromEnv("API_RETRIES", 2, 0, 5),
  retryBaseDelayMs: intFromEnv("API_RETRY_BASE_DELAY_MS", 250, 1, 10_000),
};
