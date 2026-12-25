import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCommand } from "../src/server/build/run.js";
import { scaffoldProject, writeRegistry } from "../src/server/build/scaffold.js";
import type { ServerSpec } from "../src/server/build/spec.js";
import { startAnvilServer, type StartedServer } from "../src/server/index.js";
import { listProjectFiles, writeMeta, type ServerMeta } from "../src/server/projects.js";
import type { ServerExportResult, ServerImportResult } from "../src/server/server-transfer.js";
import type { UseResult } from "../src/server/use-server.js";

const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const SLUG = "weather-export";
const TOOL_NAME = "get_weather";
const SECRET_NAME = "EXPORT_API_KEY";
const SECRET_VALUE = "sk_live_export_secret_never_in_zip_42";
const decoder = new TextDecoder();

const SPEC: ServerSpec = {
  slug: SLUG,
  displayName: "Weather export",
  description: "Connect to the Fake Weather API so an assistant can look up a city's current weather.",
  packageName: `@anvil/${SLUG}`,
  api: { name: "Fake Weather API", baseUrl: "https://api.example.test" },
  auth: { secretName: SECRET_NAME, header: "authorization", scheme: "Bearer" },
  tools: [
    {
      name: TOOL_NAME,
      title: "Get weather",
      kind: "read",
      description: "Look up a city's current weather from the Fake Weather API.",
      timeoutMs: 10_000,
      retries: 0,
      inputs: [{ name: "city", type: "string", required: true, description: "City name." }],
    },
  ],
};

const TOOL_SOURCE = `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({ city: z.string().min(1).describe("City name.") });

const outputSchema = z.strictObject({
  city: z.string(),
  temperature: z.number().int(),
});

export default defineTool({
  name: "${TOOL_NAME}",
  title: "Get weather",
  description: "Look up a city's current weather from the Fake Weather API. Returns the city and temperature.",
  inputSchema,
  outputSchema,
  exampleInput: { city: "Paris" },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  timeoutMs: 10000,
  retries: 0,
  async handler(args) {
    return { city: args.city, temperature: 20 };
  },
});
`;

let home = "";
let serversRoot = "";
let appData = "";
let userProfile = "";
let app: StartedServer;
let base = "";
let fixtureDir = "";
const previousEnv: Record<string, string | undefined> = {};

async function postImport(body: Uint8Array): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/servers/import`, {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: new Blob([body as BlobPart], { type: "application/zip" }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function postJson<T>(url: string, body: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${url}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function buildFixture(): Promise<void> {
  fixtureDir = path.join(serversRoot, SLUG);
  fs.mkdirSync(path.join(fixtureDir, ".anvil"), { recursive: true });
  scaffoldProject(fixtureDir, SPEC);
  writeRegistry(fixtureDir, SPEC);
  fs.mkdirSync(path.join(fixtureDir, "src", "tools"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "src", "tools", `${TOOL_NAME}.ts`), TOOL_SOURCE, "utf8");
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(fixtureDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const tsc = path.join(fixtureDir, "node_modules", "typescript", "bin", "tsc");
  const command = process.platform === "win32" && /\s/.test(process.execPath) ? `"${process.execPath}"` : process.execPath;
  const built = await runCommand(command, [tsc, "-p", path.join(fixtureDir, "tsconfig.json")], { cwd: fixtureDir, timeoutMs: 120_000 });
  if (built.code !== 0 || !fs.existsSync(path.join(fixtureDir, "dist", "server.js"))) throw new Error(`Fixture build failed: ${built.output}`);
  const now = new Date().toISOString();
  const meta: ServerMeta = {
    slug: SLUG,
    packageName: SPEC.packageName,
    displayName: SPEC.displayName,
    description: SPEC.description,
    brief: "Export and import test fixture.",
    status: "ready",
    provider: "ollama-local",
    providerLabel: "Ollama local",
    model: "fake-builder",
    createdAt: now,
    lastBuildAt: now,
    durationMs: 1,
    tools: [TOOL_NAME],
    tests: null,
    testsRanAt: null,
    buildAttempts: 1,
    security: { findings: [], scannedFiles: 0 },
    spec: SPEC,
    files: listProjectFiles(fixtureDir),
    secretName: SECRET_NAME,
  };
  writeMeta(fixtureDir, meta);
}

function folderNames(): string[] {
  try {
    return fs.readdirSync(serversRoot).sort();
  } catch {
    return [];
  }
}

beforeAll(async () => {
  for (const key of ["ANVIL_HOME", "APPDATA", "USERPROFILE", "ANVIL_UPDATE_FEED_URL", SECRET_NAME]) previousEnv[key] = process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-transfer-"));
  serversRoot = path.join(home, "servers");
  appData = path.join(home, "AppData", "Roaming");
  userProfile = path.join(home, "User");
  process.env.ANVIL_HOME = home;
  process.env.APPDATA = appData;
  process.env.USERPROFILE = userProfile;
  process.env.ANVIL_UPDATE_FEED_URL = "http://127.0.0.1:9/unreachable";
  process.env[SECRET_NAME] = SECRET_VALUE;
  fs.mkdirSync(path.join(appData, "Claude"), { recursive: true });
  fs.mkdirSync(path.join(userProfile, ".cursor"), { recursive: true });
  fs.mkdirSync(serversRoot, { recursive: true });
  await buildFixture();
  app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => app.server.close(() => resolve())).catch(() => undefined);
  try {
    const link = path.join(fixtureDir, "node_modules");
    if (process.platform === "win32") fs.rmdirSync(link);
    else fs.unlinkSync(link);
  } catch {
    // The link may already be gone.
  }
  fs.rmSync(home, { recursive: true, force: true });
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Export and import a server", () => {
  let exportResult: ServerExportResult;
  let zipBytes: Uint8Array;

  it("exports one zip next to the server with source, manifest and tools and no keys or build output", async () => {
    const result = await postJson<ServerExportResult>(`/api/servers/${SLUG}/export`, {});
    expect(result.status).toBe(200);
    exportResult = result.body;
    expect(exportResult.slug).toBe(SLUG);
    expect(exportResult.fileName).toBe(`${SLUG}-export.zip`);
    expect(path.dirname(exportResult.exportPath)).toBe(path.resolve(serversRoot));
    expect(fs.existsSync(exportResult.exportPath)).toBe(true);
    expect(fs.statSync(exportResult.exportPath).size).toBe(exportResult.bytes);
    expect(exportResult.bytes).toBeGreaterThan(100);
    expect(exportResult.fileCount).toBeGreaterThan(3);

    zipBytes = new Uint8Array(fs.readFileSync(exportResult.exportPath));
    const entries = unzipSync(zipBytes);
    const names = Object.keys(entries).sort();
    expect(names).toContain("anvil-export.json");
    expect(names).toContain("server.json");
    expect(names).toContain("package.json");
    expect(names).toContain("src/server.ts");
    expect(names).toContain("src/registry.ts");
    expect(names).toContain(`src/tools/${TOOL_NAME}.ts`);
    for (const name of names) {
      expect(name.startsWith("dist/")).toBe(false);
      expect(name.startsWith("node_modules/")).toBe(false);
      expect(name.startsWith(".anvil/")).toBe(false);
      expect(name === ".env" || name.startsWith(".env.")).toBe(false);
      expect(name.endsWith("secrets.json")).toBe(false);
      expect(decoder.decode(entries[name])).not.toContain(SECRET_VALUE);
    }
    const marker = JSON.parse(decoder.decode(entries["anvil-export.json"])) as { format: string; version: number; slug: string };
    expect(marker).toMatchObject({ format: "anvil-server-export", version: 1, slug: SLUG });
    expect(decoder.decode(entries[`src/tools/${TOOL_NAME}.ts`])).toBe(TOOL_SOURCE);
  });

  it("imports the zip as a new server with a fresh name, marked imported, and the imported server opens, lists tools and passes Use this server", async () => {
    const imported = await postImport(zipBytes);
    expect(imported.status).toBe(200);
    const result = imported.body as unknown as ServerImportResult;
    expect(result.slug).toBe(`${SLUG}-2`);
    expect(result.importedFrom).toBe(SLUG);
    expect(result.meta.imported).toBe(true);
    expect(result.meta.importedFrom).toBe(SLUG);
    expect(result.meta.keychainSlug).toBe(SLUG);
    expect(result.meta.tools).toContain(TOOL_NAME);
    expect(result.meta.spec.auth.secretName).toBe(SECRET_NAME);

    const importedDir = path.join(serversRoot, `${SLUG}-2`);
    expect(fs.existsSync(path.join(importedDir, "src", "tools", `${TOOL_NAME}.ts`))).toBe(true);
    expect(fs.readFileSync(path.join(importedDir, "src", "tools", `${TOOL_NAME}.ts`), "utf8")).toBe(TOOL_SOURCE);
    expect(fs.existsSync(path.join(importedDir, "server.json"))).toBe(true);
    expect(fs.existsSync(path.join(importedDir, "dist", "server.js"))).toBe(true);
    expect(fs.existsSync(path.join(importedDir, ".anvil", "meta.json"))).toBe(true);
    expect(fs.existsSync(path.join(importedDir, "anvil-export.json"))).toBe(false);
    expect(fixtureDir).toBe(path.join(serversRoot, SLUG));

    const listed = await fetch(`${base}/api/servers`);
    const listBody = (await listed.json()) as { servers: ServerMeta[] };
    const entry = listBody.servers.find((server) => server.slug === `${SLUG}-2`);
    expect(entry?.imported).toBe(true);

    const open = await fetch(`${base}/api/servers/${SLUG}-2`);
    expect(open.status).toBe(200);
    const openBody = (await open.json()) as { meta: ServerMeta };
    expect(openBody.meta.imported).toBe(true);

    const toolsResponse = await fetch(`${base}/api/servers/${SLUG}-2/tools`);
    expect(toolsResponse.status).toBe(200);
    const toolsBody = (await toolsResponse.json()) as { tools: Array<{ name: string }>; source: string; error: string | null };
    expect(toolsBody.source).toBe("mcp");
    expect(toolsBody.error).toBeNull();
    expect(toolsBody.tools.map((tool) => tool.name)).toContain(TOOL_NAME);

    const claudeFile = path.join(appData, "Claude", "claude_desktop_config.json");
    const used = await postJson<UseResult>(`/api/servers/${SLUG}-2/use`, { target: "claude" });
    expect(used.status).toBe(200);
    expect(used.body.status).toBe("created");
    expect(used.body.configPath).toBe(claudeFile);
    expect(used.body.entry.args).toEqual([path.resolve(importedDir, "dist", "server.js")]);
    expect(used.body.envKeys).toEqual([SECRET_NAME]);
    expect(used.body.entry.env).toEqual({ [SECRET_NAME]: "********" });
    const config = JSON.parse(fs.readFileSync(claudeFile, "utf8")) as { mcpServers: Record<string, { env?: Record<string, string> }> };
    expect(config.mcpServers[`${SLUG}-2`].env).toEqual({ [SECRET_NAME]: SECRET_VALUE });

    // The imported server is a real server folder: it survives the server list and opens from disk.
    expect(folderNames()).toEqual(expect.arrayContaining([SLUG, `${SLUG}-2`]));
  });

  it("shows one plain line and creates nothing for a bad or unrelated zip", async () => {
    const before = folderNames();
    const homeBefore = fs.readdirSync(home).filter((name) => name.startsWith(".anvil-import-"));
    expect(homeBefore).toEqual([]);

    const unrelated = zipSync({ "readme.txt": new TextEncoder().encode("just some text") });
    const unrelatedResult = await postImport(unrelated);
    expect(unrelatedResult.status).toBe(400);
    expect(typeof unrelatedResult.body.error).toBe("string");
    expect(String(unrelatedResult.body.error)).toContain("not an Anvil server export");
    expect(String(unrelatedResult.body.error)).not.toContain("\n");

    const notZip = await postImport(new TextEncoder().encode("this is not a zip file"));
    expect(notZip.status).toBe(400);
    expect(String(notZip.body.error)).toContain("not a valid zip");
    expect(String(notZip.body.error)).not.toContain("\n");

    const marker = {
      format: "anvil-server-export",
      version: 1,
      slug: "broken-export",
      keychainSlug: "broken-export",
      server: {
        packageName: "@anvil/broken-export",
        displayName: "Broken",
        description: "Broken",
        brief: "Broken",
        provider: "test",
        providerLabel: "Test",
        model: "test",
        tools: [],
        secretName: SECRET_NAME,
        spec: SPEC,
      },
    };
    const incomplete = zipSync({
      "anvil-export.json": new TextEncoder().encode(JSON.stringify(marker)),
      "package.json": new TextEncoder().encode(JSON.stringify({ name: "@anvil/broken", version: "1.0.0", scripts: { build: "tsc" }, dependencies: {} })),
      "server.json": new TextEncoder().encode(JSON.stringify({ name: "io.github.anvil/broken-export", packages: [{}] })),
    });
    const incompleteResult = await postImport(incomplete);
    expect(incompleteResult.status).toBe(400);
    expect(String(incompleteResult.body.error)).toContain("src/server.ts is missing");
    expect(String(incompleteResult.body.error)).not.toContain("\n");

    expect(folderNames()).toEqual(before);
    expect(fs.readdirSync(home).filter((name) => name.startsWith(".anvil-import-"))).toEqual([]);
  });
});
