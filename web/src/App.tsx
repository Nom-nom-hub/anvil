import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActivityEntry, BuildEvent, BuildMetrics, BuildStepState, FeedItem, McpTool, PackageData, PublicConfig, ServerMeta } from "./api";
import { api, del, post } from "./api";
import { BRIEF_LIMIT_BYTES, BRIEF_TOO_LARGE_NOTE, briefBytes } from "./brief";
import { formatBytes, updatePercent, useUpdater } from "./updater";
import { BuildScreen } from "./screens/BuildScreen";
import { ConnectScreen } from "./screens/ConnectScreen";
import { DoesScreen } from "./screens/DoesScreen";
import { ServersScreen } from "./screens/ServersScreen";
import { ShipScreen } from "./screens/ShipScreen";
import { TestsScreen } from "./screens/TestsScreen";
import { ToolsScreen } from "./screens/ToolsScreen";

type Screen = "build" | "servers" | "tools" | "tests" | "ship" | "connect" | "does";

const TITLES: Record<Screen, string> = {
  build: "New server",
  servers: "Servers",
  tools: "Tools",
  tests: "Inspector & tests",
  ship: "Package",
  connect: "Model API",
  does: "What this build does",
};

// The only navigation in the app: one plain-text tab row in the top toolbar.
const TABS: Array<{ target: Screen; label: string }> = [
  { target: "build", label: "New server" },
  { target: "servers", label: "Servers" },
  { target: "tools", label: "Tools" },
  { target: "tests", label: "Inspector & tests" },
  { target: "ship", label: "Package" },
  { target: "connect", label: "Model API" },
  { target: "does", label: "What this build does" },
];

// Real OS window title for each screen. The app draws no title bar of its own.
const WINDOW_TITLES: Record<Screen, string> = {
  build: "Anvil — new server",
  servers: "Anvil — servers",
  tools: "Anvil — tools",
  tests: "Anvil — inspector & tests",
  ship: "Anvil — package",
  connect: "Anvil — model API",
  does: "Anvil — what this build does",
};

const STEP_DEFS: Array<{ key: BuildStepState["key"]; label: string }> = [
  { key: "spec", label: "Spec and tool design" },
  { key: "implementation", label: "Implementation with typed schemas" },
  { key: "tests", label: "Contract and snapshot tests" },
  { key: "security", label: "Security review and secret scan" },
  { key: "docs", label: "Docs, changelog and packaging" },
];

const EMPTY_METRICS: BuildMetrics = { tools: 0, testsPassed: 0, testsTotal: 0, securityFindings: 0, attempts: 0 };

function initialScreen(): Screen {
  const hash = window.location.hash.replace("#", "");
  return hash in TITLES ? (hash as Screen) : "build";
}

export function App() {
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [servers, setServers] = useState<ServerMeta[]>([]);
  const [serversDir, setServersDir] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  const [activeSlug, setActiveSlug] = useState<string | null>(null);
  const [meta, setMeta] = useState<ServerMeta | null>(null);
  const [tools, setTools] = useState<McpTool[]>([]);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [pkg, setPkg] = useState<PackageData | null>(null);
  const [pkgLoading, setPkgLoading] = useState(false);

  // Build state (kept while the app is open so a finished build stays visible).
  const [brief, setBrief] = useState("");
  const [securityReview, setSecurityReview] = useState(true);
  const [building, setBuilding] = useState(false);
  const [steps, setSteps] = useState<BuildStepState[]>(STEP_DEFS.map((step) => ({ ...step, status: "pending" })));
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [metrics, setMetrics] = useState<BuildMetrics>(EMPTY_METRICS);
  const [buildStatus, setBuildStatus] = useState<"idle" | "running" | "ready" | "needs_review" | "failed">("idle");
  const [buildSlug, setBuildSlug] = useState<string | null>(null);
  const [buildStartedAt, setBuildStartedAt] = useState<number | null>(null);
  const [buildEndedAt, setBuildEndedAt] = useState<number | null>(null);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const eventSourceRef = useRef<EventSource | null>(null);
  const buildIdRef = useRef<string | null>(null);

  const [testsRunning, setTestsRunning] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const activeSlugRef = useRef<string | null>(null);
  const buildSlugRef = useRef<string | null>(null);

  // In-app updates: silent check on launch, manual check on Model API, download + install.
  const updater = useUpdater();
  // Models the saved provider returned, used by the model dropdown on New server.
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);

  const refreshServers = useCallback(async (): Promise<ServerMeta[]> => {
    const result = await api<{ servers: ServerMeta[]; serversDir: string }>("/api/servers");
    setServers(result.servers);
    setServersDir(result.serversDir);
    return result.servers;
  }, []);

  const refreshPackage = useCallback(async (slug: string): Promise<void> => {
    setPkgLoading(true);
    try {
      const data = await api<PackageData>(`/api/servers/${slug}/package`);
      if (activeSlugRef.current === slug) setPkg(data);
    } catch {
      if (activeSlugRef.current === slug) setPkg(null);
    } finally {
      if (activeSlugRef.current === slug) setPkgLoading(false);
    }
  }, []);

  const loadServer = useCallback(
    async (slug: string): Promise<void> => {
      activeSlugRef.current = slug;
      setActiveSlug(slug);
      try {
        window.localStorage.setItem("anvil.active", slug);
      } catch {
        // Private mode or storage disabled: the active server just is not remembered.
      }
      setTools([]);
      setToolsError(null);
      setPkg(null);
      setTestError(null);
      try {
        const detail = await api<{ meta: ServerMeta; dir: string }>(`/api/servers/${slug}`);
        if (activeSlugRef.current !== slug) return;
        setMeta(detail.meta);
        setToolsLoading(true);
        void api<{ tools: McpTool[]; error: string | null }>(`/api/servers/${slug}/tools`)
          .then((result) => {
            if (activeSlugRef.current !== slug) return;
            setTools(result.tools);
            setToolsError(result.error);
          })
          .catch((error: unknown) => {
            if (activeSlugRef.current === slug) setToolsError(error instanceof Error ? error.message : "Could not list tools.");
          })
          .finally(() => {
            if (activeSlugRef.current === slug) setToolsLoading(false);
          });
        void refreshPackage(slug);
      } catch (error) {
        if (activeSlugRef.current === slug) {
          setMeta(null);
          setToolsError(error instanceof Error ? error.message : "Could not open the server.");
        }
      }
    },
    [refreshPackage],
  );

  useEffect(() => {
    void (async () => {
      try {
        const state = await api<{ config: PublicConfig; servers: ServerMeta[]; serversDir: string }>("/api/state");
        setConfig(state.config);
        setServers(state.servers);
        setServersDir(state.serversDir);
        let saved: string | null = null;
        try {
          saved = window.localStorage.getItem("anvil.active");
        } catch {
          saved = null;
        }
        const slug = saved && state.servers.some((server) => server.slug === saved) ? saved : (state.servers[0]?.slug ?? null);
        if (slug) void loadServer(slug);
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : "Could not reach the Anvil backend.");
      }
    })();
    return () => {
      eventSourceRef.current?.close();
    };
  }, [loadServer]);

  // Load the model list for the saved provider so New server can offer a model dropdown.
  useEffect(() => {
    if (!config?.provider || !config.baseUrl) {
      setModelOptions([]);
      return;
    }
    let cancelled = false;
    setModelsLoading(true);
    api<{ models: string[]; error?: string }>(`/api/provider/models?provider=${config.provider}&baseUrl=${encodeURIComponent(config.baseUrl)}`)
      .then((result) => {
        if (!cancelled) setModelOptions(result.models);
      })
      .catch(() => {
        if (!cancelled) setModelOptions([]);
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [config?.provider, config?.baseUrl]);

  useEffect(() => {
    if (!building) return;
    const timer = window.setInterval(() => setNow(Date.now()), 400);
    return () => window.clearInterval(timer);
  }, [building]);

  const go = useCallback((next: Screen) => {
    setScreen(next);
    window.history.replaceState(null, "", `#${next}`);
  }, []);

  // Picking a model on New server saves it right away, so it sticks after a restart
  // and the next build sends it to the engine.
  const pickModel = useCallback(
    async (nextModel: string): Promise<void> => {
      if (!config?.provider || nextModel === config.model) return;
      setModelSaving(true);
      setModelError(null);
      try {
        const saved = await post<PublicConfig>("/api/config", { provider: config.provider, baseUrl: config.baseUrl ?? undefined, model: nextModel });
        setConfig(saved);
      } catch (error) {
        setModelError(error instanceof Error ? error.message : "Could not save the model.");
      } finally {
        setModelSaving(false);
      }
    },
    [config?.provider, config?.baseUrl, config?.model],
  );

  // Keep the real OS window title in step with the open screen.
  useEffect(() => {
    const title = WINDOW_TITLES[screen];
    document.title = title;
    try {
      const shell = (window as unknown as { __TAURI__?: { core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => unknown } } }).__TAURI__;
      shell?.core?.invoke?.("set_window_title", { title });
    } catch {
      /* no desktop shell (plain browser) */
    }
  }, [screen]);

  const startBuild = useCallback(async () => {
    if (building) return;
    const text = brief.trim();
    const startedAt = Date.now();
    if (briefBytes(brief) > BRIEF_LIMIT_BYTES) {
      setBuildStatus("idle");
      setBuildError(null);
      setFeed([{ seq: 0, at: startedAt, kind: "log", level: "warn", title: "", text: BRIEF_TOO_LARGE_NOTE, durationMs: 0 }]);
      return;
    }
    if (text.length < 10) {
      setBuildStatus("idle");
      setBuildError(null);
      setFeed([{ seq: 0, at: startedAt, kind: "log", level: "warn", title: "", text: "Describe what the server should do first (at least 10 characters).", durationMs: 0 }]);
      return;
    }
    eventSourceRef.current?.close();
    buildSlugRef.current = null;
    buildIdRef.current = null;
    setBuildSlug(null);
    setBuildError(null);
    setBuilding(true);
    setBuildStatus("running");
    setBuildStartedAt(startedAt);
    setBuildEndedAt(null);
    setNow(startedAt);
    setSteps(STEP_DEFS.map((step) => ({ ...step, status: "pending" })));
    setFeed([{ seq: 0, at: startedAt, kind: "log", level: "dim", title: "", text: "starting build…", durationMs: 0 }]);
    setMetrics(EMPTY_METRICS);

    try {
      const { buildId } = await post<{ buildId: string }>("/api/build", { brief: text, options: { securityReview } });
      buildIdRef.current = buildId;
      const source = new EventSource(`/api/builds/${buildId}/events`);
      eventSourceRef.current = source;
      source.onmessage = (message) => {
        let event: BuildEvent;
        try {
          event = JSON.parse(message.data as string) as BuildEvent;
        } catch {
          return;
        }
        if (event.type === "log") {
          setFeed((previous) => [...previous, { seq: event.seq, at: event.at, kind: "log", level: event.level, title: "", text: event.text, durationMs: event.durationMs ?? 0 }]);
        } else if (event.type === "activity") {
          const entry: ActivityEntry = event.entry;
          setFeed((previous) => {
            const index = entry.callId !== undefined ? previous.findIndex((item) => item.callId === entry.callId) : -1;
            if (index >= 0) {
              const next = [...previous];
              next[index] = { ...next[index], ...entry, seq: next[index].seq, at: next[index].at };
              return next;
            }
            return [...previous, { ...entry }];
          });
        } else if (event.type === "step") {
          setSteps((previous) => previous.map((step) => (step.key === event.step.key ? event.step : step)));
        } else if (event.type === "metrics") {
          setMetrics(event.metrics);
        } else if (event.type === "done") {
          source.close();
          eventSourceRef.current = null;
          if (buildIdRef.current === buildId) buildIdRef.current = null;
          setBuilding(false);
          setBuildStatus(event.status);
          setBuildEndedAt(Date.now());
          if (event.error) setBuildError(event.error);
          if (event.slug) {
            buildSlugRef.current = event.slug;
            setBuildSlug(event.slug);
            void refreshServers();
            void loadServer(event.slug);
          }
        }
      };
      source.onerror = () => {
        if (source.readyState === EventSource.CLOSED) {
          eventSourceRef.current = null;
          if (buildIdRef.current === buildId) buildIdRef.current = null;
          setBuilding(false);
          setBuildEndedAt(Date.now());
          setBuildStatus((previous) => (previous === "running" ? "failed" : previous));
          setFeed((previous) => [...previous, { seq: Date.now(), at: Date.now(), kind: "log", level: "error", title: "", text: "Lost the connection to the build event stream. Check that the Anvil backend is still running.", durationMs: 0 }]);
        }
      };
    } catch (error) {
      buildIdRef.current = null;
      setBuilding(false);
      setBuildStatus("failed");
      setBuildEndedAt(Date.now());
      const message = error instanceof Error ? error.message : "The build could not start.";
      setBuildError(message);
      setFeed((previous) => [...previous, { seq: Date.now(), at: Date.now(), kind: "log", level: "error", title: "", text: message, durationMs: 0 }]);
    }
  }, [brief, building, securityReview, refreshServers, loadServer]);

  // Stop is the only action that cancels a running build or its waiting model call.
  const stopBuild = useCallback(async (): Promise<void> => {
    const id = buildIdRef.current;
    if (!id) return;
    try {
      await post<{ ok: boolean }>(`/api/builds/${id}/stop`, {});
    } catch (error) {
      const message = error instanceof Error ? error.message : "The build could not be stopped.";
      setFeed((previous) => [...previous, { seq: Date.now(), at: Date.now(), kind: "log", level: "error", title: "", text: message, durationMs: 0 }]);
    }
  }, []);

  const runTests = useCallback(async (): Promise<void> => {
    const slug = activeSlugRef.current;
    if (!slug || testsRunning) return;
    setTestsRunning(true);
    setTestError(null);
    try {
      const result = await post<{ tests: { passed: number; failed: number; total: number; ok: boolean }; meta: ServerMeta }>(`/api/servers/${slug}/tests`, {});
      if (activeSlugRef.current === slug) {
        setMeta(result.meta);
        setServers((previous) => previous.map((server) => (server.slug === slug ? result.meta : server)));
      }
    } catch (error) {
      setTestError(error instanceof Error ? error.message : "The test run failed.");
    } finally {
      setTestsRunning(false);
    }
  }, [testsRunning]);

  const openServer = useCallback(
    (slug: string) => {
      void loadServer(slug);
      go("tools");
    },
    [loadServer, go],
  );

  const removeServer = useCallback(async (slug: string): Promise<void> => {
    await del<{ ok: boolean; slug: string }>(`/api/servers/${slug}`);
    setServers((previous) => previous.filter((server) => server.slug !== slug));
    if (buildSlugRef.current === slug) {
      buildSlugRef.current = null;
      setBuildSlug(null);
    }
    if (activeSlugRef.current === slug) {
      activeSlugRef.current = null;
      setActiveSlug(null);
      setMeta(null);
      setTools([]);
      setPkg(null);
      try {
        window.localStorage.removeItem("anvil.active");
      } catch {
        // Storage disabled: nothing to clear.
      }
    }
  }, []);

  useEffect(() => {
    if (!activeSlug) {
      activeSlugRef.current = null;
      setMeta(null);
      setTools([]);
      setPkg(null);
    }
  }, [activeSlug]);

  // Engine status shown at the right end of the toolbar: ready, starting, or an error.
  const engine = useMemo((): { dot: string; text: string; title: string } => {
    if (loadError) return { dot: "bad", text: "Backend offline", title: loadError };
    if (!config) return { dot: "warn", text: "Starting…", title: "Loading model settings" };
    if (!config.configured) return { dot: "bad", text: "No model", title: "Set up Model API" };
    const name = config.label ?? "Model";
    const model = config.model ? ` · ${config.model}` : "";
    if (config.lastTest?.ok) return { dot: "ok", text: `Ready · ${name}${model}`, title: "Model connected. Open Model API" };
    return { dot: "warn", text: `Not tested · ${name}${model}`, title: "Model not tested yet. Open Model API" };
  }, [config, loadError]);

  const buildFiles = buildSlug && meta?.slug === buildSlug ? meta.files : [];
  const navTools = tools.length || meta?.tools.length || 0;

  // Update bar under the toolbar: shown only when a newer release is found or installing.
  const uinfo = updater.info;
  const ustatus = updater.status;
  const updateAvailable = Boolean(uinfo?.ok && uinfo.available);
  const downloading = ustatus?.state === "downloading";
  const installing = ustatus?.state === "installing";
  const updateFailed = ustatus?.state === "error";
  const showUpdateBar = (updateAvailable && !installing) || installing;
  const updateBarText = installing
    ? `Installing Anvil ${ustatus?.version ?? uinfo?.latest ?? ""}… Anvil closes and reopens when it is done.`
    : downloading
      ? `Downloading Anvil ${uinfo?.latest ?? ""} · ${formatBytes(ustatus?.received ?? 0)} of ${formatBytes(ustatus?.total ?? uinfo?.size)}`
      : updateFailed
        ? (ustatus?.error ?? "The update could not be downloaded.")
        : `Anvil ${uinfo?.latest ?? ""} is ready${uinfo?.size ? ` · ${formatBytes(uinfo.size)}` : ""}`;
  const updateProgress = updatePercent(ustatus);

  return (
    <div className="win">
      <header className="toolbar">
        <nav className="nav-tabs" aria-label="Main navigation">
          {TABS.map((tab) => (
            <button
              key={tab.target}
              type="button"
              className={`nav-tab${screen === tab.target ? " on" : ""}`}
              aria-current={screen === tab.target ? "page" : undefined}
              onClick={() => go(tab.target)}
            >
              {tab.label}
              {tab.target === "servers" && servers.length > 0 ? <span className="nav-tab-count">{servers.length}</span> : null}
              {tab.target === "tools" && navTools > 0 ? <span className="nav-tab-count">{navTools}</span> : null}
            </button>
          ))}
        </nav>
        <button className="engine" id="engineStatus" type="button" title={engine.title} onClick={() => go("connect")}>
          <span className={`dot ${engine.dot}`} />
          <span className="engine-text">{engine.text}</span>
        </button>
      </header>

      {showUpdateBar ? (
        <div className={`update-bar${updateFailed ? " bad" : ""}`} id="updateBar" role="status" aria-live="polite">
          <span className="update-text">{updateBarText}</span>
          {downloading ? (
            <>
              <span className="update-track" aria-hidden="true">
                <span className="update-fill" style={{ width: `${updateProgress}%` }} />
              </span>
              <span className="update-pct">{updateProgress}%</span>
              <button className="btn sm" id="updateCancel" type="button" onClick={() => void updater.cancelUpdate()}>
                Cancel
              </button>
            </>
          ) : installing ? null : (
            <button className="btn pri sm" id="updateNow" type="button" onClick={() => void updater.startUpdate()}>
              {updateFailed ? "Try again" : "Update"}
            </button>
          )}
        </div>
      ) : null}

      <div className="app">
        <main className="main">
          <div className="content">
            {loadError ? (
              <div className="card" style={{ marginBottom: 14 }}>
                <div className="empty">
                  <b>The Anvil backend did not answer</b>
                  <span>{loadError}</span>
                </div>
              </div>
            ) : null}

            {screen === "build" ? (
              <BuildScreen
                config={config}
                brief={brief}
                setBrief={setBrief}
                securityReview={securityReview}
                setSecurityReview={setSecurityReview}
                steps={steps}
                feed={feed}
                metrics={metrics}
                status={buildStatus}
                building={building}
                startedAt={buildStartedAt}
                endedAt={buildEndedAt}
                now={now}
                files={buildFiles}
                rootName={buildSlug ?? meta?.slug ?? "server"}
                error={buildError}
                modelOptions={modelOptions}
                modelsLoading={modelsLoading}
                modelSaving={modelSaving}
                modelError={modelError}
                onPickModel={(name) => void pickModel(name)}
                onBuild={() => void startBuild()}
                onStop={() => void stopBuild()}
                onGo={go}
              />
            ) : null}

            {screen === "servers" ? (
              <ServersScreen
                servers={servers}
                serversDir={serversDir}
                onOpen={openServer}
                onDelete={removeServer}
                onNew={() => go("build")}
                onImported={async () => {
                  await refreshServers();
                }}
              />
            ) : null}

            {screen === "tools" ? <ToolsScreen meta={meta} tools={tools} loading={toolsLoading} error={toolsError} onGo={go} /> : null}

            {screen === "tests" ? (
              <TestsScreen
                meta={meta}
                tools={tools}
                toolsError={toolsError}
                testsRunning={testsRunning}
                testError={testError}
                onRunTests={() => void runTests()}
                onGo={go}
              />
            ) : null}

            {screen === "ship" ? (
              <ShipScreen meta={meta} pkg={pkg} loading={pkgLoading} onRefresh={() => refreshPackage(activeSlugRef.current ?? "")} onGo={go} />
            ) : null}

            {screen === "connect" && config ? <ConnectScreen config={config} onConfigChange={setConfig} updater={updater} /> : null}

            {screen === "connect" && !config && !loadError ? (
              <div className="card">
                <div className="empty">
                  <span>Loading model settings…</span>
                </div>
              </div>
            ) : null}

            {screen === "does" ? <DoesScreen /> : null}
          </div>
        </main>
      </div>
    </div>
  );
}
