import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startAnvilServer } from "../src/server/index.js";
import {
  RELEASES_LATEST_URL,
  SETUP_ASSET_NAME,
  UpdateManager,
  checkForUpdate,
  compareVersions,
  currentVersion,
  trustedDownloadUrl,
  verifyInstallerFile,
  type SpawnFn,
  type UpdateInfo,
} from "../src/server/update.js";

const RELEASE_URL = "https://github.com/Nom-nom-hub/anvil/releases/download/v9.9.9/Anvil-Setup.exe";
const tempDirs: string[] = [];

function makeTemp(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `anvil-update-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

/** A file that passes the Windows executable check: MZ header and PE signature. */
function peBytes(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  buffer.write("MZ", 0, "ascii");
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write("PE\0\0", 0x80, "binary");
  return buffer;
}

function releaseJson(version: string, size = 1_500_000, assetName = SETUP_ASSET_NAME, url = RELEASE_URL): unknown {
  return { tag_name: `v${version}`, assets: [{ name: assetName, size, browser_download_url: url }] };
}

function jsonFetch(body: unknown, status = 200): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

function streamFetch(
  bytes: Buffer,
  options: { chunkSize?: number; delayMs?: number; sizeHeader?: number | null; status?: number } = {},
): typeof fetch {
  const chunkSize = options.chunkSize ?? 128 * 1024;
  const delayMs = options.delayMs ?? 0;
  return (async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          controller.enqueue(new Uint8Array(bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize))));
        }
        controller.close();
      },
    });
    const headers = new Headers();
    const sizeHeader = options.sizeHeader === undefined ? bytes.length : options.sizeHeader;
    if (sizeHeader !== null) headers.set("content-length", String(sizeHeader));
    return { ok: (options.status ?? 200) === 200, status: options.status ?? 200, headers, body: stream };
  }) as unknown as typeof fetch;
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the update state.");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function updateInfo(overrides: Partial<UpdateInfo> = {}): UpdateInfo {
  return {
    ok: true,
    current: "0.2.3",
    latest: "9.9.9",
    available: true,
    tag: "v9.9.9",
    assetName: SETUP_ASSET_NAME,
    size: 300_000,
    url: RELEASE_URL,
    error: null,
    ...overrides,
  };
}

describe("update version comparison and release check", () => {
  it("compares dotted versions and pre-releases", () => {
    expect(compareVersions("0.2.4", "0.2.3")).toBe(1);
    expect(compareVersions("0.2.10", "0.2.9")).toBe(1);
    expect(compareVersions("v0.2.3", "0.2.3")).toBe(0);
    expect(compareVersions("0.2.2", "0.2.3")).toBe(-1);
    expect(compareVersions("0.2.4-beta", "0.2.4")).toBe(-1);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
  });

  it("reads the running app version from package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as { version: string };
    expect(currentVersion()).toBe(pkg.version);
    expect(currentVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("uses the GitHub releases/latest feed by default", () => {
    expect(RELEASES_LATEST_URL).toBe("https://api.github.com/repos/Nom-nom-hub/anvil/releases/latest");
    expect(SETUP_ASSET_NAME).toBe("Anvil-Setup.exe");
  });

  it("finds a newer release with Anvil-Setup.exe and its size", async () => {
    const info = await checkForUpdate({
      current: "0.2.3",
      fetchImpl: jsonFetch(releaseJson("9.9.9", 27_000_000)),
    });
    expect(info).toMatchObject({
      ok: true,
      current: "0.2.3",
      latest: "9.9.9",
      available: true,
      tag: "v9.9.9",
      assetName: "Anvil-Setup.exe",
      size: 27_000_000,
      url: RELEASE_URL,
      error: null,
    });
  });

  it("falls back to the versioned setup exe asset when the stable name is absent", async () => {
    const info = await checkForUpdate({
      current: "0.2.3",
      fetchImpl: jsonFetch(releaseJson("9.9.9", 1000, "Anvil_9.9.9_x64-setup.exe")),
    });
    expect(info.ok).toBe(true);
    expect(info.assetName).toBe("Anvil_9.9.9_x64-setup.exe");
  });

  it("stays quiet in plain words when the app is already current", async () => {
    const info = await checkForUpdate({ current: "9.9.9", fetchImpl: jsonFetch(releaseJson("9.9.9")) });
    expect(info).toMatchObject({ ok: true, current: "9.9.9", latest: "9.9.9", available: false, error: null });
  });

  it("returns a plain error when GitHub fails or cannot be reached", async () => {
    const serverError = await checkForUpdate({ current: "0.2.3", fetchImpl: jsonFetch({ message: "rate limit" }, 403) });
    expect(serverError.ok).toBe(false);
    expect(serverError.available).toBe(false);
    expect(serverError.error).toBe("GitHub did not answer the update check.");
    expect(serverError.error).not.toContain("403");

    const offline = await checkForUpdate({
      current: "0.2.3",
      fetchImpl: (async () => {
        throw new Error("getaddrinfo ENOTFOUND api.github.com");
      }) as unknown as typeof fetch,
    });
    expect(offline.ok).toBe(false);
    expect(offline.error).toBe("Could not reach GitHub to check for updates.");
  });

  it("refuses a release without a trusted Anvil installer", async () => {
    const noAsset = await checkForUpdate({ current: "0.2.3", fetchImpl: jsonFetch({ tag_name: "v9.9.9", assets: [] }) });
    expect(noAsset.ok).toBe(false);
    expect(noAsset.error).toBe("The latest release has no Windows installer to download.");

    const otherHost = await checkForUpdate({
      current: "0.2.3",
      fetchImpl: jsonFetch(releaseJson("9.9.9", 1000, SETUP_ASSET_NAME, "https://example.com/Anvil-Setup.exe")),
    });
    expect(otherHost.ok).toBe(false);
    expect(trustedDownloadUrl(RELEASE_URL)).toBe(true);
    expect(trustedDownloadUrl("https://example.com/Anvil-Setup.exe")).toBe(false);
    expect(trustedDownloadUrl("http://github.com/Nom-nom-hub/anvil/releases/download/v1/Anvil-Setup.exe")).toBe(false);
  });
});

describe("installer file check", () => {
  it("accepts a Windows executable with the expected size and rejects other files", () => {
    const dir = makeTemp("verify");
    const good = path.join(dir, "Anvil-Setup.exe");
    fs.writeFileSync(good, peBytes(250_000));
    expect(() => verifyInstallerFile(good, 250_000)).not.toThrow();
    expect(() => verifyInstallerFile(good, 260_000)).toThrow(/expected 260000/);

    const text = path.join(dir, "notes.exe");
    fs.writeFileSync(text, "this is not a program".repeat(20_000));
    expect(() => verifyInstallerFile(text)).toThrow(/MZ/);

    const mzOnly = path.join(dir, "mz.exe");
    const bytes = peBytes(250_000);
    bytes.fill(0, 0x80, 0x84);
    fs.writeFileSync(mzOnly, bytes);
    expect(() => verifyInstallerFile(mzOnly)).toThrow(/PE signature/);

    const tiny = path.join(dir, "tiny.exe");
    fs.writeFileSync(tiny, peBytes(1000));
    expect(() => verifyInstallerFile(tiny)).toThrow(/too small/);
  });
});

describe("update download manager", () => {
  it("streams Anvil-Setup.exe to a temp folder, reports progress and checks the file", async () => {
    const tmpRoot = makeTemp("download");
    const bytes = peBytes(300_000);
    const manager = new UpdateManager({ tmpRoot, fetchImpl: streamFetch(bytes, { chunkSize: 60_000 }) });
    const first = await manager.startDownload(updateInfo({ size: bytes.length }));
    expect(first.state).toBe("downloading");
    await waitFor(() => manager.status().state !== "downloading");
    const status = manager.status();
    expect(status).toMatchObject({ state: "ready", received: bytes.length, total: bytes.length, percent: 100, version: "9.9.9", error: null });
    expect(fs.existsSync(manager.installerPath)).toBe(true);
    expect(fs.statSync(manager.installerPath).size).toBe(bytes.length);
    expect(() => verifyInstallerFile(manager.installerPath, bytes.length)).not.toThrow();
  });

  it("keeps a plain error and removes the file when the download is not a valid installer", async () => {
    const tmpRoot = makeTemp("bad");
    const junk = Buffer.alloc(300_000, 0x41);
    const info = updateInfo({ size: junk.length });
    const notPe = new UpdateManager({ tmpRoot, fetchImpl: streamFetch(junk) });
    await notPe.startDownload(info);
    await waitFor(() => notPe.status().state !== "downloading");
    expect(notPe.status().state).toBe("error");
    expect(notPe.status().error).toBe("The downloaded update is not a valid Windows installer. Try again later.");
    expect(fs.existsSync(notPe.installerPath)).toBe(false);

    const otherRoot = makeTemp("size");
    const wrongSize = new UpdateManager({ tmpRoot: otherRoot, fetchImpl: streamFetch(peBytes(300_000)) });
    await wrongSize.startDownload(updateInfo({ size: 400_000 }));
    await waitFor(() => wrongSize.status().state !== "downloading");
    expect(wrongSize.status().state).toBe("error");
    expect(fs.existsSync(wrongSize.installerPath)).toBe(false);
  });

  it("cancels a download and removes the partial file", async () => {
    const tmpRoot = makeTemp("cancel");
    const bytes = peBytes(300_000);
    const manager = new UpdateManager({ tmpRoot, fetchImpl: streamFetch(bytes, { chunkSize: 20_000, delayMs: 12 }) });
    await manager.startDownload(updateInfo({ size: bytes.length }));
    await waitFor(() => manager.status().received > 0);
    expect(manager.status().state).toBe("downloading");
    const after = manager.cancel();
    expect(after.state).toBe("idle");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(manager.status().state).toBe("idle");
    expect(fs.existsSync(manager.installerPath)).toBe(false);
  });

  it("returns a plain error instead of downloading when the check found nothing new", async () => {
    const manager = new UpdateManager({
      tmpRoot: makeTemp("none"),
      check: async () => updateInfo({ available: false, latest: "0.2.3" }),
    });
    const status = await manager.startDownload();
    expect(status.state).toBe("error");
    expect(status.error).toBe("Anvil is already up to date.");
  });

  it("runs the installer silently with /S and starts the installed Anvil again", async () => {
    const tmpRoot = makeTemp("install");
    const localAppData = makeTemp("localappdata");
    const bytes = peBytes(300_000);
    const calls: Array<{ command: string; args: string[]; options: { detached: boolean; stdio: "ignore"; windowsHide: boolean } }> = [];
    const fakeSpawn: SpawnFn = (command, args, options) => {
      calls.push({ command, args, options });
      return { unref: () => undefined };
    };
    const manager = new UpdateManager({ tmpRoot, fetchImpl: streamFetch(bytes), platform: "win32", localAppData, spawnImpl: fakeSpawn });
    await manager.startDownload(updateInfo({ size: bytes.length }));
    await waitFor(() => manager.status().state === "ready");
    const status = manager.install();
    expect(status.state).toBe("installing");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("cmd.exe");
    expect(calls[0]?.options).toMatchObject({ detached: true, stdio: "ignore", windowsHide: true });
    const scriptPath = calls[0]?.args[2] as string;
    expect(calls[0]?.args.slice(0, 2)).toEqual(["/d", "/c"]);
    const script = fs.readFileSync(scriptPath, "utf8");
    expect(script).toContain(`"${manager.installerPath}" /S /UPDATE`);
    expect(script).toContain(`start "" "${path.join(localAppData, "Anvil", "Anvil.exe")}"`);
    expect(script).toContain(`set "OLD_PID=${process.pid}"`);
    expect(script).toContain(":wait_backend");
    expect(script).toContain('tasklist /FI "PID eq %OLD_PID%"');
    expect(script).toContain(":run_update");
    expect(script).toContain("if errorlevel 1 exit /b %errorlevel%");
    // The helper never points at the user's data folder in %USERPROFILE%\Anvil.
    expect(script).not.toContain("USERPROFILE");
  });

  it("refuses to install before the download and on systems other than Windows", async () => {
    const tmpRoot = makeTemp("guard");
    const linux = new UpdateManager({ tmpRoot, fetchImpl: streamFetch(peBytes(300_000)), platform: "linux" });
    expect(() => linux.install()).toThrow(/Download the update first/);
    await linux.startDownload(updateInfo({ size: 300_000 }));
    await waitFor(() => linux.status().state === "ready");
    expect(() => linux.install()).toThrow(/Windows app/);
  });
});

describe("update HTTP routes", () => {
  it("answers the update check and status routes", async () => {
    const releaseServer = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(releaseJson("9.9.9", 27_000_000)));
    });
    await new Promise<void>((resolve) => releaseServer.listen(0, "127.0.0.1", () => resolve()));
    const address = releaseServer.address();
    const feedUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/latest`;
    const home = makeTemp("route-home");
    const previous = { home: process.env.ANVIL_HOME, feed: process.env.ANVIL_UPDATE_FEED_URL };
    process.env.ANVIL_HOME = home;
    process.env.ANVIL_UPDATE_FEED_URL = feedUrl;
    const app = await startAnvilServer({ port: 0, host: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const check = (await (await fetch(`${base}/api/update/check`)).json()) as UpdateInfo;
      expect(check.ok).toBe(true);
      expect(check.available).toBe(true);
      expect(check.latest).toBe("9.9.9");
      expect(check.assetName).toBe("Anvil-Setup.exe");
      expect(check.size).toBe(27_000_000);
      expect(check.current).toBe(currentVersion());

      const status = (await (await fetch(`${base}/api/update/status`)).json()) as { state: string };
      expect(status.state).toBe("idle");

      const cancel = await fetch(`${base}/api/update/cancel`, { method: "POST" });
      expect(cancel.status).toBe(200);
      expect(((await cancel.json()) as { state: string }).state).toBe("idle");

      const install = await fetch(`${base}/api/update/install`, { method: "POST" });
      expect(install.status).toBe(400);
      expect(((await install.json()) as { error: string }).error).toContain("Download the update first");
    } finally {
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
      await new Promise<void>((resolve) => releaseServer.close(() => resolve()));
      if (previous.home === undefined) delete process.env.ANVIL_HOME;
      else process.env.ANVIL_HOME = previous.home;
      if (previous.feed === undefined) delete process.env.ANVIL_UPDATE_FEED_URL;
      else process.env.ANVIL_UPDATE_FEED_URL = previous.feed;
    }
  });
});
