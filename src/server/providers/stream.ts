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

/** Real reason for a failed network or stream request, including the fetch cause when one exists. */
export function errorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  const causeText = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  return (causeText && causeText !== message ? `${message}: ${causeText}` : message).replace(/\s+/g, " ").trim().slice(0, 240);
}
