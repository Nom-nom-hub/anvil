import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startAnvilServer, type StartedServer } from "../src/server/index.js";
import { writeMeta, type ServerMeta } from "../src/server/projects.js";
import type { ServerUseEntry, UseResult } from "../src/server/use-server.js";

const KEY_NAME = "WEATHER_API_KEY";
const REAL_KEY = "sk_live_use_key_do_not_show_123456789";
const MISSING_KEY_NAME = "MISSING_WEATHER_KEY";
const STORED_KEY_NAME = "STORED_WEATHER_KEY";
const STORED_REAL_KEY = "stored_real_key_value_987654321";

let home = "";
let appData = "";
let userProfile = "";
let app: StartedServer;
let base = "";
const previousEnv: Record<string, string | undefined> = {};

function fakeMeta(slug: string, secretName: string): ServerMeta {
  const now = "2026-12-25T10:00:00.000Z";
  return {
    slug,
    packageName: `@anvil/${slug}`,
    displayName: slug,
    description: "Fake keyed server for the Use this server test.",
    brief: "Fake keyed server.",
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
    spec: {
      slug,
      displayName: slug,
      description: "Fake keyed server.",
      packageName: `@anvil/${slug}`,
      api: { name: "Fake API", baseUrl: "https://api.example.test" },
      auth: { secretName, header: "authorization", scheme: "Bearer" },
      tools: [],
    },
    files: ["dist/server.js", "server.json"],
    secretName,
  };
}

function makeFakeServer(slug: string, secretName: string): void {
  const dir = path.join(home, "servers", slug);
  fs.mkdirSync(path.join(dir, ".anvil"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "dist", "server.js"), "// fake built server\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "server.json"),
    JSON.stringify(
      {
        name: `io.github.anvil/${slug}`,
        version: "1.0.0",
        packages: [{ environmentVariables: [{ name: secretName, isRequired: true, isSecret: true }] }],
      },
      null,
      2,
    ),
    "utf8",
  );
  writeMeta(dir, fakeMeta(slug, secretName));
}

async function postUse(slug: string, target: "claude" | "cursor" | "vscode"): Promise<{ status: number; text: string; body: UseResult }> {
  const response = await fetch(`${base}/api/servers/${slug}/use`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ target }),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as UseResult };
}

function readConfig(file: string): { mcpServers: Record<string, ServerUseEntry> } {
  return JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers: Record<string, ServerUseEntry> };
}

beforeAll(async () => {
  for (const key of ["ANVIL_HOME", "APPDATA", "USERPROFILE", "ANVIL_UPDATE_FEED_URL", KEY_NAME, MISSING_KEY_NAME, STORED_KEY_NAME]) {
    previousEnv[key] = process.env[key];
  }
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-use-keyed-"));
  appData = path.join(home, "AppData", "Roaming");
  userProfile = path.join(home, "User");
  process.env.ANVIL_HOME = home;
  process.env.APPDATA = appData;
  process.env.USERPROFILE = userProfile;
  process.env.ANVIL_UPDATE_FEED_URL = "http://127.0.0.1:9/unreachable";
  delete process.env[KEY_NAME];
  delete process.env[MISSING_KEY_NAME];
  delete process.env[STORED_KEY_NAME];

  fs.mkdirSync(path.join(appData, "Claude"), { recursive: true });
  fs.mkdirSync(path.join(userProfile, ".cursor"), { recursive: true });
  fs.mkdirSync(path.join(appData, "Code", "User"), { recursive: true });

  makeFakeServer("keyed-demo", KEY_NAME);
  makeFakeServer("missing-demo", MISSING_KEY_NAME);
  makeFakeServer("stored-demo", STORED_KEY_NAME);
  // A key in Anvil's own fallback saved key store (secrets.json under ANVIL_HOME).
  fs.writeFileSync(path.join(home, "secrets.json"), JSON.stringify({ [STORED_KEY_NAME]: STORED_REAL_KEY }, null, 2), { encoding: "utf8", mode: 0o600 });

  app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => app.server.close(() => resolve())).catch(() => undefined);
  fs.rmSync(home, { recursive: true, force: true });
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Use this server with saved keys", () => {
  it("writes the real saved key into the entry env for Claude Desktop, Cursor and VS Code, and keeps it out of the response and logs", async () => {
    process.env[KEY_NAME] = REAL_KEY;
    const logged: string[] = [];
    const capture = (...args: unknown[]): void => {
      logged.push(args.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(" "));
    };
    const logSpy = vi.spyOn(console, "log").mockImplementation(capture);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(capture);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(capture);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
    try {
      const claudeFolder = path.join(appData, "Claude");
      const claudeFile = path.join(claudeFolder, "claude_desktop_config.json");
      fs.writeFileSync(
        claudeFile,
        JSON.stringify({ theme: "dark", mcpServers: { keep: { command: "node", args: ["keep.js"] } } }, null, 2),
        "utf8",
      );

      const claude = await postUse("keyed-demo", "claude");
      expect(claude.status).toBe(200);
      expect(claude.body.status).toBe("written");
      expect(claude.body.envKeys).toEqual([KEY_NAME]);
      expect(claude.body.missingKeys).toEqual([]);
      expect(claude.body.secretLine).toBe(`The real key for ${KEY_NAME} is written into the entry.`);
      expect(claude.body.missingLine).toBeNull();
      // The response and copy text carry the variable name with a masked value only.
      expect(claude.body.entry.env).toEqual({ [KEY_NAME]: "********" });
      expect(claude.body.snippet.mcpServers["keyed-demo"]).toEqual(claude.body.entry);
      expect(claude.body.entryText).toBe(JSON.stringify(claude.body.snippet, null, 2));
      expect(claude.body.entryText).toContain(`"${KEY_NAME}": "********"`);
      expect(claude.text).not.toContain(REAL_KEY);
      expect(claude.body.entryText).not.toContain(REAL_KEY);

      const claudeConfig = readConfig(claudeFile);
      expect(claudeConfig.mcpServers.keep).toEqual({ command: "node", args: ["keep.js"] });
      expect(claudeConfig.mcpServers["keyed-demo"].command).toBe("node");
      expect(path.isAbsolute(claudeConfig.mcpServers["keyed-demo"].args[0])).toBe(true);
      expect(claudeConfig.mcpServers["keyed-demo"].env).toEqual({ [KEY_NAME]: REAL_KEY });

      const cursor = await postUse("keyed-demo", "cursor");
      expect(cursor.status).toBe(200);
      expect(cursor.body.status).toBe("created");
      expect(cursor.text).not.toContain(REAL_KEY);
      expect(cursor.body.entry.env).toEqual({ [KEY_NAME]: "********" });
      const cursorConfig = readConfig(path.join(userProfile, ".cursor", "mcp.json"));
      expect(cursorConfig.mcpServers["keyed-demo"].env).toEqual({ [KEY_NAME]: REAL_KEY });

      const vscode = await postUse("keyed-demo", "vscode");
      expect(vscode.status).toBe(200);
      expect(vscode.body.status).toBe("created");
      expect(vscode.text).not.toContain(REAL_KEY);
      expect(vscode.body.entry.env).toEqual({ [KEY_NAME]: "********" });
      const vscodeConfig = readConfig(path.join(appData, "Code", "User", "mcp.json"));
      expect(vscodeConfig.mcpServers["keyed-demo"].env).toEqual({ [KEY_NAME]: REAL_KEY });

      // The key must not appear in any log line collected while the configs were written.
      expect(logged.join("\n")).not.toContain(REAL_KEY);
      const logsDir = path.join(home, "logs");
      if (fs.existsSync(logsDir)) {
        for (const name of fs.readdirSync(logsDir)) {
          expect(fs.readFileSync(path.join(logsDir, name), "utf8")).not.toContain(REAL_KEY);
        }
      }
    } finally {
      logSpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("says which key is missing in one plain line and still writes the entry without it", async () => {
    delete process.env[MISSING_KEY_NAME];
    const folder = path.join(appData, "Code", "User");
    const file = path.join(folder, "mcp.json");
    fs.rmSync(file, { force: true });
    const result = await postUse("missing-demo", "vscode");
    expect(result.status).toBe(200);
    expect(result.body.status).toBe("created");
    expect(result.body.envKeys).toEqual([]);
    expect(result.body.missingKeys).toEqual([MISSING_KEY_NAME]);
    expect(result.body.missingLine).toBe(`The required key ${MISSING_KEY_NAME} is not saved. The entry was written without it.`);
    expect(result.body.missingLine).not.toContain("\n");
    expect(result.body.secretLine).toBeNull();
    expect(result.body.entry.env).toBeUndefined();
    expect(result.body.entryText).not.toContain("env");
    const config = readConfig(file);
    expect(config.mcpServers["missing-demo"].env).toBeUndefined();
    expect(config.mcpServers["missing-demo"].command).toBe("node");
  });

  it("reads a saved key from Anvil's own saved key store and masks it in the copy text", async () => {
    delete process.env[STORED_KEY_NAME];
    const result = await postUse("stored-demo", "cursor");
    expect(result.status).toBe(200);
    expect(result.body.status).toBe("written");
    expect(result.body.envKeys).toEqual([STORED_KEY_NAME]);
    expect(result.body.entry.env).toEqual({ [STORED_KEY_NAME]: "********" });
    expect(result.text).not.toContain(STORED_REAL_KEY);
    expect(result.body.entryText).not.toContain(STORED_REAL_KEY);
    const config = readConfig(path.join(userProfile, ".cursor", "mcp.json"));
    expect(config.mcpServers["stored-demo"].env).toEqual({ [STORED_KEY_NAME]: STORED_REAL_KEY });
  });
});
