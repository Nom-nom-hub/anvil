import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BUILD_TIMEOUTS } from "../src/server/build/verify.js";
import { createProvider } from "../src/server/providers/index.js";
import { DEFAULT_MODEL_IDLE_MS, formatWait, modelIdleMs } from "../src/server/providers/stream.js";

type Mode = { kind: "slow-ok" } | { kind: "stall" } | { kind: "hang" };

let server: Server;
let url: string;
let mode: Mode = { kind: "slow-ok" };
const previousIdle = process.env.ANVIL_MODEL_IDLE_MS;

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (mode.kind === "hang") return; // Never answer, like a model that is still loading.
      if (mode.kind === "stall") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hel" } }] })}\n\n`);
        return; // Then send nothing more.
      }
      // Slow but steady: one chunk every 90 ms for about 630 ms in total. That is longer
      // than the idle limit used in the test, but no single gap is longer than it.
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      let index = 0;
      const timer = setInterval(() => {
        if (index === 0) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "plan " } }] })}\n\n`);
        } else if (index <= 6) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `c${index - 1} ` } }] })}\n\n`);
        } else {
          clearInterval(timer);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
        index += 1;
      }, 90);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.closeAllConnections?.();
  if (previousIdle === undefined) delete process.env.ANVIL_MODEL_IDLE_MS;
  else process.env.ANVIL_MODEL_IDLE_MS = previousIdle;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const local = () => createProvider({ provider: "ollama-local", baseUrl: url, model: "slow-model" });

describe("generous model-call and build-loop timeouts", () => {
  it("lets a slow model finish as long as it keeps sending data, past the idle limit in total", async () => {
    process.env.ANVIL_MODEL_IDLE_MS = "200";
    mode = { kind: "slow-ok" };
    const deltas: string[] = [];
    const reasoning: string[] = [];
    const started = Date.now();
    const result = await local().chat({
      model: "slow-model",
      messages: [{ role: "user", content: "Write the tool" }],
      onDelta: (text) => deltas.push(text),
      onReasoning: (text) => reasoning.push(text),
    });
    const took = Date.now() - started;
    expect(took).toBeGreaterThan(200); // The call really ran longer than the idle limit.
    expect(result.content).toBe("c0 c1 c2 c3 c4 c5 ");
    expect(deltas.join("")).toBe("c0 c1 c2 c3 c4 c5 ");
    expect(reasoning.join("")).toBe("plan ");
  });

  it("says plainly what happened when a streaming model goes silent for too long", async () => {
    process.env.ANVIL_MODEL_IDLE_MS = "200";
    mode = { kind: "stall" };
    const started = Date.now();
    const failure = await local()
      .chat({ model: "slow-model", messages: [{ role: "user", content: "hi" }], onDelta: () => undefined })
      .then(
        () => null,
        (error: unknown) => error as Error,
      );
    expect(failure).not.toBeNull();
    expect(failure?.message).toContain("Ollama local");
    expect(failure?.message).toContain("sent nothing for");
    expect(failure?.message).toContain("stopped waiting");
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it("stops waiting on a model that never starts answering, with a plain message", async () => {
    process.env.ANVIL_MODEL_IDLE_MS = "200";
    mode = { kind: "hang" };
    const failure = await local()
      .chat({ model: "slow-model", messages: [{ role: "user", content: "hi" }] })
      .then(
        () => null,
        (error: unknown) => error as Error,
      );
    expect(failure).not.toBeNull();
    expect(failure?.message).toContain("sent nothing for");
    expect(failure?.message).toContain("Ollama local model");
  });

  it("keeps default limits generous and lets ANVIL_MODEL_IDLE_MS override them", () => {
    expect(DEFAULT_MODEL_IDLE_MS).toBeGreaterThanOrEqual(30 * 60_000);
    delete process.env.ANVIL_MODEL_IDLE_MS;
    expect(modelIdleMs()).toBe(DEFAULT_MODEL_IDLE_MS);
    process.env.ANVIL_MODEL_IDLE_MS = "1234";
    expect(modelIdleMs()).toBe(1234);
    process.env.ANVIL_MODEL_IDLE_MS = "0";
    expect(modelIdleMs()).toBe(DEFAULT_MODEL_IDLE_MS);

    expect(BUILD_TIMEOUTS.installMs).toBeGreaterThanOrEqual(10 * 60_000);
    expect(BUILD_TIMEOUTS.buildMs).toBeGreaterThanOrEqual(5 * 60_000);
    expect(BUILD_TIMEOUTS.testMs).toBeGreaterThanOrEqual(5 * 60_000);
    expect(formatWait(90_000)).toBe("2 minutes");
  });
});
