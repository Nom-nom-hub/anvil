import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BRIEF_TOO_LARGE_MESSAGE, MAX_BRIEF_BODY_BYTES, MAX_BRIEF_BYTES } from "../src/server/routes.js";
import type { BuildStepState, PublicConfig } from "../web/src/api.js";
import { BRIEF_LIMIT_BYTES, BRIEF_TOO_LARGE_NOTE, briefBytes, briefSizeNote } from "../web/src/brief.js";
import { BuildScreen } from "../web/src/screens/BuildScreen.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const noop = (): void => undefined;

describe("long briefs", () => {
  it("uses the same 32 MB limit in the app and the local server and states it plainly", () => {
    expect(BRIEF_LIMIT_BYTES).toBe(32_000_000);
    expect(MAX_BRIEF_BYTES).toBe(BRIEF_LIMIT_BYTES);
    expect(MAX_BRIEF_BODY_BYTES).toBeGreaterThan(MAX_BRIEF_BYTES);
    expect(BRIEF_TOO_LARGE_MESSAGE).toBe("The brief is too large. The limit is 32 MB.");
    expect(briefSizeNote(0)).toBe("You can paste up to 32 MB of text.");
    expect(briefSizeNote(8_500_000)).toContain("8.5 MB");
    expect(briefSizeNote(8_500_000)).toContain("32 MB");
    const tooLong = briefSizeNote(32_000_001);
    expect(tooLong).toContain("The brief is too large. The limit is 32 MB.");
    expect(tooLong).toContain("Shorten it before you build.");
    expect(BRIEF_TOO_LARGE_NOTE).toContain("The limit is 32 MB.");
    expect(briefBytes("é")).toBe(2);
    expect(briefBytes("a".repeat(8_500_000))).toBe(8_500_000);
  });

  it("shows the live size and limit under the brief box and keeps the box uncontrolled", () => {
    const markup = renderToStaticMarkup(
      createElement(BuildScreen, {
        config: null as PublicConfig | null,
        brief: "Connect to the example API so an assistant can list records.",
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
    expect(markup).toContain('id="briefSize"');
    expect(markup).toContain("32 MB");
    expect(markup).not.toContain("The brief is too large");

    const source = fs.readFileSync(path.join(repoRoot, "web", "src", "screens", "BuildScreen.tsx"), "utf8");
    expect(source).toContain("defaultValue={brief}");
    expect(source).not.toMatch(/value=\{brief\}/);
    expect(source).toContain("briefSizeNote(bytes)");
    expect(source).toContain("disabled={building || briefOverLimit}");
    expect(source).toContain("onClick={() => setBrief(recipe.brief)}");

    const app = fs.readFileSync(path.join(repoRoot, "web", "src", "App.tsx"), "utf8");
    const guard = app.indexOf("briefBytes(brief) > BRIEF_LIMIT_BYTES");
    const post = app.indexOf('post<{ buildId: string }>("/api/build"');
    expect(guard).toBeGreaterThan(0);
    expect(post).toBeGreaterThan(guard);
    expect(app).toContain("BRIEF_TOO_LARGE_NOTE");
  });
});
