import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { STEP_DEFS, buildManager } from "./build/pipeline.js";
import { templatesHealth } from "./build/templates.js";
import { addTool, getAddToolState, saveAddedTool } from "./add-tool.js";
import { checkServer, fixServer, getHealState, saveFix, undoFix } from "./heal.js";
import { runProjectTests } from "./build/verify.js";
import { callMcpTool, listMcpTools } from "./mcp.js";
import { clearProviderKey, listProviderModels, publicConfig, saveModelConfig, testProviderConnection } from "./model-config.js";
import { requestShutdown } from "./lifecycle.js";
import { anvilHome, serversDir } from "./paths.js";
import { deleteServer, getServer, listServers, resolveProjectDir, updateServerAfterTest } from "./projects.js";
import { PROVIDER_DEFS } from "./providers/index.js";
import type { ProviderId } from "./providers/types.js";
import { exportServer, importServerZip } from "./server-transfer.js";
import { testServer } from "./server-test.js";
import { buildConnect, buildZip, dockerAvailable, dockerBuildImage, npmPack, releaseChecks } from "./ship.js";
import { checkForUpdate, updateManager } from "./update.js";
import { guardUntrusted } from "./untrusted.js";
import { installServerEntry, isUseTarget } from "./use-server.js";

const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");

/** Largest brief the build route accepts, in UTF-8 bytes. The UI shows the same 32 MB limit. */
export const MAX_BRIEF_BYTES = 32_000_000;
/** The JSON body can be a little larger than the brief because quotes and newlines are escaped. */
export const MAX_BRIEF_BODY_BYTES = 64_000_000;
export const BRIEF_TOO_LARGE_MESSAGE = "The brief is too large. The limit is 32 MB.";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(payload);
}

async function readRawBody(req: IncomingMessage, limit: number, tooLargeMessage = "The upload is too large."): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, tooLargeMessage);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage, limit = 1_000_000, tooLargeMessage = "The upload is too large."): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req, limit, tooLargeMessage)).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function str(value: unknown, name: string): string {
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string.`);
  return value;
}

function providerIdOf(value: unknown): ProviderId {
  const id = typeof value === "string" ? value : "";
  if (!PROVIDER_DEFS.some((def) => def.id === id)) throw new HttpError(400, "Unknown provider.");
  return id as ProviderId;
}

function handleBuildEvents(req: IncomingMessage, res: ServerResponse, buildId: string): void {
  const view = buildManager.get(buildId);
  if (!view) {
    sendJson(res, 404, { error: "Build not found." });
    return;
  }
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(": connected\n\n");
  for (const event of buildManager.history(buildId)) res.write(`data: ${JSON.stringify(event)}\n\n`);
  const unsubscribe = buildManager.subscribe(buildId, (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  });
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = url.pathname;

  if (method === "GET" && pathname === "/api/health") {
    // `ok` says the server answers; `templates` says the project template files resolve from the server code.
    sendJson(res, 200, { ok: true, templates: templatesHealth() });
    return;
  }

  // In-app update: check GitHub releases/latest, download Anvil-Setup.exe to a temp folder
  // with progress and cancel, then run the installer silently and relaunch Anvil.
  if (method === "GET" && pathname === "/api/update/check") {
    sendJson(res, 200, await checkForUpdate());
    return;
  }

  if (method === "GET" && pathname === "/api/update/status") {
    sendJson(res, 200, updateManager.status());
    return;
  }

  if (method === "POST" && pathname === "/api/update/download") {
    await readJsonBody(req);
    sendJson(res, 200, await updateManager.startDownload());
    return;
  }

  if (method === "POST" && pathname === "/api/update/cancel") {
    sendJson(res, 200, updateManager.cancel());
    return;
  }

  if (method === "POST" && pathname === "/api/update/install") {
    try {
      sendJson(res, 200, updateManager.install());
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "The update could not be installed.");
    }
    return;
  }

  // Used only by the desktop shell (ANVIL_SHELL=1). A browser request always carries an
  // Origin header for cross-site POSTs, so it cannot stop a running Anvil by accident.
  if (method === "POST" && pathname === "/api/shutdown") {
    if (process.env.ANVIL_SHELL !== "1") {
      sendJson(res, 404, { error: "Shutdown is not enabled." });
      return;
    }
    if (req.headers.origin) {
      sendJson(res, 403, { error: "Shutdown is only allowed from the desktop shell." });
      return;
    }
    sendJson(res, 200, { ok: true });
    requestShutdown();
    return;
  }

  if (method === "GET" && pathname === "/api/state") {
    sendJson(res, 200, {
      config: publicConfig(),
      servers: listServers(),
      anvilHome: anvilHome(),
      serversDir: serversDir(),
      steps: STEP_DEFS,
    });
    return;
  }

  if (method === "GET" && pathname === "/api/config") {
    sendJson(res, 200, publicConfig());
    return;
  }

  if (method === "POST" && pathname === "/api/config") {
    const body = await readJsonBody(req);
    const config = saveModelConfig({
      provider: providerIdOf(body.provider),
      baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
      model: str(body.model, "model"),
      apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
    });
    sendJson(res, 200, config);
    return;
  }

  const keyMatch = pathname.match(/^\/api\/config\/([a-z-]+)\/key$/);
  if (method === "DELETE" && keyMatch) {
    sendJson(res, 200, clearProviderKey(providerIdOf(keyMatch[1])));
    return;
  }

  if (method === "POST" && pathname === "/api/provider/test") {
    const body = await readJsonBody(req);
    const result = await testProviderConnection({
      provider: providerIdOf(body.provider),
      baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
      model: str(body.model, "model"),
      apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  if (method === "GET" && pathname === "/api/provider/models") {
    const result = await listProviderModels({
      provider: providerIdOf(url.searchParams.get("provider")),
      baseUrl: url.searchParams.get("baseUrl") ?? undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  if (method === "POST" && pathname === "/api/build") {
    // A brief can be very long. The body limit leaves room for JSON escaping; the brief itself is checked against 32 MB.
    const body = await readJsonBody(req, MAX_BRIEF_BODY_BYTES, BRIEF_TOO_LARGE_MESSAGE);
    const brief = str(body.brief, "brief");
    if (Buffer.byteLength(brief, "utf8") > MAX_BRIEF_BYTES) throw new HttpError(413, BRIEF_TOO_LARGE_MESSAGE);
    if (brief.trim().length < 10) throw new HttpError(400, "Describe what the server should do first. Use at least 10 characters.");
    const options = body.options && typeof body.options === "object" ? (body.options as { securityReview?: boolean }) : {};
    const started = buildManager.start({ brief, options });
    sendJson(res, 200, started);
    return;
  }

  const buildEvents = pathname.match(/^\/api\/builds\/([0-9a-f-]+)\/events$/);
  if (method === "GET" && buildEvents) {
    handleBuildEvents(req, res, buildEvents[1]);
    return;
  }

  const buildStop = pathname.match(/^\/api\/builds\/([0-9a-f-]+)\/stop$/);
  if (method === "POST" && buildStop) {
    if (!buildManager.get(buildStop[1])) throw new HttpError(404, "Build not found.");
    await readJsonBody(req);
    const stopped = buildManager.cancel(buildStop[1]);
    sendJson(res, 200, { ok: stopped });
    return;
  }

  const buildMatch = pathname.match(/^\/api\/builds\/([0-9a-f-]+)$/);
  if (method === "GET" && buildMatch) {
    const view = buildManager.get(buildMatch[1]);
    if (!view) throw new HttpError(404, "Build not found.");
    sendJson(res, 200, view);
    return;
  }

  if (method === "GET" && pathname === "/api/servers") {
    sendJson(res, 200, { servers: listServers(), serversDir: serversDir() });
    return;
  }

  // Import an Anvil export zip. The zip is validated before anything is created.
  if (method === "POST" && pathname === "/api/servers/import") {
    const zip = await readRawBody(req, 40 * 1024 * 1024);
    try {
      sendJson(res, 200, await importServerZip(zip));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "The server could not be imported.");
    }
    return;
  }

  const serverMatch = pathname.match(/^\/api\/servers\/([a-z0-9][a-z0-9-]{1,47})(?:\/([a-z-]+))?(?:\/(.+))?$/);
  if (!serverMatch) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  const slug = serverMatch[1];
  const action = serverMatch[2] ?? "";
  const extra = serverMatch[3] ?? "";

  // Delete a server: removes only <AnvilHome>/servers/<slug>. Never touches anything outside it.
  if (method === "DELETE" && action === "" && extra === "") {
    try {
      deleteServer(slug);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not delete the server.";
      throw new HttpError(message.startsWith("Server not found") ? 404 : 400, message);
    }
    sendJson(res, 200, { ok: true, slug });
    return;
  }

  if (method === "GET" && action === "") {
    const { dir, meta } = getServer(slug);
    sendJson(res, 200, { meta, dir });
    return;
  }

  if (method === "GET" && action === "tools") {
    const dir = resolveProjectDir(slug);
    try {
      const tools = await listMcpTools(dir);
      sendJson(res, 200, { tools, source: "mcp", error: null });
    } catch (error) {
      sendJson(res, 200, { tools: [], source: "mcp", error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (method === "POST" && action === "inspect") {
    const { dir, meta } = getServer(slug);
    const body = await readJsonBody(req, 200_000);
    const name = str(body.tool, "tool");
    let args: unknown = body.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = args.trim().length > 0 ? JSON.parse(args) : {};
      } catch (error) {
        throw new HttpError(400, `Arguments are not valid JSON: ${error instanceof Error ? error.message : "parse error"}`);
      }
    }
    try {
      const env: Record<string, string> = {};
      for (const key of ["API_BASE_URL", "API_RETRIES", "API_RETRY_BASE_DELAY_MS"]) {
        const value = process.env[key];
        if (value) env[key] = value;
      }
      for (const secret of [meta.secretName, meta.spec?.auth?.secretName]) {
        if (secret && process.env[secret]) env[secret] = process.env[secret] as string;
      }
      const outcome = await callMcpTool(dir, name, args, { env });
      const guarded = guardUntrusted(outcome.text, `tool ${name}`);
      sendJson(res, 200, { ...outcome, untrusted: guarded.untrusted, calledAt: new Date().toISOString() });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      const guarded = guardUntrusted(text, `tool ${name}`);
      sendJson(res, 200, {
        ok: false,
        isError: true,
        text,
        json: undefined,
        durationMs: 0,
        untrusted: guarded.untrusted,
        calledAt: new Date().toISOString(),
      });
    }
    return;
  }

  // Test this server: start the built server the same way a client does and call each tool.
  if (method === "POST" && action === "test" && extra === "") {
    getServer(slug);
    await readJsonBody(req);
    try {
      sendJson(res, 200, await testServer(slug));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "The server could not be tested.");
    }
    return;
  }

  if (method === "POST" && action === "use" && extra === "") {
    const { dir, meta } = getServer(slug);
    const body = await readJsonBody(req);
    if (!isUseTarget(body.target)) throw new HttpError(400, "target must be claude, cursor or vscode.");
    try {
      sendJson(res, 200, installServerEntry(slug, dir, body.target, { meta }));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "The server config could not be written.");
    }
    return;
  }

  if (method === "GET" && action === "add-tool" && extra === "") {
    getServer(slug);
    sendJson(res, 200, getAddToolState(slug));
    return;
  }

  if (method === "POST" && action === "add-tool" && extra === "") {
    getServer(slug);
    const body = await readJsonBody(req, 200_000);
    const sentence = str(body.sentence, "sentence");
    try {
      sendJson(res, 200, await addTool(slug, sentence));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "The new tool could not be added.");
    }
    return;
  }

  if (method === "POST" && action === "add-tool" && extra === "save") {
    getServer(slug);
    await readJsonBody(req);
    try {
      sendJson(res, 200, await saveAddedTool(slug));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "The new tool could not be saved.");
    }
    return;
  }

  if (method === "GET" && action === "heal" && extra === "") {
    getServer(slug);
    sendJson(res, 200, getHealState(slug));
    return;
  }

  if (method === "POST" && action === "heal" && (extra === "check" || extra === "fix" || extra === "save" || extra === "undo")) {
    getServer(slug);
    const body = await readJsonBody(req);
    try {
      if (extra === "check") {
        sendJson(res, 200, await checkServer(slug));
      } else if (extra === "fix") {
        sendJson(res, 200, await fixServer(slug));
      } else if (extra === "save") {
        sendJson(res, 200, await saveFix(slug));
      } else {
        sendJson(res, 200, await undoFix(slug, typeof body.id === "string" ? body.id : undefined));
      }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "The server could not be checked or fixed.");
    }
    return;
  }

  if (method === "POST" && action === "tests") {
    const { dir } = getServer(slug);
    if (!fs.existsSync(path.join(dir, "node_modules"))) throw new HttpError(400, "Dependencies are not installed for this server. Rebuild it first.");
    const { result, tests } = await runProjectTests(dir);
    const ranAt = new Date().toISOString();
    if (!tests) throw new HttpError(500, `The test runner did not produce results (exit ${result.code}): ${result.output.slice(-600)}`);
    const meta = updateServerAfterTest(slug, tests, ranAt);
    sendJson(res, 200, { tests, ranAt, exitCode: result.code, meta });
    return;
  }

  if (method === "GET" && action === "package") {
    const { dir, meta } = getServer(slug);
    const report = await releaseChecks(meta, dir);
    const connect = buildConnect(slug, meta, dir);
    const docker = await dockerAvailable(dir);
    sendJson(res, 200, {
      connect,
      checks: report.checks,
      tools: report.tools,
      npmTarball: (() => {
        try {
          return fs.readdirSync(path.join(dir, "export")).find((name) => name.endsWith(".tgz")) ?? null;
        } catch {
          return null;
        }
      })(),
      dockerAvailable: docker,
    });
    return;
  }

  // Portable export: one zip next to the server folder with source, manifest and tools only.
  if (method === "POST" && action === "export" && extra === "") {
    const { dir, meta } = getServer(slug);
    await readJsonBody(req);
    try {
      sendJson(res, 200, exportServer(slug, dir, meta));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "The server could not be exported.");
    }
    return;
  }

  if (method === "GET" && action === "export") {
    const { dir } = getServer(slug);
    const zip = buildZip(slug, dir);
    res.writeHead(200, {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${zip.fileName}"`,
      "content-length": String(zip.data.length),
      "cache-control": "no-store",
    });
    res.end(Buffer.from(zip.data));
    return;
  }

  if (method === "POST" && action === "pack") {
    const { dir, meta } = getServer(slug);
    const body = await readJsonBody(req);
    const kind = str(body.kind, "kind");
    if (kind === "zip") {
      const zip = buildZip(slug, dir);
      sendJson(res, 200, { kind, fileName: zip.fileName, fileCount: zip.fileCount, bytes: zip.data.length, downloadUrl: `/api/servers/${slug}/export` });
      return;
    }
    if (kind === "npm") {
      const packed = await npmPack(slug, dir);
      sendJson(res, 200, { kind, fileName: packed.fileName, downloadUrl: `/api/servers/${slug}/artifacts/${encodeURIComponent(packed.fileName)}` });
      return;
    }
    if (kind === "docker") {
      const built = await dockerBuildImage(slug, dir);
      sendJson(res, 200, { kind, image: built.image, output: built.output, meta: meta.slug });
      return;
    }
    throw new HttpError(400, "kind must be npm, zip or docker.");
  }

  if (method === "GET" && action === "artifacts") {
    const dir = resolveProjectDir(slug);
    const fileName = decodeURIComponent(extra);
    if (!/^[A-Za-z0-9._-]+\.tgz$/.test(fileName)) throw new HttpError(400, "Invalid artifact name.");
    const file = path.join(dir, "export", fileName);
    if (!fs.existsSync(file)) throw new HttpError(404, "Artifact not found. Build the tarball first.");
    res.writeHead(200, {
      "content-type": "application/gzip",
      "content-disposition": `attachment; filename="${fileName}"`,
      "content-length": String(fs.statSync(file).size),
      "cache-control": "no-store",
    });
    fs.createReadStream(file).pipe(res);
    return;
  }

  sendJson(res, 404, { error: "Not found." });
}

function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed." });
    return;
  }
  let rel: string;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    sendJson(res, 400, { error: "Bad path." });
    return;
  }
  if (rel === "/") rel = "/index.html";
  const normalized = path.normalize(path.join(webDist, rel));
  let target = normalized;
  if (!normalized.startsWith(webDist) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(webDist, "index.html");
  }
  if (!fs.existsSync(target)) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("The Anvil UI is not built yet. Run: npm run build:web");
    return;
  }
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "cache-control": ext === ".html" ? "no-cache" : "public, max-age=3600",
  });
  if (req.method === "HEAD") res.end();
  else fs.createReadStream(target).pipe(res);
}

/** Single entry for every HTTP request: /api/* goes to the JSON API, everything else is the static UI. */
export async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith("/api/")) {
    serveStatic(req, res, url);
    return;
  }
  try {
    await handleApi(req, res, url);
  } catch (error) {
    const notFound = error instanceof Error && /^Server (not found|metadata)/.test(error.message);
    const status = error instanceof HttpError ? error.status : notFound ? 404 : 500;
    const message = error instanceof Error ? error.message : "Unexpected server error.";
    if (!res.headersSent) sendJson(res, status, { error: message });
    else res.end();
  }
}
