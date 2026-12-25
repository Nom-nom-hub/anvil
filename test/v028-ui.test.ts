import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ServerSpec } from "../src/server/build/spec.js";
import type { ServerMeta } from "../src/server/projects.js";
import type { McpTool, UseResult } from "../web/src/api.js";
import { ServersScreen } from "../web/src/screens/ServersScreen.js";
import { ToolsScreen, UseServerPanel } from "../web/src/screens/ToolsScreen.js";

const noop = (): void => undefined;

const SPEC: ServerSpec = {
  slug: "weather-demo",
  displayName: "Weather demo",
  description: "Connect to the Fake Weather API so an assistant can look up a city's current weather.",
  packageName: "@anvil/weather-demo",
  api: { name: "Fake Weather API", baseUrl: "https://api.example.test" },
  auth: { secretName: "WEATHER_API_KEY", header: "authorization", scheme: "Bearer" },
  tools: [
    {
      name: "get_weather",
      title: "Get weather",
      kind: "read",
      description: "Look up a city's current weather from the Fake Weather API.",
      timeoutMs: 10_000,
      retries: 0,
      inputs: [{ name: "city", type: "string", required: true, description: "City name." }],
    },
  ],
};

function metaFor(slug: string, extra: Partial<ServerMeta> = {}): ServerMeta {
  return {
    slug,
    packageName: `@anvil/${slug}`,
    displayName: "Weather demo",
    description: SPEC.description,
    brief: "Weather demo fixture.",
    status: "ready",
    provider: "ollama-local",
    providerLabel: "Ollama local",
    model: "fake-builder",
    createdAt: "2026-12-25T10:00:00.000Z",
    lastBuildAt: "2026-12-25T10:00:00.000Z",
    durationMs: 1,
    tools: ["get_weather"],
    tests: null,
    testsRanAt: null,
    buildAttempts: 1,
    security: { findings: [], scannedFiles: 0 },
    spec: { ...SPEC, slug, packageName: `@anvil/${slug}` },
    files: ["src/tools/get_weather.ts", "server.json"],
    secretName: "WEATHER_API_KEY",
    ...extra,
  };
}

const TOOLS: McpTool[] = [
  {
    name: "get_weather",
    title: "Get weather",
    description: "Look up a city's current weather.",
    inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

function fakeUseResult(extra: Partial<UseResult> = {}): UseResult {
  const entry = {
    command: "node",
    args: ["C:\\Anvil\\servers\\weather-demo\\dist\\server.js"],
    env: { WEATHER_API_KEY: "********" },
  };
  const snippet = { mcpServers: { "weather-demo": entry } };
  return {
    target: "claude",
    label: "Claude Desktop",
    configPath: "C:\\Users\\Ada\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
    entry,
    snippet,
    entryText: JSON.stringify(snippet, null, 2),
    status: "written",
    message: "Saved the server entry to C:\\Users\\Ada\\AppData\\Roaming\\Claude\\claude_desktop_config.json.",
    backupPath: null,
    restartNote: "Restart Claude Desktop to load this server.",
    envKeys: ["WEATHER_API_KEY"],
    missingKeys: [],
    secretLine: "The real key for WEATHER_API_KEY is written into the entry.",
    missingLine: null,
    ...extra,
  };
}

describe("v0.2.8 SSR checks", () => {
  it("renders the masked env line and the plain real-key line in the Use this server panel", () => {
    const html = renderToStaticMarkup(
      createElement(UseServerPanel, {
        slug: "weather-demo",
        open: true,
        target: "claude",
        result: fakeUseResult(),
        busy: null,
        error: null,
        onPick: noop,
      }),
    );
    expect(html).toContain('id="usePanel"');
    expect(html).toContain('id="useSecretNote"');
    expect(html).toContain("The real key for WEATHER_API_KEY is written into the entry.");
    expect(html).toContain("WEATHER_API_KEY");
    expect(html).toContain("********");
    expect(html).not.toContain('id="useMissingKey"');

    const missing = fakeUseResult({
      entry: { command: "node", args: ["C:\\Anvil\\servers\\weather-demo\\dist\\server.js"] },
      snippet: { mcpServers: { "weather-demo": { command: "node", args: ["C:\\Anvil\\servers\\weather-demo\\dist\\server.js"] } } },
      entryText: JSON.stringify({ mcpServers: { "weather-demo": { command: "node", args: ["C:\\Anvil\\servers\\weather-demo\\dist\\server.js"] } } }, null, 2),
      envKeys: [],
      missingKeys: ["WEATHER_API_KEY"],
      secretLine: null,
      missingLine: "The required key WEATHER_API_KEY is not saved. The entry was written without it.",
    });
    const missingHtml = renderToStaticMarkup(
      createElement(UseServerPanel, {
        slug: "weather-demo",
        open: true,
        target: "claude",
        result: missing,
        busy: null,
        error: null,
        onPick: noop,
      }),
    );
    expect(missingHtml).toContain('id="useMissingKey"');
    expect(missingHtml).toContain("The required key WEATHER_API_KEY is not saved. The entry was written without it.");
    expect(missingHtml).not.toContain('id="useSecretNote"');
  });

  it("renders Export on a built server and Import on the server list, plus the imported mark", () => {
    const toolsHtml = renderToStaticMarkup(
      createElement(ToolsScreen, {
        meta: metaFor("weather-demo"),
        tools: TOOLS,
        loading: false,
        error: null,
        onGo: noop,
      }),
    );
    expect(toolsHtml).toContain('id="exportBtn"');
    expect(toolsHtml).toContain(">Export</button>");

    const servers = [metaFor("weather-demo"), metaFor("weather-demo-2", { imported: true, importedFrom: "weather-demo", importedAt: "2026-12-25T10:05:00.000Z" })];
    const serversHtml = renderToStaticMarkup(
      createElement(ServersScreen, {
        servers,
        serversDir: "C:\\Users\\Ada\\Anvil\\servers",
        onOpen: noop,
        onDelete: async () => undefined,
        onNew: noop,
        onImported: noop,
      }),
    );
    expect(serversHtml).toContain('id="importBtn"');
    expect(serversHtml).toContain(">Import</button>");
    expect(serversHtml).toContain('id="importFile"');
    expect(serversHtml).toContain('type="file"');
    expect(serversHtml).toContain('accept=".zip,application/zip"');
    expect(serversHtml).toContain('id="export-weather-demo"');
    expect(serversHtml).toContain('id="export-weather-demo-2"');
    expect(serversHtml).toContain(">Export</button>");
    expect(serversHtml).toContain('id="imported-weather-demo-2"');
    expect(serversHtml).toContain(">imported</span>");
  });
});
