import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCommand } from "../src/server/build/run.js";
import { scaffoldProject, writeRegistry } from "../src/server/build/scaffold.js";
import type { ServerSpec } from "../src/server/build/spec.js";
import { startAnvilServer, type StartedServer } from "../src/server/index.js";
import { listMcpTools } from "../src/server/mcp.js";
import { listProjectFiles, writeMeta, type ServerMeta } from "../src/server/projects.js";
import { SERVER_TEST_TIMEOUT_MS, smallestInputFromSchema, testServer, type ServerTestResult } from "../src/server/server-test.js";
import type { McpTool, ServerTestToolResult } from "../web/src/api.js";
import { TestServerPanel, TestServerResultView, ToolsScreen } from "../web/src/screens/ToolsScreen.js";

const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const PASS_SLUG = "pass-demo";
const MISSING_SLUG = "missing-key-demo";
const FAIL_SLUG = "failing-demo";
const STOP_SLUG = "stop-demo";
const HANG_SLUG = "hang-demo";
const SCHEMA_SLUG = "schema-demo";
const PASS_KEY_NAME = "PASS_API_KEY";
const PASS_KEY_VALUE = "sk_live_pass_test_key_123456789";
const FAIL_KEY_NAME = "FAIL_API_KEY";
const FAIL_KEY_VALUE = "sk_live_fail_test_key_987654321";
const MISSING_KEY_NAME = "MISSING_TEST_KEY";
const noop = (): void => undefined;

let home = "";
let appData = "";
let userProfile = "";
let app: StartedServer;
let base = "";
let api: Server;
let apiUrl = "";
let secretsFile = "";
const apiHits: Array<{ url: string; auth: string }> = [];
const fixtureDirs: string[] = [];
const pidFiles: Record<string, string> = {};
const previousEnv: Record<string, string | undefined> = {};

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function specFor(slug: string, secretName: string, toolNames: string[], localOnly = false): ServerSpec {
  return {
    slug,
    displayName: `Test ${slug}`,
    description: `Test fixture server ${slug} for the Test this server feature.`,
    packageName: `@anvil/${slug}`,
    api: { name: "Fake API", baseUrl: localOnly ? "https://local.invalid" : apiUrl },
    auth: { secretName, header: "authorization", scheme: "Bearer" },
    tools: toolNames.map((name) => ({
      name,
      title: name.replace(/_/g, " "),
      kind: "read" as const,
      description: `Test tool ${name} for the Test this server fixture.`,
      timeoutMs: 10_000,
      retries: 0,
      inputs: [],
    })),
  };
}

async function buildFixture(
  slug: string,
  spec: ServerSpec,
  tools: Record<string, string>,
  options: { extraStartLine?: string } = {},
): Promise<{ dir: string; meta: ServerMeta; pidFile: string }> {
  const dir = path.join(home, "servers", slug);
  const pidFile = path.join(home, `pid-${slug}.txt`);
  pidFiles[slug] = pidFile;
  fixtureDirs.push(dir);
  fs.mkdirSync(path.join(dir, ".anvil"), { recursive: true });
  scaffoldProject(dir, spec);
  writeRegistry(dir, spec);
  fs.mkdirSync(path.join(dir, "src", "tools"), { recursive: true });
  for (const [name, source] of Object.entries(tools)) {
    fs.writeFileSync(path.join(dir, "src", "tools", `${name}.ts`), source, "utf8");
  }
  const serverTsPath = path.join(dir, "src", "server.ts");
  const serverTs = fs.readFileSync(serverTsPath, "utf8").replace(/\r\n/g, "\n");
  const marker = "async function runStdio(): Promise<void> {\n  const server = createMcpServer();";
  if (!serverTs.includes(marker)) throw new Error("server.ts marker missing");
  const extra = options.extraStartLine ? `  ${options.extraStartLine}\n` : "";
  const patched = serverTs.replace(
    marker,
    `async function runStdio(): Promise<void> {\n  (await import("node:fs")).writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n${extra}  const server = createMcpServer();`,
  );
  fs.writeFileSync(serverTsPath, patched, "utf8");
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const tsc = path.join(dir, "node_modules", "typescript", "bin", "tsc");
  const command = process.platform === "win32" && /\s/.test(process.execPath) ? `"${process.execPath}"` : process.execPath;
  const built = await runCommand(command, [tsc, "-p", path.join(dir, "tsconfig.json")], { cwd: dir, timeoutMs: 120_000 });
  if (built.code !== 0 || !fs.existsSync(path.join(dir, "dist", "server.js"))) {
    throw new Error(`Fixture ${slug} build failed: ${built.output}`);
  }
  const now = new Date().toISOString();
  const meta: ServerMeta = {
    slug,
    packageName: spec.packageName,
    displayName: spec.displayName,
    description: spec.description,
    brief: `Test this server fixture ${slug}.`,
    status: "ready",
    provider: "ollama-local",
    providerLabel: "Ollama local",
    model: "fake-builder",
    createdAt: now,
    lastBuildAt: now,
    durationMs: 1,
    tools: spec.tools.map((tool) => tool.name),
    tests: null,
    testsRanAt: null,
    buildAttempts: 1,
    security: { findings: [], scannedFiles: 0 },
    spec,
    files: listProjectFiles(dir),
    secretName: spec.auth.secretName,
  };
  writeMeta(dir, meta);
  return { dir, meta, pidFile };
}

function writeStopFixture(): string {
  const dir = path.join(home, "servers", STOP_SLUG);
  const spec = specFor(STOP_SLUG, "LOCAL_NO_KEY", [], true);
  fs.mkdirSync(path.join(dir, ".anvil"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: spec.packageName, version: "1.0.0" }, null, 2), "utf8");
  fs.writeFileSync(
    path.join(dir, "server.json"),
    JSON.stringify({ name: `io.github.anvil/${STOP_SLUG}`, version: "1.0.0", packages: [{ transport: { type: "stdio" } }] }, null, 2),
    "utf8",
  );
  // CommonJS on purpose: Node prints "Error: Cannot find module 'ws'" and exits before the handshake.
  fs.writeFileSync(path.join(dir, "dist", "server.js"), 'require("ws");\n', "utf8");
  const now = new Date().toISOString();
  const meta: ServerMeta = {
    slug: STOP_SLUG,
    packageName: spec.packageName,
    displayName: spec.displayName,
    description: spec.description,
    brief: "Stops on start fixture.",
    status: "ready",
    provider: "ollama-local",
    providerLabel: "Ollama local",
    model: "fake-builder",
    createdAt: now,
    lastBuildAt: now,
    durationMs: 1,
    tools: [],
    tests: null,
    testsRanAt: null,
    buildAttempts: 1,
    security: { findings: [], scannedFiles: 0 },
    spec,
    files: ["dist/server.js", "server.json"],
    secretName: "LOCAL_NO_KEY",
  };
  writeMeta(dir, meta);
  return dir;
}

const RAW_SCHEMA_SERVER = `import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "schema-demo", version: "1.0.0" }, { capabilities: { tools: {} } });
const inputSchema = { type: "object", properties: {}, additionalProperties: false };
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "mismatch_tool",
      description: "Answer with a reply that does not fit the declared output schema.",
      inputSchema,
      outputSchema: {
        type: "object",
        properties: { count: { type: "integer" }, label: { type: "string" } },
        required: ["count", "label"],
        additionalProperties: false,
      },
      annotations,
    },
    {
      name: "missing_schema_tool",
      description: "Answer without declaring an output schema.",
      inputSchema,
      annotations,
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === "mismatch_tool") {
    const data = { count: "not a number", extra: true };
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, data }) }], structuredContent: data };
  }
  const data = { pong: true };
  return { content: [{ type: "text", text: JSON.stringify({ ok: true, data }) }], structuredContent: data };
});
await server.connect(new StdioServerTransport());
`;

function writeRawSchemaFixture(): void {
  const dir = path.join(home, "servers", SCHEMA_SLUG);
  const spec = specFor(SCHEMA_SLUG, "LOCAL_NO_KEY", ["mismatch_tool", "missing_schema_tool"], true);
  fixtureDirs.push(dir);
  fs.mkdirSync(path.join(dir, ".anvil"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: spec.packageName, version: "1.0.0", type: "module" }, null, 2), "utf8");
  fs.writeFileSync(path.join(dir, "dist", "server.js"), RAW_SCHEMA_SERVER, "utf8");
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const now = new Date().toISOString();
  const meta: ServerMeta = {
    slug: SCHEMA_SLUG,
    packageName: spec.packageName,
    displayName: spec.displayName,
    description: spec.description,
    brief: "Raw output schema fixture.",
    status: "ready",
    provider: "ollama-local",
    providerLabel: "Ollama local",
    model: "fake-builder",
    createdAt: now,
    lastBuildAt: now,
    durationMs: 1,
    tools: ["mismatch_tool", "missing_schema_tool"],
    tests: null,
    testsRanAt: null,
    buildAttempts: 1,
    security: { findings: [], scannedFiles: 0 },
    spec,
    files: ["dist/server.js", "package.json"],
    secretName: "LOCAL_NO_KEY",
  };
  writeMeta(dir, meta);
}

async function runRoute(slug: string): Promise<{ status: number; text: string; result: ServerTestResult }> {
  const response = await fetch(`${base}/api/servers/${slug}/test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const text = await response.text();
  return { status: response.status, text, result: JSON.parse(text) as ServerTestResult };
}

async function waitForPidFile(file: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (fs.existsSync(file)) {
      const pid = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`No PID was written to ${file}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectProcessGone(file: string): Promise<void> {
  const pid = await waitForPidFile(file);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (!isAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Process ${pid} is still running after the test run`);
}

const PASS_TOOLS: Record<string, string> = {
  get_weather: `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({ city: z.string().min(1).describe("City name.") });
const outputSchema = z.strictObject({ city: z.string(), temperature: z.number().nullable() });

export default defineTool({
  name: "get_weather",
  title: "Get weather",
  description: "Look up a city's current weather from the Fake API. Returns the city and temperature.",
  inputSchema,
  outputSchema,
  exampleInput: { city: "Paris" },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  timeoutMs: 10000,
  retries: 0,
  async handler(args, ctx) {
    const response = await ctx.request<{ data?: { city?: string; temperature?: number } }>({
      method: "GET",
      path: "/weather",
      query: { city: args.city },
      secret: "${PASS_KEY_NAME}",
    });
    return { city: response.data?.city ?? args.city, temperature: response.data?.temperature ?? null };
  },
});
`,
  count_items: `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({
  count: z.number().int().min(2).describe("How many items to count."),
  label: z.string().min(3).optional().describe("Optional label."),
});
const outputSchema = z.strictObject({ count: z.number().int().min(0), label: z.string().nullable() });

export default defineTool({
  name: "count_items",
  title: "Count items",
  description: "Return the requested count for the Test this server fixture without calling an API.",
  inputSchema,
  outputSchema,
  exampleInput: undefined as unknown as Record<string, unknown>,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  timeoutMs: 10000,
  retries: 0,
  async handler(args) {
    return { count: args.count, label: args.label ?? null };
  },
});
`,
  ping: `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({});
const outputSchema = z.strictObject({ pong: z.boolean() });

export default defineTool({
  name: "ping",
  title: "Ping",
  description: "Answer pong locally without calling an API or needing a key.",
  inputSchema,
  outputSchema,
  exampleInput: {},
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  timeoutMs: 10000,
  retries: 0,
  async handler() {
    return { pong: true };
  },
});
`,
};

const MISSING_TOOLS: Record<string, string> = {
  needs_api: `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({ city: z.string().min(1).describe("City name.") });
const outputSchema = z.strictObject({ ok: z.boolean() });

export default defineTool({
  name: "needs_api",
  title: "Needs API",
  description: "Call the Fake API with a key that is not saved, to test the missing key line.",
  inputSchema,
  outputSchema,
  exampleInput: { city: "Paris" },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  timeoutMs: 10000,
  retries: 0,
  async handler(args, ctx) {
    const response = await ctx.request<{ data?: unknown }>({
      method: "GET",
      path: "/weather",
      query: { city: args.city },
      secret: "${MISSING_KEY_NAME}",
    });
    return { ok: response.data !== undefined };
  },
});
`,
};

const FAIL_TOOLS: Record<string, string> = {
  always_fails: `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({ city: z.string().min(1).describe("City name.") });
const outputSchema = z.strictObject({ ok: z.boolean() });

export default defineTool({
  name: "always_fails",
  title: "Always fails",
  description: "Call an API endpoint that rejects the request, to test one failed tool line.",
  inputSchema,
  outputSchema,
  exampleInput: { city: "Nowhere" },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  timeoutMs: 10000,
  retries: 0,
  async handler(args, ctx) {
    const response = await ctx.request<{ data?: unknown }>({
      method: "GET",
      path: "/fail",
      query: { city: args.city },
      secret: "${FAIL_KEY_NAME}",
    });
    return { ok: response.data !== undefined };
  },
});
`,
  needs_input: `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({
  date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).describe("Date in YYYY-MM-DD form."),
});
const outputSchema = z.strictObject({ date: z.string() });

export default defineTool({
  name: "needs_input",
  title: "Needs input",
  description: "Require a patterned date input and no example input, so the sample test must skip it.",
  inputSchema,
  outputSchema,
  exampleInput: undefined as unknown as Record<string, unknown>,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  timeoutMs: 10000,
  retries: 0,
  async handler(args) {
    return { date: args.date };
  },
});
`,
};

const HANG_TOOLS: Record<string, string> = {
  hang_forever: `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({});
const outputSchema = z.strictObject({ never: z.boolean() });

export default defineTool({
  name: "hang_forever",
  title: "Hang forever",
  description: "Never answer a tools/call request, to test the 60 second deadline and process cleanup.",
  inputSchema,
  outputSchema,
  exampleInput: {},
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  timeoutMs: 10000,
  retries: 0,
  async handler() {
    await new Promise<void>(() => undefined);
    return { never: true };
  },
});
`,
};

beforeAll(async () => {
  for (const key of ["ANVIL_HOME", "APPDATA", "USERPROFILE", "ANVIL_UPDATE_FEED_URL", PASS_KEY_NAME, FAIL_KEY_NAME, MISSING_KEY_NAME]) {
    previousEnv[key] = process.env[key];
  }
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-server-test-"));
  appData = path.join(home, "AppData", "Roaming");
  userProfile = path.join(home, "User");
  process.env.ANVIL_HOME = home;
  process.env.APPDATA = appData;
  process.env.USERPROFILE = userProfile;
  process.env.ANVIL_UPDATE_FEED_URL = "http://127.0.0.1:9/unreachable";
  delete process.env[PASS_KEY_NAME];
  delete process.env[FAIL_KEY_NAME];
  delete process.env[MISSING_KEY_NAME];
  fs.mkdirSync(serversRoot(), { recursive: true });

  api = createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    apiHits.push({ url: req.url ?? "", auth });
    if (auth !== `Bearer ${PASS_KEY_VALUE}` && auth !== `Bearer ${FAIL_KEY_VALUE}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
      return;
    }
    if ((req.url ?? "").startsWith("/fail")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unknown city" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { city: "Paris", temperature: 20 } }));
  });
  apiUrl = `http://127.0.0.1:${await listen(api)}`;

  // Saved keys live in Anvil's fallback key store, not in the process environment.
  secretsFile = path.join(home, "secrets.json");
  fs.writeFileSync(secretsFile, JSON.stringify({ [PASS_KEY_NAME]: PASS_KEY_VALUE, [FAIL_KEY_NAME]: FAIL_KEY_VALUE }, null, 2), { encoding: "utf8", mode: 0o600 });

  await buildFixture(PASS_SLUG, specFor(PASS_SLUG, PASS_KEY_NAME, ["get_weather", "count_items", "ping"]), PASS_TOOLS, {
    extraStartLine: `console.error("[${PASS_SLUG}] debug env value:", process.env.${PASS_KEY_NAME} ?? "");`,
  });
  await buildFixture(MISSING_SLUG, specFor(MISSING_SLUG, MISSING_KEY_NAME, ["needs_api"]), MISSING_TOOLS);
  await buildFixture(FAIL_SLUG, specFor(FAIL_SLUG, FAIL_KEY_NAME, ["always_fails", "needs_input"]), FAIL_TOOLS);
  writeStopFixture();
  await buildFixture(HANG_SLUG, specFor(HANG_SLUG, "LOCAL_NO_KEY", ["hang_forever"], true), HANG_TOOLS);
  writeRawSchemaFixture();

  app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${app.port}`;
});

function serversRoot(): string {
  return path.join(home, "servers");
}

afterAll(async () => {
  await new Promise<void>((resolve) => app.server.close(() => resolve())).catch(() => undefined);
  await new Promise<void>((resolve) => api.close(() => resolve())).catch(() => undefined);
  for (const dir of fixtureDirs) {
    try {
      const link = path.join(dir, "node_modules");
      if (fs.existsSync(link)) {
        if (process.platform === "win32") fs.rmdirSync(link);
        else fs.unlinkSync(link);
      }
    } catch {
      // The link may already be gone.
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Test this server", () => {
  let passResult: ServerTestResult;
  let stopResult: ServerTestResult;
  let passMeta: ServerMeta;

  it("uses the real start command, env block and stored/schema sample inputs; passes and cleans up", async () => {
    passMeta = JSON.parse(fs.readFileSync(path.join(serversRoot(), PASS_SLUG, ".anvil", "meta.json"), "utf8")) as ServerMeta;
    const logged: string[] = [];
    const capture = (...args: unknown[]): void => {
      logged.push(args.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(" "));
    };
    const spies = [
      vi.spyOn(console, "log").mockImplementation(capture),
      vi.spyOn(console, "info").mockImplementation(capture),
      vi.spyOn(console, "warn").mockImplementation(capture),
      vi.spyOn(console, "error").mockImplementation(capture),
    ];
    try {
      const response = await runRoute(PASS_SLUG);
      passResult = response.result;
      expect(response.status).toBe(200);
      expect(response.text).not.toContain(PASS_KEY_VALUE);
      expect(logged.join("\n")).not.toContain(PASS_KEY_VALUE);
      const logsDir = path.join(home, "logs");
      if (fs.existsSync(logsDir)) {
        for (const name of fs.readdirSync(logsDir)) {
          expect(fs.readFileSync(path.join(logsDir, name), "utf8")).not.toContain(PASS_KEY_VALUE);
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(passResult.status).toBe("passed");
    expect(passResult.handshake).toBe("ok");
    expect(passResult.failureLine).toBeNull();
    expect(passResult.summary).toBe("3 tools, 3 answered");
    expect(passResult.total).toBe(3);
    expect(passResult.answered).toBe(3);
    expect(passResult.passed).toBe(3);
    expect(passResult.failed).toBe(0);
    expect(passResult.needsKey).toBe(0);
    expect(passResult.needsInput).toBe(0);
    expect(passResult.command).toEqual({
      command: "node",
      args: [path.resolve(serversRoot(), PASS_SLUG, "dist", "server.js")],
      cwd: path.resolve(serversRoot(), PASS_SLUG),
    });
    expect(passResult.env).toEqual({ [PASS_KEY_NAME]: "********" });
    expect(passResult.envKeys).toEqual([PASS_KEY_NAME]);
    expect(passResult.missingKeys).toEqual([]);

    const weather = passResult.tools.find((tool) => tool.name === "get_weather");
    expect(weather?.status).toBe("passed");
    expect(weather?.schemaFit).toBe("fits");
    expect(weather?.line).toContain("fits its output schema");
    expect(weather?.line).not.toContain("\n");
    expect(weather?.inputSource).toBe("example");
    expect(weather?.input).toEqual({ city: "Paris" });
    const counted = passResult.tools.find((tool) => tool.name === "count_items");
    expect(counted?.status).toBe("passed");
    expect(counted?.inputSource).toBe("schema");
    expect(counted?.input).toEqual({ count: 2 });
    const ping = passResult.tools.find((tool) => tool.name === "ping");
    expect(ping?.status).toBe("passed");
    expect(ping?.inputSource).toBe("example");
    expect(ping?.input).toEqual({});

    // The tool received the real key through its env block and sent it to the stub API.
    expect(apiHits.some((hit) => hit.url.startsWith("/weather") && hit.auth === `Bearer ${PASS_KEY_VALUE}`)).toBe(true);

    expect(passResult.detailsText).toContain("Env block: PASS_API_KEY=********");
    expect(passResult.detailsText).toContain("Command: node");
    expect(passResult.detailsText).toContain("Server output:");
    expect(passResult.detailsText).toContain("output schema: reply fits");
    // The fixture server printed its real key to stderr; details must mask it.
    expect(passResult.detailsText).toContain("debug env value: ********");
    expect(passResult.detailsText).not.toContain(PASS_KEY_VALUE);
    expect(JSON.stringify(passResult)).not.toContain(PASS_KEY_VALUE);

    await expectProcessGone(pidFiles[PASS_SLUG]!);
  });

  it("says in one plain line what a server printed when it stops on start", async () => {
    const response = await runRoute(STOP_SLUG);
    stopResult = response.result;
    expect(response.status).toBe(200);
    expect(stopResult.status).toBe("failed");
    expect(stopResult.handshake).toBe("failed");
    expect(stopResult.failureLine).toBe("The server stopped on start: cannot find module ws (exit code 1).");
    expect(stopResult.failureLine).not.toContain("Connection closed");
    expect(stopResult.summary).toBe("");
    expect(stopResult.tools).toEqual([]);
    expect(stopResult.total).toBe(0);
    expect(stopResult.detailsText).toContain("Server output:");
    expect(stopResult.detailsText).toContain("Cannot find module 'ws'");
    expect(stopResult.detailsText).toContain("Command: node");
  });

  it("skips a tool whose needed key is not set and says which key in the summary", async () => {
    const response = await runRoute(MISSING_SLUG);
    const result = response.result;
    expect(response.status).toBe(200);
    expect(result.status).toBe("passed");
    expect(result.summary).toBe("1 tool, 0 answered, 1 needs a key");
    expect(result.total).toBe(1);
    expect(result.answered).toBe(0);
    expect(result.needsKey).toBe(1);
    expect(result.env).toEqual({});
    expect(result.envKeys).toEqual([]);
    expect(result.missingKeys).toEqual([MISSING_KEY_NAME]);
    expect(result.tools[0]).toMatchObject({
      name: "needs_api",
      status: "needs-key",
      missingKey: MISSING_KEY_NAME,
      inputSource: null,
      input: null,
    });
    expect(result.tools[0]?.line).toBe(`needs_api — skipped: needs the key ${MISSING_KEY_NAME}, which is not set.`);
    expect(result.tools[0]?.line).not.toContain("\n");
    expect(result.detailsText).toContain("Env block: (no saved keys)");
    expect(result.detailsText).toContain(`Required keys not saved: ${MISSING_KEY_NAME}`);
    // The missing-key tool was never sent to the API.
    expect(apiHits.filter((hit) => hit.url.startsWith("/weather")).every((hit) => hit.auth === `Bearer ${PASS_KEY_VALUE}`)).toBe(true);
    await expectProcessGone(pidFiles[MISSING_SLUG]!);
  });

  it("records a failed tool with its plain reason and skips a patterned input the owner must give", async () => {
    const response = await runRoute(FAIL_SLUG);
    const result = response.result;
    expect(response.status).toBe(200);
    expect(result.status).toBe("failed");
    expect(result.summary).toBe("2 tools, 1 answered, 1 needs your input");
    expect(result.total).toBe(2);
    expect(result.answered).toBe(1);
    expect(result.passed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.needsInput).toBe(1);
    expect(result.env).toEqual({ [FAIL_KEY_NAME]: "********" });
    const failed = result.tools.find((tool) => tool.name === "always_fails");
    expect(failed).toMatchObject({ status: "failed", inputSource: "example", input: { city: "Nowhere" } });
    expect(failed?.line).toBe("always_fails — failed: The upstream API rejected the request (400): unknown city.");
    expect(failed?.line).not.toContain("\n");
    const skipped = result.tools.find((tool) => tool.name === "needs_input");
    expect(skipped).toMatchObject({ status: "needs-input", missingInput: ["date"], inputSource: null, input: null });
    expect(skipped?.line).toBe("needs_input — skipped: needs an input from you (date).");
    expect(result.detailsText).not.toContain(FAIL_KEY_VALUE);
    await expectProcessGone(pidFiles[FAIL_SLUG]!);
  });

  it("says whether each real reply fits its declared output schema", async () => {
    const response = await runRoute(SCHEMA_SLUG);
    const result = response.result;
    expect(response.status).toBe(200);
    expect(result.handshake).toBe("ok");
    expect(result.status).toBe("failed");
    expect(result.summary).toBe("2 tools, 2 answered");
    const mismatch = result.tools.find((tool) => tool.name === "mismatch_tool");
    expect(mismatch?.status).toBe("failed");
    expect(mismatch?.schemaFit).toBe("mismatch");
    expect(mismatch?.line).toContain("the reply does not fit its output schema");
    expect(mismatch?.line).not.toContain("\n");
    const missing = result.tools.find((tool) => tool.name === "missing_schema_tool");
    expect(missing?.status).toBe("failed");
    expect(missing?.schemaFit).toBe("missing");
    expect(missing?.line).toContain("the tool has no output schema");
    expect(result.detailsText).toContain("output schema: reply does not fit");
    expect(result.detailsText).toContain("output schema: missing");
  });

  it("stops a hanging tool at the deadline, says so in one plain line and leaves no process behind", async () => {
    expect(SERVER_TEST_TIMEOUT_MS).toBe(60_000);
    const result = await testServer(HANG_SLUG, { timeoutMs: 1_000 });
    expect(result.timedOut).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.handshake).toBe("ok");
    expect(result.total).toBe(1);
    expect(result.answered).toBe(0);
    expect(result.failureLine).toBe("The test stopped after 1 second.");
    expect(result.failureLine).not.toContain("\n");
    expect(result.durationMs).toBeGreaterThanOrEqual(900);
    expect(result.durationMs).toBeLessThan(8_000);
    expect(result.detailsText).toContain("Result: The test stopped after 1 second.");
    expect(await waitForPidFile(pidFiles[HANG_SLUG]!)).toBeGreaterThan(0);
    await expectProcessGone(pidFiles[HANG_SLUG]!);
  });

  it("renders the Test this server action, masked env line, per-tool marks and raw output only behind Show details", () => {
    const tools: McpTool[] = [
      {
        name: "get_weather",
        title: "Get weather",
        description: "Look up a city's current weather.",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
    ];
    const screenHtml = renderToStaticMarkup(
      createElement(ToolsScreen, {
        meta: passMeta,
        tools,
        loading: false,
        error: null,
        onGo: noop,
      }),
    );
    expect(screenHtml).toContain('id="testServerBtn"');
    expect(screenHtml).toContain("Test this server");
    expect(screenHtml).toContain('id="testPanel"');

    const closedPanel = renderToStaticMarkup(
      createElement(TestServerPanel, {
        slug: PASS_SLUG,
        open: true,
        testing: false,
        result: passResult,
        error: null,
      }),
    );
    expect(closedPanel).toContain('id="testPanel"');
    expect(closedPanel).toContain('id="testSummary"');
    expect(closedPanel).toContain("3 tools, 3 answered");
    expect(closedPanel).toContain("Keys passed in the env block: PASS_API_KEY=********.");
    expect(closedPanel).toContain("✓");
    expect(closedPanel).toContain("fits its output schema");
    expect(closedPanel).toContain("Show details");
    expect(closedPanel).toContain("Copy details");
    expect(closedPanel).toContain('aria-expanded="false"');
    expect(closedPanel).not.toContain(PASS_KEY_VALUE);
    // Raw output is in detailsText but not in the default rendered HTML.
    expect(closedPanel).not.toContain("Server output:");
    expect(closedPanel).not.toContain("debug env value");
    expect(closedPanel).not.toContain('id="testDetails"');

    const failurePanel = renderToStaticMarkup(
      createElement(TestServerPanel, {
        slug: STOP_SLUG,
        open: true,
        testing: false,
        result: stopResult,
        error: null,
      }),
    );
    expect(failurePanel).toContain('id="testFailure"');
    expect(failurePanel).toContain("The server stopped on start: cannot find module ws (exit code 1).");
    expect(failurePanel).toContain("Show details");
    expect(failurePanel).toContain("Copy details");
    expect(failurePanel).not.toContain("Require stack:");

    const fakeTool = (name: string, status: ServerTestToolResult["status"], line: string): ServerTestToolResult => ({
      name,
      status,
      line,
      reason: line.split(" — ")[1] ?? "",
      durationMs: 5,
      inputSource: status === "passed" || status === "failed" ? "example" : null,
      input: status === "passed" || status === "failed" ? {} : null,
    });
    const fake: ServerTestResult = {
      slug: "five-tools",
      status: "failed",
      summary: "5 tools, 4 answered, 1 needs a key",
      total: 5,
      answered: 4,
      passed: 3,
      failed: 1,
      needsKey: 1,
      needsInput: 0,
      handshake: "ok",
      timedOut: false,
      failureLine: null,
      tools: [
        fakeTool("a", "passed", "a — passed in 5 ms."),
        fakeTool("b", "passed", "b — passed in 5 ms."),
        fakeTool("c", "passed", "c — passed in 5 ms."),
        fakeTool("d", "failed", "d — failed: The upstream API rejected the request (400): bad input."),
        fakeTool("e", "needs-key", "e — skipped: needs the key WEATHER_API_KEY, which is not set."),
      ],
      command: { command: "node", args: ["/tmp/server.js"], cwd: "/tmp" },
      env: { WEATHER_API_KEY: "********" },
      envKeys: ["WEATHER_API_KEY"],
      missingKeys: ["OTHER_KEY"],
      detailsText: "RAW SERVER OUTPUT\nWEATHER_API_KEY=********\n",
      durationMs: 42,
    };
    const closed = renderToStaticMarkup(
      createElement(TestServerResultView, { result: fake, detailsOpen: false, onToggleDetails: noop }),
    );
    expect(closed).toContain('id="testSummary"');
    expect(closed).toContain("5 tools, 4 answered, 1 needs a key");
    expect(closed).toContain("Keys passed in the env block: WEATHER_API_KEY=********.");
    expect(closed).toContain("Required key OTHER_KEY is not saved.");
    expect(closed).toContain("✓");
    expect(closed).toContain("✗");
    expect(closed).toContain("–");
    expect(closed).toContain("d — failed: The upstream API rejected the request (400): bad input.");
    expect(closed).toContain("e — skipped: needs the key WEATHER_API_KEY, which is not set.");
    expect(closed).toContain("Show details");
    expect(closed).not.toContain("RAW SERVER OUTPUT");
    expect(closed).not.toContain('id="testDetails"');

    const open = renderToStaticMarkup(
      createElement(TestServerResultView, { result: fake, detailsOpen: true, onToggleDetails: noop }),
    );
    expect(open).toContain('id="testDetails"');
    expect(open).toContain("Hide details");
    expect(open).toContain("RAW SERVER OUTPUT");
    expect(open).toContain("WEATHER_API_KEY=********");
  });
});

describe("tools/list failure reporting", () => {
  it("reports the real stderr and exit code for a crashed server, never a bare Connection closed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-mcp-crash-"));
    try {
      fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
      fs.writeFileSync(path.join(dir, "dist", "server.js"), 'require("./tools/trigger_workflow.js");\n', "utf8");
      let caught: unknown;
      try {
        await listMcpTools(dir, { timeoutMs: 5000 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("Cannot find module './tools/trigger_workflow.js'");
      expect(message).toContain("exit code 1");
      expect(message).toContain("Last lines from the server");
      expect(message).not.toBe("MCP error -32000: Connection closed");
      expect(message).not.toMatch(/^MCP error -32000: Connection closed$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("smallestInputFromSchema", () => {
  it("builds only required fields with the smallest values the schema allows", () => {
    const schema = {
      type: "object",
      properties: {
        count: { type: "integer", minimum: 2 },
        label: { type: "string", minLength: 3 },
        note: { type: "string" },
        mode: { enum: ["fast", "slow"] },
        flag: { type: "boolean" },
        tags: { type: "array", items: { type: "string" }, minItems: 2 },
        nested: {
          type: "object",
          properties: { id: { type: "string", format: "email" } },
          required: ["id"],
          additionalProperties: false,
        },
      },
      required: ["count", "note", "mode", "flag", "tags", "nested"],
      additionalProperties: false,
    };
    expect(smallestInputFromSchema(schema)).toEqual({
      ok: true,
      value: {
        count: 2,
        note: "",
        mode: "fast",
        flag: false,
        tags: ["", ""],
        nested: { id: "ada@example.com" },
      },
    });
  });

  it("reports a patterned or unknown required input so the owner can give it", () => {
    const patterned = {
      type: "object",
      properties: { date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } },
      required: ["date"],
    };
    expect(smallestInputFromSchema(patterned)).toEqual({ ok: false, missing: ["date"] });
    const unknown = {
      type: "object",
      properties: { secret: { anyOf: [{ type: "string", pattern: "^x" }] } },
      required: ["secret"],
    };
    expect(smallestInputFromSchema(unknown)).toEqual({ ok: false, missing: ["secret"] });
    expect(smallestInputFromSchema({ type: "object", properties: {}, required: [] })).toEqual({ ok: true, value: {} });
  });
});
