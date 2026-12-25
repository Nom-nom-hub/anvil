import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildManager } from "../src/server/build/pipeline.js";
import { startAnvilServer, type StartedServer } from "../src/server/index.js";
import { createProvider } from "../src/server/providers/index.js";
import { SERVER_TEST_TIMEOUT_MS } from "../src/server/server-test.js";
import type { BuildMetrics, BuildStepState, FeedItem, PublicConfig } from "../web/src/api.js";
import { formatWorkingTime } from "../web/src/feed-follow.js";
import { BuildScreen } from "../web/src/screens/BuildScreen.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const noop = (): void => undefined;

type Mode = "slow-ok" | "hang" | "error-500";

let server: Server;
let url = "";
let mode: Mode = "slow-ok";
let chatRequests = 0;
let hangAborted = 0;
const openHangResponses = new Set<ServerResponse>();
const previousEnv: Record<string, string | undefined> = {};
let home = "";
let app: StartedServer;
let base = "";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(check: () => T | undefined | null | false, label: string, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await sleep(25);
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function localProvider() {
  return createProvider({ provider: "ollama-local", baseUrl: url, model: "slow-model" });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && requestUrl.pathname === "/api/tags") {
      writeJson(res, 200, { models: [{ name: "slow-model", model: "slow-model" }] });
      return;
    }
    if (req.method === "POST" && (requestUrl.pathname === "/v1/chat/completions" || requestUrl.pathname === "/chat/completions")) {
      chatRequests += 1;
      req.resume();
      req.on("end", () => {
        if (mode === "error-500") {
          writeJson(res, 500, { error: { message: "upstream model crashed for real" } });
          return;
        }
        if (mode === "hang") {
          openHangResponses.add(res);
          let closed = false;
          const markClosed = (): void => {
            if (closed) return;
            closed = true;
            if (!res.writableEnded) hangAborted += 1;
            openHangResponses.delete(res);
          };
          res.on("close", markClosed);
          req.on("aborted", markClosed);
          return; // Never answer; only Stop aborts this request.
        }
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "thinking " } }] })}\n\n`);
        const timer = setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "slow answer" }, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }, 450);
        res.on("close", () => clearTimeout(timer));
      });
      return;
    }
    writeJson(res, 404, { error: { message: `No stub route for ${req.method} ${requestUrl.pathname}` } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  for (const key of ["ANVIL_HOME", "ANVIL_UPDATE_FEED_URL", "ANVIL_MODEL_IDLE_MS"]) previousEnv[key] = process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-waits-"));
  process.env.ANVIL_HOME = home;
  process.env.ANVIL_UPDATE_FEED_URL = "http://127.0.0.1:9/unreachable";
  process.env.ANVIL_MODEL_IDLE_MS = "50";
  app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${app.port}`;
});

afterEach(() => {
  mode = "slow-ok";
  for (const res of openHangResponses) res.destroy();
  openHangResponses.clear();
  server.closeAllConnections?.();
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => app.server.close(() => resolve())).catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("model waits have no limit", () => {
  it("lets a very slow model finish after a long silent gap, ignoring the old idle setting", async () => {
    process.env.ANVIL_MODEL_IDLE_MS = "50";
    mode = "slow-ok";
    const deltas: string[] = [];
    const reasoning: string[] = [];
    const started = Date.now();
    const result = await localProvider().chat({
      model: "slow-model",
      messages: [{ role: "user", content: "Write the tool" }],
      onDelta: (text) => deltas.push(text),
      onReasoning: (text) => reasoning.push(text),
    });
    const took = Date.now() - started;
    expect(took).toBeGreaterThan(350);
    expect(result.content).toBe("slow answer");
    expect(deltas.join("")).toBe("slow answer");
    expect(reasoning.join("")).toBe("thinking ");
  });

  it("keeps waiting on a silent model until the caller aborts, then reports cancellation", async () => {
    process.env.ANVIL_MODEL_IDLE_MS = "50";
    mode = "hang";
    const controller = new AbortController();
    const pending = localProvider()
      .chat({ model: "slow-model", messages: [{ role: "user", content: "hi" }], onDelta: () => undefined, signal: controller.signal })
      .then(
        () => "resolved" as const,
        (error: unknown) => error as Error,
      );
    const early = await Promise.race([pending, sleep(350).then(() => "pending" as const)]);
    expect(early).toBe("pending"); // Still waiting, well past the old 50 ms idle cutoff.
    controller.abort();
    const outcome = await pending;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain("Ollama local");
    expect((outcome as Error).message).toContain("cancelled");
  });

  it("shows the real reason once and does not retry when a model request dies on its own", async () => {
    mode = "error-500";
    const before = chatRequests;
    const started = buildManager.start(
      { brief: "Build a server that lists widgets for the owner." },
      { provider: localProvider(), model: "slow-model", providerId: "ollama-local", label: "Ollama local" },
    );
    const view = await waitFor(
      () => {
        const current = buildManager.get(started.buildId);
        return current && current.status !== "running" ? current : null;
      },
      "failed build",
    );
    expect(chatRequests - before).toBe(1);
    expect(view.status).toBe("failed");
    expect(view.error).toContain("HTTP 500");
    expect(view.error).toContain("upstream model crashed for real");
    const feedHits = view.activity.filter(
      (entry) => entry.text.includes("upstream model crashed for real") || (entry.detail ?? "").includes("upstream model crashed for real"),
    );
    expect(feedHits).toHaveLength(1);
    expect(feedHits[0]?.kind).toBe("model");
    expect(feedHits[0]?.status).toBe("fail");
    expect(view.activity.filter((entry) => entry.kind === "error")).toHaveLength(0);
  });

  it("keeps a build waiting on a very slow scripted provider, shows Working with the timer and Stop, and Stop cancels the request", async () => {
    mode = "hang";
    const abortedBefore = hangAborted;
    const requestsBefore = chatRequests;
    const configured = await fetch(`${base}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "ollama-local", baseUrl: url, model: "slow-model" }),
    });
    expect(configured.status).toBe(200);

    const started = await fetch(`${base}/api/build`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ brief: "Build a server that lists widgets for the owner." }),
    });
    expect(started.status).toBe(200);
    const { buildId } = (await started.json()) as { buildId: string };

    await waitFor(() => chatRequests > requestsBefore && buildManager.get(buildId)?.activity.some((entry) => entry.kind === "model" && entry.status === "run"), "slow model request");
    await sleep(350); // Far past ANVIL_MODEL_IDLE_MS=50: the request must still be open.
    const state = (await (await fetch(`${base}/api/state`)).json()) as { config: PublicConfig };
    const running = await (await fetch(`${base}/api/builds/${buildId}`)).json() as {
      status: string;
      brief: string;
      steps: BuildStepState[];
      metrics: BuildMetrics;
      activity: FeedItem[];
      startedAt: number;
      error: string | null;
    };
    expect(running.status).toBe("running");
    expect(hangAborted - abortedBefore).toBe(0);

    const runningHtml = renderToStaticMarkup(
      createElement(BuildScreen, {
        config: state.config,
        brief: running.brief,
        setBrief: noop,
        securityReview: true,
        setSecurityReview: noop,
        steps: running.steps,
        feed: running.activity,
        metrics: running.metrics,
        status: "running",
        building: true,
        startedAt: running.startedAt,
        endedAt: null,
        now: running.startedAt + 760_000,
        files: [],
        rootName: "server",
        error: null,
        modelOptions: ["slow-model"],
        modelsLoading: false,
        modelSaving: false,
        modelError: null,
        onPickModel: noop,
        onBuild: noop,
        onStop: noop,
        onGo: noop,
      }),
    );
    expect(runningHtml).toContain("Working, 12m 40s");
    expect(runningHtml).toContain('id="buildStopBtn"');
    expect(runningHtml).toContain(">Stop</button>");
    expect(runningHtml).toContain('id="buildTimer"');

    const stopped = await fetch(`${base}/api/builds/${buildId}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as { ok: boolean }).ok).toBe(true);

    const failed = await waitFor(
      () => {
        const current = buildManager.get(buildId);
        return current && current.status !== "running" ? current : null;
      },
      "stopped build",
    );
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("Build stopped.");
    expect(failed.activity.some((entry) => entry.kind === "error" && entry.title === "Build stopped" && entry.text.includes("You pressed Stop"))).toBe(true);
    expect(failed.activity.some((entry) => entry.kind === "model" && entry.status === "fail")).toBe(true);
    await waitFor(() => hangAborted > abortedBefore, "aborted model request");
    expect(chatRequests - requestsBefore).toBe(1);

    const finishedHtml = renderToStaticMarkup(
      createElement(BuildScreen, {
        config: state.config,
        brief: failed.brief,
        setBrief: noop,
        securityReview: true,
        setSecurityReview: noop,
        steps: failed.steps,
        feed: failed.activity,
        metrics: failed.metrics,
        status: "failed",
        building: false,
        startedAt: failed.startedAt,
        endedAt: failed.endedAt,
        now: failed.endedAt ?? Date.now(),
        files: [],
        rootName: "server",
        error: failed.error,
        modelOptions: ["slow-model"],
        modelsLoading: false,
        modelSaving: false,
        modelError: null,
        onPickModel: noop,
        onBuild: noop,
        onStop: noop,
        onGo: noop,
      }),
    );
    expect(finishedHtml).not.toContain("Working,");
    expect(finishedHtml).not.toContain('id="buildStopBtn"');
    expect(finishedHtml).toContain("You pressed Stop. The build was cancelled.");
    expect(finishedHtml.match(/Build stopped/g)?.length).toBe(1);

    const again = await fetch(`${base}/api/builds/${buildId}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(((await again.json()) as { ok: boolean }).ok).toBe(false);
  });

  it("keeps the short 60 second limit only on Test this server and has no build-command or model idle cutoffs", () => {
    expect(SERVER_TEST_TIMEOUT_MS).toBe(60_000);
    expect(formatWorkingTime(760_000)).toBe("12m 40s");
    const stream = read("src/server/providers/stream.ts");
    expect(stream).not.toContain("ANVIL_MODEL_IDLE_MS");
    expect(stream).not.toContain("setTimeout");
    const verify = read("src/server/build/verify.ts");
    expect(verify).not.toContain("BUILD_TIMEOUTS");
    expect(verify).not.toContain("timeoutMs");
    const openai = read("src/server/providers/openai-compatible.ts");
    const anthropic = read("src/server/providers/anthropic.ts");
    expect(openai).not.toContain("AbortSignal.timeout");
    expect(anthropic).not.toContain("AbortSignal.timeout");
  });
});
