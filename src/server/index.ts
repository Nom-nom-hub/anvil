import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onShutdownRequested, startAnvilServer, stopAnvilServer } from "./lifecycle.js";

export { onShutdownRequested, requestShutdown, startAnvilServer, stopAnvilServer, waitForHealth } from "./lifecycle.js";
export type { StartOptions, StartedServer } from "./lifecycle.js";

/**
 * True when this file is the process entry point.
 *
 * The desktop shell starts the bundled server with ANVIL_SHELL=1, so it always
 * starts the server there even if Windows reports the entry path differently
 * (forward slashes, drive letter case, short paths). For a plain `node
 * dist-server/server/index.js` start the paths are compared after resolving
 * links and normalizing case and separators.
 */
function isEntryPoint(): boolean {
  if (process.env.ANVIL_SHELL === "1") return true;
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync.native(entry) === fs.realpathSync.native(self);
  } catch {
    return path.resolve(entry) === self;
  }
}

if (isEntryPoint()) {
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
