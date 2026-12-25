import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { onShutdownRequested, startAnvilServer, stopAnvilServer, waitForHealth } from "../src/server/lifecycle.js";
import type { StartedServer } from "../src/server/lifecycle.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-lifecycle-"));
const previousHome = process.env.ANVIL_HOME;

beforeAll(() => {
  process.env.ANVIL_HOME = home;
});

afterAll(() => {
  onShutdownRequested(null);
  if (previousHome === undefined) delete process.env.ANVIL_HOME;
  else process.env.ANVIL_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

afterEach(() => {
  onShutdownRequested(null);
  delete process.env.ANVIL_SHELL;
});

describe("desktop shell backend lifecycle", () => {
  it("starts on a free local port and answers health and the UI", async () => {
    const started = await startAnvilServer({ port: 0, host: "127.0.0.1" });
    try {
      expect(started.port).toBeGreaterThan(0);
      const baseUrl = `http://127.0.0.1:${started.port}`;
      const health = await fetch(`${baseUrl}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({
        ok: true,
        templates: { ok: true, missing: [], files: expect.any(Number) },
      });

      const page = await fetch(`${baseUrl}/`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(await page.text()).toContain("<div id=\"root\">");
    } finally {
      await stopAnvilServer(started.server);
    }
  });

  it("waitForHealth turns true once the backend is ready and false when it is gone", async () => {
    const started = await startAnvilServer({ port: 0, host: "127.0.0.1" });
    const baseUrl = `http://127.0.0.1:${started.port}`;
    expect(await waitForHealth(baseUrl, { timeoutMs: 2000, intervalMs: 50 })).toBe(true);
    await stopAnvilServer(started.server);
    expect(await waitForHealth(baseUrl, { timeoutMs: 300, intervalMs: 50 })).toBe(false);
  });

  it("stops politely and closes the port", async () => {
    const started = await startAnvilServer({ port: 0, host: "127.0.0.1" });
    const port = started.port;
    await stopAnvilServer(started.server);
    expect(started.server.listening).toBe(false);
    await expect(
      new Promise<void>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1");
        socket.once("connect", () => {
          socket.destroy();
          reject(new Error("port is still open"));
        });
        socket.once("error", () => resolve());
      }),
    ).resolves.toBeUndefined();
    // A second stop is safe.
    await stopAnvilServer(started.server);
  });

  it("force-closes a lingering connection after the grace period", async () => {
    const started: StartedServer = await startAnvilServer({ port: 0, host: "127.0.0.1" });
    // Hold an idle TCP connection open, like a build event stream that never ends.
    const socket = net.connect(started.port, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write("GET /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n");
    await new Promise((resolve) => setTimeout(resolve, 100));

    const before = Date.now();
    await stopAnvilServer(started.server, { graceMs: 150 });
    expect(Date.now() - before).toBeLessThan(2000);
    expect(started.server.listening).toBe(false);
    socket.destroy();
  });

  it("shutdown route is disabled unless the desktop shell enables it", async () => {
    const started = await startAnvilServer({ port: 0, host: "127.0.0.1" });
    try {
      const baseUrl = `http://127.0.0.1:${started.port}`;
      const off = await fetch(`${baseUrl}/api/shutdown`, { method: "POST" });
      expect(off.status).toBe(404);

      process.env.ANVIL_SHELL = "1";
      const fromBrowser = await fetch(`${baseUrl}/api/shutdown`, { method: "POST", headers: { origin: "https://example.test" } });
      expect(fromBrowser.status).toBe(403);
    } finally {
      await stopAnvilServer(started.server);
    }
  });

  it("shutdown route asks the shell to stop the backend once", async () => {
    process.env.ANVIL_SHELL = "1";
    const calls: string[] = [];
    onShutdownRequested(() => calls.push("stop"));

    const started = await startAnvilServer({ port: 0, host: "127.0.0.1" });
    try {
      const res = await fetch(`http://127.0.0.1:${started.port}/api/shutdown`, { method: "POST" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toEqual(["stop"]);
    } finally {
      await stopAnvilServer(started.server);
    }
  });
});
