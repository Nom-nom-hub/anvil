import http from "node:http";
import { handleRequest } from "./routes.js";

export interface StartOptions {
  port?: number;
  host?: string;
}

export interface StartedServer {
  server: http.Server;
  port: number;
  host: string;
}

let shutdownHandler: (() => void) | null = null;

/**
 * Registers the function that stops the backend when the desktop shell asks for it
 * (`POST /api/shutdown`). Pass null to clear it.
 */
export function onShutdownRequested(handler: (() => void) | null): void {
  shutdownHandler = handler;
}

/** Asks the running backend to stop politely. Returns false when no handler is registered. */
export function requestShutdown(): boolean {
  if (!shutdownHandler) return false;
  const handler = shutdownHandler;
  setImmediate(() => handler());
  return true;
}

/**
 * Starts the Anvil backend: JSON API, build event stream and the static UI on one port.
 * The Tauri 2 shell starts it on a free local port and loads the same UI from web/dist.
 */
export function startAnvilServer(options: StartOptions = {}): Promise<StartedServer> {
  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void handleRequest(req, res);
    });
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      resolve({ server, port: actualPort, host });
    });
  });
}

/**
 * Polls `/api/health` until the backend answers `{"ok":true}` or the timeout ends.
 * The desktop shell uses this before it shows the window.
 */
export async function waitForHealth(baseUrl: string, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 150;
  const healthUrl = new URL("/api/health", baseUrl).toString();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean };
        if (body.ok === true) return true;
      }
    } catch {
      // Not listening yet, or the kernel refused the connection: try again.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Stops the backend politely: stops accepting connections, lets idle keep-alive
 * sockets go at once, and force-closes anything still open after the grace period
 * (for example an open build event stream). Safe to call more than once.
 */
export function stopAnvilServer(server: http.Server, options: { graceMs?: number } = {}): Promise<void> {
  const graceMs = options.graceMs ?? 1500;
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    if (!server.listening) {
      finish();
      return;
    }
    timer = setTimeout(() => {
      server.closeAllConnections?.();
      finish();
    }, graceMs);
    server.close(() => finish());
    server.closeIdleConnections?.();
  });
}
