import path from "node:path";
import { fileURLToPath } from "node:url";
import { onShutdownRequested, startAnvilServer, stopAnvilServer } from "./lifecycle.js";

export { onShutdownRequested, requestShutdown, startAnvilServer, stopAnvilServer, waitForHealth } from "./lifecycle.js";
export type { StartOptions, StartedServer } from "./lifecycle.js";

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  startAnvilServer()
    .then(({ server, host, port }) => {
      console.log(`Anvil is running on http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
      console.log("Press Ctrl+C to stop.");
      let stopping = false;
      const shutdown = async (): Promise<void> => {
        if (stopping) return;
        stopping = true;
        await stopAnvilServer(server);
        process.exit(0);
      };
      // The desktop shell stops this process through POST /api/shutdown (ANVIL_SHELL=1).
      onShutdownRequested(() => void shutdown());
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
    })
    .catch((error: unknown) => {
      console.error("Anvil failed to start:", error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
