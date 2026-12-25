import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Latest published GitHub release for Anvil. */
export const RELEASES_LATEST_URL = "https://api.github.com/repos/Nom-nom-hub/anvil/releases/latest";
/** Stable download name the website points at. */
export const SETUP_ASSET_NAME = "Anvil-Setup.exe";

export interface UpdateInfo {
  ok: boolean;
  current: string;
  latest: string | null;
  available: boolean;
  tag: string | null;
  assetName: string | null;
  size: number | null;
  url: string | null;
  error: string | null;
}

export type UpdateState = "idle" | "downloading" | "ready" | "installing" | "error";

export interface UpdateStatus {
  state: UpdateState;
  received: number;
  total: number | null;
  percent: number | null;
  version: string | null;
  error: string | null;
}

const IDLE: UpdateStatus = { state: "idle", received: 0, total: null, percent: null, version: null, error: null };

/** Version of the running Anvil build (package.json sits two folders above the server module). */
export function currentVersion(): string {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
  } catch {
    // Fall through to the unknown version marker.
  }
  return "0.0.0";
}

function versionParts(version: string): number[] {
  const core = version.trim().replace(/^v/i, "").split("-")[0];
  return core.split(".").map((part) => {
    const value = Number.parseInt(part, 10);
    return Number.isFinite(value) ? value : 0;
  });
}

/** Compares two dotted versions. Returns 1 when a is newer, -1 when b is newer, 0 when equal. */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const preLeft = a.trim().replace(/^v/i, "").includes("-");
  const preRight = b.trim().replace(/^v/i, "").includes("-");
  if (preLeft !== preRight) return preLeft ? -1 : 1;
  return 0;
}

/** Only installers hosted on this project's GitHub release downloads are accepted. */
export function trustedDownloadUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "github.com" &&
      parsed.pathname.startsWith("/Nom-nom-hub/anvil/releases/download/")
    );
  } catch {
    return false;
  }
}

interface GitHubAsset {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
}

interface GitHubRelease {
  tag_name?: unknown;
  assets?: unknown;
}

export interface CheckUpdateOptions {
  current?: string;
  fetchImpl?: typeof fetch;
  feedUrl?: string;
}

/** Asks GitHub for releases/latest and compares it with the running version. Never throws. */
export async function checkForUpdate(options: CheckUpdateOptions = {}): Promise<UpdateInfo> {
  const current = options.current ?? currentVersion();
  const doFetch = options.fetchImpl ?? fetch;
  const feedUrl = options.feedUrl ?? (process.env.ANVIL_UPDATE_FEED_URL?.trim() || RELEASES_LATEST_URL);
  const fail = (error: string): UpdateInfo => ({
    ok: false,
    current,
    latest: null,
    available: false,
    tag: null,
    assetName: null,
    size: null,
    url: null,
    error,
  });

  let response: Response;
  try {
    response = await doFetch(feedUrl, {
      headers: { accept: "application/vnd.github+json", "user-agent": `anvil/${current}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    console.error(`Anvil update check failed: ${error instanceof Error ? error.message : String(error)}`);
    return fail("Could not reach GitHub to check for updates.");
  }
  if (!response.ok) {
    console.error(`Anvil update check failed: GitHub answered ${response.status}`);
    return fail("GitHub did not answer the update check.");
  }
  let data: GitHubRelease;
  try {
    data = (await response.json()) as GitHubRelease;
  } catch {
    return fail("GitHub sent an answer the updater could not read.");
  }
  const tag = typeof data.tag_name === "string" && data.tag_name.trim() ? data.tag_name.trim() : null;
  const latest = tag ? tag.replace(/^v/i, "") : null;
  if (!latest) return fail("The latest release has no version tag.");

  const available = compareVersions(latest, current) > 0;
  if (!available) {
    return { ok: true, current, latest, available: false, tag, assetName: null, size: null, url: null, error: null };
  }

  const assets: GitHubAsset[] = Array.isArray(data.assets) ? (data.assets as GitHubAsset[]) : [];
  const asset =
    assets.find((item) => item.name === SETUP_ASSET_NAME) ??
    assets.find((item) => typeof item.name === "string" && /^Anvil_.+_x64-setup\.exe$/.test(item.name));
  const url = typeof asset?.browser_download_url === "string" ? asset.browser_download_url : "";
  if (!asset || !trustedDownloadUrl(url)) {
    return fail("The latest release has no Windows installer to download.");
  }
  const size = typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size > 0 ? asset.size : null;
  return {
    ok: true,
    current,
    latest,
    available: true,
    tag,
    assetName: typeof asset.name === "string" ? asset.name : SETUP_ASSET_NAME,
    size,
    url,
    error: null,
  };
}

/** Checks the file on disk: a real Windows program (MZ + PE header) with the expected size. */
export function verifyInstallerFile(filePath: string, expectedSize?: number | null): void {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error("installer is not a file");
  if (stat.size < 200_000) throw new Error(`installer is too small (${stat.size} bytes)`);
  if (expectedSize && stat.size !== expectedSize) {
    throw new Error(`installer size is ${stat.size}, expected ${expectedSize}`);
  }
  const handle = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(64);
    if (fs.readSync(handle, header, 0, header.length, 0) < header.length) throw new Error("installer header is incomplete");
    if (header[0] !== 0x4d || header[1] !== 0x5a) throw new Error("installer does not start with MZ");
    const peOffset = header.readUInt32LE(0x3c);
    if (peOffset < 64 || peOffset > stat.size - 4) throw new Error("installer has no PE header offset");
    const signature = Buffer.alloc(4);
    fs.readSync(handle, signature, 0, 4, peOffset);
    if (signature.toString("binary") !== "PE\u0000\u0000") throw new Error("installer has no PE signature");
  } finally {
    fs.closeSync(handle);
  }
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: "ignore"; windowsHide: boolean },
) => { unref?: () => void; on?: (event: "error", listener: (error: Error) => void) => unknown };

export interface UpdateManagerOptions {
  tmpRoot?: string;
  fetchImpl?: typeof fetch;
  spawnImpl?: SpawnFn;
  platform?: NodeJS.Platform;
  localAppData?: string;
  check?: () => Promise<UpdateInfo>;
}

/**
 * Downloads the release installer to a temp folder, checks it, runs it silently
 * with /S and lets it start Anvil again. Nothing here touches %USERPROFILE%\Anvil.
 */
export class UpdateManager {
  private state: UpdateStatus = { ...IDLE };
  private abort: AbortController | null = null;
  private readonly tempDir: string;
  readonly installerPath: string;
  private readonly options: UpdateManagerOptions;

  constructor(options: UpdateManagerOptions = {}) {
    this.options = options;
    this.tempDir = options.tmpRoot ?? path.join(os.tmpdir(), "anvil-update");
    this.installerPath = path.join(this.tempDir, SETUP_ASSET_NAME);
  }

  status(): UpdateStatus {
    return { ...this.state };
  }

  /** Starts a background download. Returns right away with the current status. */
  async startDownload(info?: UpdateInfo): Promise<UpdateStatus> {
    if (this.state.state === "downloading" || this.state.state === "installing") return this.status();
    const update = info ?? (await (this.options.check ?? (() => checkForUpdate()))());
    if (!update.ok || !update.available || !update.url) {
      this.state = {
        ...IDLE,
        state: "error",
        version: update.latest,
        error: update.ok ? "Anvil is already up to date." : (update.error ?? "Could not check for updates."),
      };
      return this.status();
    }
    const controller = new AbortController();
    this.abort = controller;
    this.state = { state: "downloading", received: 0, total: update.size, percent: 0, version: update.latest, error: null };
    void this.runDownload(update, controller).catch((error: unknown) => {
      if (this.abort !== controller) return;
      this.abort = null;
      console.error(`Anvil update download failed: ${error instanceof Error ? error.message : String(error)}`);
      this.state = {
        state: "error",
        received: 0,
        total: this.state.total,
        percent: null,
        version: update.latest,
        error: "The update could not be downloaded. Check your connection and try again.",
      };
    });
    return this.status();
  }

  cancel(): UpdateStatus {
    if (this.state.state === "downloading") {
      const controller = this.abort;
      this.abort = null;
      controller?.abort();
      fs.rmSync(this.installerPath, { force: true });
      this.state = { ...IDLE };
    }
    return this.status();
  }

  private async runDownload(update: UpdateInfo, controller: AbortController): Promise<void> {
    const doFetch = this.options.fetchImpl ?? fetch;
    try {
      const response = await doFetch(update.url as string, {
        headers: { "user-agent": `anvil/${update.current}` },
        signal: controller.signal,
        redirect: "follow",
      });
      if (!response.ok || !response.body) throw new Error(`GitHub answered ${response.status}`);
      const headerLength = Number(response.headers.get("content-length") ?? "");
      const total = update.size ?? (Number.isFinite(headerLength) && headerLength > 0 ? headerLength : null);
      if (this.abort === controller) this.state.total = total;
      fs.mkdirSync(this.tempDir, { recursive: true });
      fs.rmSync(this.installerPath, { force: true });
      const handle = await fs.promises.open(this.installerPath, "w");
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (this.abort !== controller || controller.signal.aborted) {
            await reader.cancel().catch(() => undefined);
            return;
          }
          if (!value || value.length === 0) continue;
          await handle.write(Buffer.from(value));
          if (this.abort !== controller) return;
          this.state.received += value.length;
          this.state.percent = total ? Math.min(100, Math.round((this.state.received / total) * 100)) : null;
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
      if (this.abort !== controller) return;
      try {
        verifyInstallerFile(this.installerPath, update.size);
      } catch (error) {
        console.error(`Anvil update check failed: ${error instanceof Error ? error.message : String(error)}`);
        fs.rmSync(this.installerPath, { force: true });
        this.abort = null;
        this.state = {
          state: "error",
          received: 0,
          total: this.state.total,
          percent: null,
          version: update.latest,
          error: "The downloaded update is not a valid Windows installer. Try again later.",
        };
        return;
      }
      this.abort = null;
      this.state = {
        state: "ready",
        received: this.state.received,
        total: this.state.total,
        percent: 100,
        version: update.latest,
        error: null,
      };
    } catch (error) {
      if (this.abort !== controller && controller.signal.aborted) return;
      fs.rmSync(this.installerPath, { force: true });
      if (this.abort !== controller) return;
      this.abort = null;
      if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        this.state = { ...IDLE };
        return;
      }
      console.error(`Anvil update download failed: ${error instanceof Error ? error.message : String(error)}`);
      this.state = {
        state: "error",
        received: 0,
        total: this.state.total,
        percent: null,
        version: update.latest,
        error: "The update could not be downloaded. Check your connection and try again.",
      };
    }
  }

  /**
   * Runs the verified installer silently (/S /UPDATE) through a small helper script
   * that waits for the old backend and Anvil.exe to exit (so no locked node.exe or
   * partially copied templates remain), then starts the installed Anvil.exe again.
   */
  install(): UpdateStatus {
    if (this.state.state === "downloading") throw new Error("The update is still downloading.");
    if (this.state.state !== "ready") throw new Error("Download the update first.");
    try {
      verifyInstallerFile(this.installerPath);
    } catch (error) {
      console.error(`Anvil update check failed: ${error instanceof Error ? error.message : String(error)}`);
      this.state = {
        ...this.state,
        state: "error",
        error: "The downloaded installer is damaged. Check for updates and download it again.",
      };
      return this.status();
    }
    const platform = this.options.platform ?? process.platform;
    if (platform !== "win32") throw new Error("Updates install only in the Windows app.");
    const localAppData =
      this.options.localAppData ?? process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const installedExe = path.join(localAppData, "Anvil", "Anvil.exe");
    const scriptPath = path.join(this.tempDir, "install-anvil-update.cmd");
    const oldPid = process.pid;
    const script = [
      "@echo off",
      "setlocal",
      `set "OLD_PID=${oldPid}"`,
      "set /a WAITED=0",
      ":wait_backend",
      "tasklist /FI \"PID eq %OLD_PID%\" /NH 2>nul | find \"%OLD_PID%\" >nul",
      "if errorlevel 1 goto wait_app",
      "set /a WAITED+=1",
      "if %WAITED% GEQ 30 goto wait_app",
      "ping -n 2 127.0.0.1 >nul",
      "goto wait_backend",
      ":wait_app",
      "set /a APP_WAITED=0",
      ":wait_app_loop",
      "tasklist /FI \"IMAGENAME eq Anvil.exe\" /NH 2>nul | find /I \"Anvil.exe\" >nul",
      "if errorlevel 1 goto run_update",
      "set /a APP_WAITED+=1",
      "if %APP_WAITED% GEQ 15 goto run_update",
      "ping -n 2 127.0.0.1 >nul",
      "goto wait_app_loop",
      ":run_update",
      `"${this.installerPath}" /S /UPDATE`,
      "if errorlevel 1 exit /b %errorlevel%",
      `if exist "${installedExe}" start "" "${installedExe}"`,
      "exit /b 0",
    ].join("\r\n");
    fs.writeFileSync(scriptPath, script, "utf8");
    const spawnFn: SpawnFn =
      this.options.spawnImpl ??
      ((command, args, options) => {
        const child = spawn(command, args, options);
        return child as unknown as ReturnType<SpawnFn>;
      });
    const child = spawnFn("cmd.exe", ["/d", "/c", scriptPath], { detached: true, stdio: "ignore", windowsHide: true });
    child.on?.("error", (error) => console.error(`Anvil update installer could not start: ${error.message}`));
    child.unref?.();
    this.state = {
      state: "installing",
      received: this.state.received,
      total: this.state.total,
      percent: 100,
      version: this.state.version,
      error: null,
    };
    return this.status();
  }
}

export const updateManager = new UpdateManager();
