import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAnvilServer, type StartedServer } from "../src/server/index.js";
import { deleteServer, writeMeta, type ServerMeta } from "../src/server/projects.js";

let home: string;
let serversRoot: string;
let outsideDir: string;
let app: StartedServer;
let base: string;
let linkCreated = false;
const previousHome = process.env.ANVIL_HOME;

function metaFor(slug: string): ServerMeta {
  return {
    slug,
    packageName: `@anvil/${slug}`,
    displayName: slug,
    description: "test server",
    brief: "A server made by the delete test.",
    status: "ready",
    provider: "ollama-local",
    providerLabel: "Ollama local",
    model: "test-model",
    createdAt: new Date().toISOString(),
    lastBuildAt: new Date().toISOString(),
    durationMs: 1,
    tools: [],
    tests: null,
    testsRanAt: null,
    buildAttempts: 1,
    security: { findings: [], scannedFiles: 0 },
    spec: {
      slug,
      displayName: slug,
      description: "test server",
      packageName: `@anvil/${slug}`,
      api: { name: "Test", baseUrl: "https://example.test" },
      auth: { secretName: "TEST_KEY", header: "authorization", scheme: "Bearer" },
      tools: [],
    },
    files: ["src/server.ts"],
    secretName: "TEST_KEY",
  };
}

function makeServer(slug: string): string {
  const dir = path.join(serversRoot, slug);
  fs.mkdirSync(path.join(dir, ".anvil"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "server.ts"), `// ${slug}\n`, "utf8");
  writeMeta(dir, metaFor(slug));
  return dir;
}

async function del(urlPath: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${urlPath}`, { method: "DELETE" });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function listSlugs(): Promise<string[]> {
  const response = await fetch(`${base}/api/servers`);
  const body = (await response.json()) as { servers: Array<{ slug: string }> };
  return body.servers.map((server) => server.slug).sort();
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-delete-"));
  process.env.ANVIL_HOME = home;
  serversRoot = path.join(home, "servers");
  fs.mkdirSync(serversRoot, { recursive: true });
  outsideDir = path.join(home, "outside");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "keep.txt"), "must stay", "utf8");
  fs.writeFileSync(path.join(home, "keep.txt"), "must stay", "utf8");
  fs.writeFileSync(path.join(serversRoot, "notes.txt"), "not a server", "utf8");
  makeServer("alpha");
  makeServer("beta");
  try {
    fs.symlinkSync(outsideDir, path.join(serversRoot, "linked"), process.platform === "win32" ? "junction" : "dir");
    linkCreated = true;
  } catch {
    linkCreated = false;
  }
  app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  if (previousHome === undefined) delete process.env.ANVIL_HOME;
  else process.env.ANVIL_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("deleting an MCP server", () => {
  it("lists real server folders before the delete", async () => {
    expect(await listSlugs()).toEqual(["alpha", "beta"]);
  });

  it("removes the server folder under the Anvil data folder and its list entry", async () => {
    const result = await del("/api/servers/alpha");
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ok: true, slug: "alpha" });
    expect(fs.existsSync(path.join(serversRoot, "alpha"))).toBe(false);
    expect(await listSlugs()).toEqual(["beta"]);
    // Other servers and files outside the server folder are untouched.
    expect(fs.existsSync(path.join(serversRoot, "beta", "src", "server.ts"))).toBe(true);
    expect(fs.existsSync(path.join(home, "keep.txt"))).toBe(true);
    expect(fs.existsSync(path.join(serversRoot, "notes.txt"))).toBe(true);
  });

  it("returns 404 for a server that is already gone or is not a server folder", async () => {
    const again = await del("/api/servers/alpha");
    expect(again.status).toBe(404);
    expect(String(again.body.error)).toContain("Server not found");

    const notFolder = await del("/api/servers/notes");
    expect(notFolder.status).toBe(404);
    expect(fs.existsSync(path.join(serversRoot, "notes.txt"))).toBe(true);
  });

  it("never deletes anything outside the Anvil servers folder", async () => {
    // Traversal attempts are rejected by the route or by deleteServer itself.
    for (const urlPath of ["/api/servers/..%2Fkeep.txt", "/api/servers/%2E%2E", "/api/servers/alpha%2F..%2F..%2Fkeep.txt"]) {
      const result = await del(urlPath);
      expect(result.status).toBe(404);
    }
    expect(fs.existsSync(path.join(home, "keep.txt"))).toBe(true);

    expect(() => deleteServer("../outside")).toThrow(/Invalid server name/);
    expect(() => deleteServer("..")).toThrow(/Invalid server name/);
    expect(() => deleteServer("a/b")).toThrow(/Invalid server name/);
    expect(() => deleteServer("alpha/../beta")).toThrow(/Invalid server name/);
    expect(fs.existsSync(path.join(outsideDir, "keep.txt"))).toBe(true);
    expect(fs.existsSync(path.join(serversRoot, "beta"))).toBe(true);
  });

  it("refuses to delete through a symlink or junction that points outside the data folder", async () => {
    if (!linkCreated) return; // Windows without symlink rights: covered by the slug checks above.
    const result = await del("/api/servers/linked");
    expect(result.status).toBe(404);
    expect(fs.existsSync(path.join(outsideDir, "keep.txt"))).toBe(true);
    expect(() => deleteServer("linked")).toThrow(/Server not found/);
    expect(fs.existsSync(path.join(outsideDir, "keep.txt"))).toBe(true);
  });

  it("keeps the remaining server usable after a delete", async () => {
    const detail = await fetch(`${base}/api/servers/beta`);
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as { meta: { slug: string } };
    expect(body.meta.slug).toBe("beta");
  });
});
