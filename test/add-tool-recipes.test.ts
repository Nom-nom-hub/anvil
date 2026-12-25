import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ServerSpec } from "../src/server/build/spec.js";
import type { ServerMeta } from "../src/server/projects.js";
import type { AddToolState, McpTool } from "../web/src/api.js";
import { AddToolPanel } from "../web/src/AddToolControls.js";
import { STARTER_RECIPES } from "../web/src/recipes.js";
import { BuildScreen } from "../web/src/screens/BuildScreen.js";
import { ToolsScreen } from "../web/src/screens/ToolsScreen.js";

const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const API_KEY_NAME = "TRY_API_KEY";
const noop = (): void => undefined;

const SPEC: ServerSpec = {
  slug: "add-demo",
  displayName: "Add demo",
  description: "Connect to the Fake API so an assistant can list customers by email address.",
  packageName: "@anvil/add-demo",
  api: { name: "Fake API", baseUrl: "https://api.example.test" },
  auth: { secretName: API_KEY_NAME, header: "authorization", scheme: "Bearer" },
  tools: [
    {
      name: "list_customers",
      title: "List customers",
      kind: "read",
      description: "List customers from the Fake API so an assistant can find a customer by email address.",
      timeoutMs: 10_000,
      retries: 0,
      inputs: [{ name: "email", type: "string", required: true, description: "Customer email address." }],
    },
  ],
};

const META: ServerMeta = {
  slug: "add-demo",
  packageName: "@anvil/add-demo",
  displayName: "Add demo",
  description: SPEC.description,
  brief: "Add tool SSR fixture",
  status: "ready",
  provider: "ollama-local",
  providerLabel: "Ollama local",
  model: "fake-builder",
  createdAt: "2026-12-25T09:00:00.000Z",
  lastBuildAt: "2026-12-25T09:00:00.000Z",
  durationMs: 1,
  tools: ["list_customers"],
  tests: null,
  testsRanAt: null,
  buildAttempts: 1,
  security: { findings: [], scannedFiles: 0 },
  spec: SPEC,
  files: ["src/tools/list_customers.ts"],
  secretName: API_KEY_NAME,
  newTools: ["list_customers"],
};

const TOOLS: McpTool[] = [
  {
    name: "list_customers",
    title: "List customers",
    description: "List customers from the Fake API so an assistant can find a customer by email address.",
    inputSchema: { type: "object", properties: { email: { type: "string" } }, required: ["email"] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

describe("Add a tool panel SSR", () => {
  it("renders the Add a tool button, panel and new mark with a server that has tools", () => {
    const html = renderToStaticMarkup(
      createElement(ToolsScreen, {
        meta: META,
        tools: TOOLS,
        loading: false,
        error: null,
        onGo: noop,
      }),
    );
    expect(html).toContain('id="addToolBtn"');
    expect(html).toContain("Add a tool");
    expect(html).toContain('id="addToolPanel"');
    expect(html).toContain('hidden=""');
    expect(html).toContain('id="addToolSentence"');
    expect(html).toContain("look up a city");
    expect(html).toContain("current weather");
    expect(html).toContain('id="addToolMakeBtn"');
    expect(html).toContain("Write the tool");
    expect(html).toContain("Save tool");
    expect(html).toContain("Nothing changes until you press Save tool");
    expect(html).toContain('class="m new"');
    expect(html).toContain(">new</span>");
  });

  it("renders a pending add-tool result with Save tool and the plain key line", () => {
    const state: AddToolState = {
      slug: "add-local",
      pending: {
        tool: "count_words",
        title: "Count words",
        description: "Count words locally.",
        file: "src/tools/count_words.ts",
        beforeVersion: "1.0.0",
        afterVersion: "1.0.1",
        line: 'The new tool "count_words" passed the build and the tool list.',
        callLine: `The tool needs the key ${API_KEY_NAME}, and it is not saved. The tool was still kept.`,
        needsKey: true,
        missingKey: API_KEY_NAME,
        untrusted: false,
        createdAt: "2026-12-25T09:00:00.000Z",
      },
      last: null,
      added: [],
      saved: [],
    };
    const html = renderToStaticMarkup(
      createElement(AddToolPanel, {
        slug: "add-local",
        open: true,
        sentence: "count words",
        onSentenceChange: noop,
        state,
        busy: null,
        error: null,
        onMake: noop,
        onSave: noop,
      }),
    );
    expect(html).not.toContain('hidden=""');
    expect(html).toContain("count_words");
    expect(html).toContain("Save tool");
    expect(html).toContain('id="addToolSaveBtn"');
    expect(html).toContain(API_KEY_NAME);
    expect(html).toContain("not saved");
    expect(html).toContain("still kept");
    expect(html).toContain("1.0.0 to 1.0.1");
  });
});

describe("Recipe row SSR", () => {
  it("renders Plain server and four or more real no-key recipes, and only fills the brief box", () => {
    expect(STARTER_RECIPES.length).toBeGreaterThanOrEqual(5);
    expect(STARTER_RECIPES[0]?.label).toBe("Plain server");
    expect(STARTER_RECIPES.map((recipe) => recipe.label)).toEqual([
      "Plain server",
      "Notes",
      "Calculator",
      "Date and time",
      "Read local files",
      "Random picker",
    ]);
    for (const recipe of STARTER_RECIPES) {
      expect(recipe.brief).toMatch(/no API key/i);
      expect(recipe.brief).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
      expect(recipe.brief).not.toContain("!");
    }
    const html = renderToStaticMarkup(
      createElement(BuildScreen, {
        config: null,
        brief: "",
        setBrief: noop,
        securityReview: true,
        setSecurityReview: noop,
        steps: [],
        feed: [],
        metrics: { tools: 0, testsPassed: 0, testsTotal: 0, securityFindings: 0, attempts: 0 },
        status: "idle",
        building: false,
        startedAt: null,
        endedAt: null,
        now: 0,
        files: [],
        rootName: "server",
        error: null,
        modelOptions: [],
        modelsLoading: false,
        modelSaving: false,
        modelError: null,
        onPickModel: noop,
        onBuild: noop,
        onStop: noop,
        onGo: noop,
      }),
    );
    expect(html).toContain('id="recipeRow"');
    expect(html).toContain('aria-label="Starter recipes"');
    for (const recipe of STARTER_RECIPES) {
      expect(html).toContain(`id="recipe-${recipe.id}"`);
      expect(html).toContain(`>${recipe.label}</button>`);
    }
    const source = fs.readFileSync(path.join(repoRoot, "web", "src", "screens", "BuildScreen.tsx"), "utf8");
    expect(source).toContain("onClick={() => setBrief(recipe.brief)}");
    expect(source).not.toContain("EXAMPLES");
  });
});
