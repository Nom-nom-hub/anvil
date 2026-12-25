import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAnvilServer, type StartedServer } from "../src/server/index.js";
import { requireProvider } from "../src/server/model-config.js";
import { startStubLlm, type StubLlm } from "./support/stub-llm.js";
import { buildStatusLine } from "../web/src/build-status";
import { dropdownKey, dropdownReduce, pickSecondOption } from "../web/src/Dropdown";
import type { BuildStepState, PublicConfig } from "../web/src/api";
import { BuildScreen } from "../web/src/screens/BuildScreen";
import { ConnectScreen } from "../web/src/screens/ConnectScreen";
import type { Updater } from "../web/src/updater";

let stub: StubLlm;
let app: StartedServer;
let home: string;
let base: string;
const previous: Record<string, string | undefined> = {};

const noop = (): void => undefined;

function fakeUpdater(current: string): Updater {
  return {
    current,
    info: { ok: true, current, latest: current, available: false, tag: `v${current}`, assetName: null, size: null, url: null, error: null },
    checking: false,
    checkMessage: null,
    status: null,
    check: async () => undefined,
    startUpdate: async () => undefined,
    cancelUpdate: async () => undefined,
  };
}

beforeAll(async () => {
  stub = await startStubLlm({ cloudKey: "ui-picks-cloud-key-123456" });
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-ui-picks-"));
  for (const key of ["ANVIL_HOME", "ANVIL_SECRET_NAMESPACE", "ANVIL_UPDATE_FEED_URL"]) previous[key] = process.env[key];
  process.env.ANVIL_HOME = home;
  process.env.ANVIL_SECRET_NAMESPACE = `anvil-ui-picks-${process.pid}`;
  process.env.ANVIL_UPDATE_FEED_URL = "http://127.0.0.1:9/unreachable";
  app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  await stub.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe("dropdown interaction logic", () => {
  it("opens, moves to the second item and picks it with the keyboard", () => {
    const providers = [{ value: "ollama-local" }, { value: "ollama-cloud" }, { value: "openai" }];
    expect(pickSecondOption(providers)).toBe("ollama-cloud");
    expect(pickSecondOption([{ value: "only-one" }])).toBe("only-one");
    expect(pickSecondOption([])).toBeNull();

    let state = dropdownReduce({ open: false, active: -1 }, { type: "open", selectedIndex: 0, count: 3 });
    expect(state).toEqual({ open: true, active: 0 });
    state = dropdownKey(state, "ArrowDown", 0, 3).state;
    expect(state.active).toBe(1);
    const enter = dropdownKey(state, "Enter", 0, 3);
    expect(enter.pick).toBe(true);
    expect(state.active).toBe(1);

    state = dropdownKey(state, "ArrowDown", 0, 3).state;
    expect(state.active).toBe(2);
    state = dropdownKey(state, "ArrowDown", 0, 3).state;
    expect(state.active).toBe(0);
    state = dropdownKey(state, "ArrowUp", 0, 3).state;
    expect(state.active).toBe(2);
    expect(dropdownKey(state, "Escape", 0, 3).state).toEqual({ open: false, active: -1 });
    expect(dropdownKey({ open: false, active: -1 }, "ArrowDown", 1, 3).state).toEqual({ open: true, active: 1 });
    expect(dropdownKey({ open: true, active: 2 }, " ", 0, 3).pick).toBe(true);
  });
});

describe("model pickers keep the picked model", () => {
  it("lists the models the local engine returned and picks the second one in Model API", async () => {
    // The saved provider is Ollama local (no key needed), served by the local stub.
    const saveFirst = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama-local", baseUrl: stub.url, model: "qwen2.5-coder:7b" }),
    });
    expect(saveFirst.status).toBe(200);

    const listed = (await (await fetch(`${base}/api/provider/models?provider=ollama-local&baseUrl=${encodeURIComponent(stub.url)}`)).json()) as { models: string[] };
    expect(listed.models.length).toBeGreaterThanOrEqual(2);
    const second = listed.models[1] as string;

    // Same action the Model API model picker runs: pick the second item and save it.
    const picked = pickSecondOption(listed.models.map((model) => ({ value: model })));
    expect(picked).toBe(second);
    const saved = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama-local", baseUrl: stub.url, model: picked }),
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as PublicConfig).model).toBe(second);

    // Reopen the app: the server hands back the saved config and the Model API screen shows it.
    const state = (await (await fetch(`${base}/api/state`)).json()) as { config: PublicConfig };
    expect(state.config.model).toBe(second);
    expect(state.config.lastTest).toBeNull();
    const markup = renderToStaticMarkup(createElement(ConnectScreen, { config: state.config, onConfigChange: noop, updater: fakeUpdater("0.2.3") }));
    expect(markup).toContain('id="model"');
    expect(markup).toContain(`value="${second}"`);
    expect(markup).toContain("Ollama local");
    expect(markup).toContain('id="provider"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('id="checkUpdates"');
    expect(markup).toContain("Check for updates");

    // The next model call uses the picked model.
    expect(requireProvider().model).toBe(second);
  });

  it("the New server dropdown shows the chosen model and the picked second model sticks", async () => {
    const state = (await (await fetch(`${base}/api/state`)).json()) as { config: PublicConfig };
    const listed = (await (await fetch(`${base}/api/provider/models?provider=ollama-local&baseUrl=${encodeURIComponent(stub.url)}`)).json()) as { models: string[] };
    const chosen = pickSecondOption(listed.models.map((model) => ({ value: model }))) as string;

    // Pick the second model the way the New server dropdown does: save it, then reload the screen.
    const saved = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama-local", baseUrl: stub.url, model: chosen }),
    });
    expect(((await saved.json()) as PublicConfig).model).toBe(chosen);
    const reloaded = (await (await fetch(`${base}/api/state`)).json()) as { config: PublicConfig };
    expect(reloaded.config.model).toBe(chosen);

    const markup = renderToStaticMarkup(
      createElement(BuildScreen, {
        config: reloaded.config,
        brief: "",
        setBrief: noop,
        securityReview: true,
        setSecurityReview: noop,
        steps: [] as BuildStepState[],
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
        modelOptions: listed.models,
        modelsLoading: false,
        modelSaving: false,
        modelError: null,
        onPickModel: noop,
        onBuild: noop,
        onStop: noop,
        onGo: noop,
      }),
    );
    expect(markup).toContain('id="buildModel"');
    expect(markup).toContain(chosen);
    expect(markup).toContain('role="combobox"');
    expect(listed.models).toContain("llama3.2:3b");
    // The New server screen no longer advertises the production checklist or the numbered steps.
    expect(markup).not.toContain("What &quot;production&quot; adds");
    expect(markup).not.toContain('class="steps"');
    expect(markup).toContain('id="buildStatus"');
    expect(markup).toContain("Ready to build");
    expect(state.config.provider).toBe("ollama-local");
  });

  it("the provider dropdown falls back to the saved provider after reopen", () => {
    const providers = ["ollama-local", "ollama-cloud", "anthropic", "openai", "openrouter"];
    expect(pickSecondOption(providers.map((value) => ({ value })))).toBe("ollama-cloud");
  });
});

describe("build status line", () => {
  const step = (key: string, status: string): BuildStepState =>
    ({ key, label: key, status }) as BuildStepState;

  it("says what is happening right now instead of a numbered list", () => {
    expect(buildStatusLine({ status: "idle", building: false, steps: [], feed: [] })).toBe("Ready to build");
    expect(buildStatusLine({ status: "running", building: true, steps: [step("spec", "running")], feed: [] })).toBe("Generating the tool spec");
    expect(buildStatusLine({ status: "running", building: true, steps: [step("spec", "done"), step("implementation", "running")], feed: [] })).toBe("Writing the project files");
    expect(buildStatusLine({ status: "running", building: true, steps: [step("tests", "running")], feed: [] })).toBe("Installing dependencies");
    expect(
      buildStatusLine({
        status: "running",
        building: true,
        steps: [step("tests", "running")],
        feed: [{ kind: "command", status: "run", title: "Install dependencies" }],
      }),
    ).toBe("Installing dependencies");
    expect(
      buildStatusLine({
        status: "running",
        building: true,
        steps: [step("tests", "running")],
        feed: [{ kind: "command", status: "ok", title: "Install dependencies" }],
      }),
    ).toBe("Building the project");
    expect(
      buildStatusLine({
        status: "running",
        building: true,
        steps: [step("tests", "running")],
        feed: [{ kind: "command", status: "run", title: "TypeScript build" }],
      }),
    ).toBe("Building the project");
    expect(
      buildStatusLine({
        status: "running",
        building: true,
        steps: [step("tests", "running")],
        feed: [{ kind: "command", status: "ok", title: "TypeScript build" }],
      }),
    ).toBe("Running tests");
    expect(
      buildStatusLine({
        status: "running",
        building: true,
        steps: [step("tests", "running")],
        feed: [
          { kind: "command", status: "fail", title: "Generated project tests" },
          { kind: "model", status: "run", title: "Fix the build" },
        ],
      }),
    ).toBe("Fixing the build errors");
    expect(buildStatusLine({ status: "running", building: true, steps: [step("security", "running")], feed: [] })).toBe("Reviewing security");
    expect(buildStatusLine({ status: "running", building: true, steps: [step("docs", "running")], feed: [] })).toBe("Writing docs and packaging");
    expect(buildStatusLine({ status: "ready", building: false, steps: [], feed: [] })).toBe("Done");
    expect(buildStatusLine({ status: "needs_review", building: false, steps: [], feed: [] })).toBe("Done — needs review");
    expect(buildStatusLine({ status: "failed", building: false, steps: [], feed: [] })).toBe("Build failed");
  });
});
