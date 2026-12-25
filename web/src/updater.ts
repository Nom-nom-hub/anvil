import { useCallback, useEffect, useRef, useState } from "react";
import { api, post } from "./api";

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

export interface UpdateStatus {
  state: "idle" | "downloading" | "ready" | "installing" | "error";
  received: number;
  total: number | null;
  percent: number | null;
  version: string | null;
  error: string | null;
}

export interface Updater {
  current: string | null;
  info: UpdateInfo | null;
  checking: boolean;
  checkMessage: string | null;
  status: UpdateStatus | null;
  check: (manual?: boolean) => Promise<void>;
  startUpdate: () => Promise<void>;
  cancelUpdate: () => Promise<void>;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function updatePercent(status: UpdateStatus | null): number {
  if (!status) return 0;
  if (status.percent !== null && Number.isFinite(status.percent)) return Math.max(0, Math.min(100, Math.round(status.percent)));
  if (status.total && status.total > 0) return Math.max(0, Math.min(100, Math.round((status.received / status.total) * 100)));
  return 0;
}

export const UPDATE_CHECK_FAILED = "Could not check for updates. Check your connection and try again.";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Asks the desktop shell to close Anvil; the update helper runs the installer and opens Anvil again. */
function quitDesktopApp(): boolean {
  try {
    const shell = (window as unknown as {
      __TAURI__?: { core?: { invoke?: (command: string, args?: Record<string, unknown>) => unknown } };
    }).__TAURI__;
    if (shell?.core?.invoke) {
      void shell.core.invoke("quit_app");
      return true;
    }
  } catch {
    // Plain browser: there is no desktop shell to close.
  }
  return false;
}

/**
 * Update state for the app: one silent check on launch, a manual check from
 * Model API, and the download (progress + cancel), install and relaunch flow.
 * Nothing installs until the owner presses Update.
 */
export function useUpdater(): Updater {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkMessage, setCheckMessage] = useState<string | null>(null);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const checkingRef = useRef(false);
  const runRef = useRef(0);
  const statusRef = useRef<UpdateStatus | null>(null);
  statusRef.current = status;

  const check = useCallback(async (manual = false): Promise<void> => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    if (manual) setCheckMessage(null);
    try {
      const result = await api<UpdateInfo>("/api/update/check");
      setInfo(result);
      if (manual) {
        if (!result.ok) setCheckMessage(UPDATE_CHECK_FAILED);
        else if (!result.available) setCheckMessage(`You have the latest version (${result.current}).`);
        else setCheckMessage(null);
      }
    } catch {
      if (manual) setCheckMessage(UPDATE_CHECK_FAILED);
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }, []);

  // One silent check on launch. A failure stays quiet.
  useEffect(() => {
    void check(false);
  }, [check]);

  const cancelUpdate = useCallback(async (): Promise<void> => {
    runRef.current += 1;
    try {
      await post<UpdateStatus>("/api/update/cancel", {});
    } catch {
      // The backend may already be gone.
    }
    setStatus(null);
  }, []);

  const startUpdate = useCallback(async (): Promise<void> => {
    const current = statusRef.current;
    if (current?.state === "downloading" || current?.state === "installing") return;
    const runId = runRef.current + 1;
    runRef.current = runId;
    setCheckMessage(null);
    try {
      const first = await post<UpdateStatus>("/api/update/download", {});
      if (runRef.current !== runId) return;
      setStatus(first);
      if (first.state !== "downloading") return;
      for (;;) {
        await sleep(350);
        if (runRef.current !== runId) return;
        const now = await api<UpdateStatus>("/api/update/status");
        if (runRef.current !== runId) return;
        setStatus(now);
        if (now.state === "downloading") continue;
        if (now.state === "ready") {
          // The installer was downloaded and checked: run it silently, then close Anvil.
          const installed = await post<UpdateStatus>("/api/update/install", {});
          if (runRef.current !== runId) return;
          setStatus(installed);
          if (installed.state === "installing") {
            if (!quitDesktopApp()) {
              setCheckMessage(`Anvil ${installed.version ?? ""} is installing. Close Anvil, then open it again.`.replace(/\s+/g, " "));
            }
          }
        }
        return;
      }
    } catch (error) {
      if (runRef.current !== runId) return;
      setStatus({
        state: "error",
        received: 0,
        total: null,
        percent: null,
        version: info?.latest ?? null,
        error: error instanceof Error ? error.message : "The update could not be started.",
      });
    }
  }, [info]);

  return {
    current: info?.current ?? null,
    info,
    checking,
    checkMessage,
    status,
    check,
    startUpdate,
    cancelUpdate,
  };
}
