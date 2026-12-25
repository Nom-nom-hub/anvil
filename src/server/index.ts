import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

/**
 * Starts the Anvil backend: JSON API, build event stream and the static UI on one port.
 * A Tauri 2 shell can call startAnvilServer() as a sidecar or import it directly,
 * and load the same UI from web/dist.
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

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  startAnvilServer()
    .then(({ host, port }) => {
      console.log(`Anvil is running on http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
      console.log("Press Ctrl+C to stop.");
    })
    .catch((error: unknown) => {
      console.error("Anvil failed to start:", error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
