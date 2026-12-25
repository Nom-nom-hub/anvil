import { ProviderError } from "./types.js";

/** Yields the `data:` payload of each server-sent event in a fetch response body. */
export async function* sseData(response: Response): AsyncGenerator<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = findBoundary(buffer);
      while (boundary) {
        const rawEvent = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.length);
        const data = parseEventData(rawEvent);
        if (data !== undefined) yield data;
        boundary = findBoundary(buffer);
      }
    }
    buffer += decoder.decode();
    const tail = parseEventData(buffer);
    if (tail !== undefined) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function findBoundary(buffer: string): { index: number; length: number } | undefined {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf === -1 && crlf === -1) return undefined;
  if (lf === -1) return { index: crlf, length: 4 };
  if (crlf === -1) return { index: lf, length: 2 };
  return lf < crlf ? { index: lf, length: 2 } : { index: crlf, length: 4 };
}

function parseEventData(rawEvent: string): string | undefined {
  const lines = rawEvent.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (dataLines.length === 0) return undefined;
  return dataLines.join("\n");
}

/** Reads a non-2xx response into a safe ProviderError. Never includes API keys. */
export async function providerHttpError(action: string, response: Response, apiKey?: string): Promise<ProviderError> {
  let detail = "";
  try {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      const message = typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? parsed.message);
      detail = typeof message === "string" ? message : text;
    } catch {
      detail = text;
    }
  } catch {
    detail = "";
  }
  if (apiKey) detail = detail.split(apiKey).join("[REDACTED]");
  detail = detail.replace(/\s+/g, " ").trim().slice(0, 240);
  return new ProviderError(`${action} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`, response.status);
}

export function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  return timeout;
}

/**
 * How long one model call may stay silent before Anvil stops waiting. There is no
 * total wall-clock limit on a response: a slow local model can take as long as it
 * needs while it keeps sending data (or while it is loading the model).
 * Override with ANVIL_MODEL_IDLE_MS.
 */
export const DEFAULT_MODEL_IDLE_MS = 30 * 60_000;

export function modelIdleMs(): number {
  const raw = Number(process.env.ANVIL_MODEL_IDLE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MODEL_IDLE_MS;
}

/** Plain-language duration for error messages: "45 seconds" or "30 minutes". */
export function formatWait(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} seconds`;
  const minutes = Math.round(ms / 60_000);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/**
 * Watches one model call. The call stops only when the model sends nothing at all for
 * `idleMs` (`touch()` is called on every chunk), or when the caller aborts it.
 */
export class ModelCallGuard {
  readonly idleMs: number;
  timedOut = false;
  private controller = new AbortController();
  private timer: NodeJS.Timeout | undefined;

  constructor(idleMs: number, parent?: AbortSignal) {
    this.idleMs = idleMs;
    this.touch();
    if (parent) {
      if (parent.aborted) this.controller.abort();
      else parent.addEventListener("abort", () => this.controller.abort(), { once: true });
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Call on every chunk from the model to show that it is still working. */
  touch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.controller.abort();
    }, this.idleMs);
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
