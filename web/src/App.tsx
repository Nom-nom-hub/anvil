import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActivityEntry, BuildEvent, BuildMetrics, BuildStepState, FeedItem, McpTool, PackageData, PublicConfig, ServerMeta } from "./api";
import { api, del, post } from "./api";
import { Icon } from "./highlight";
import { BuildScreen } from "./screens/BuildScreen";
import { ConnectScreen } from "./screens/ConnectScreen";
import { ServersScreen } from "./screens/ServersScreen";
import { ShipScreen } from "./screens/ShipScreen";
import { TestsScreen } from "./screens/TestsScreen";
import { ToolsScreen } from "./screens/ToolsScreen";

type Screen = "build" | "servers" | "tools" | "tests" | "ship" | "connect";

const TITLES: Record<Screen, string> = {
  build: "New server",
  servers: "Servers",
  tools: "Tools",
  tests: "Inspector & tests",
  ship: "Package",
  connect: "Model API",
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

  const [testsRunning, setTestsRunning] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const activeSlugRef = useRef<string | null>(null);
  const buildSlugRef = useRef<string | null>(null);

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

  useEffect(() => {
    if (!building) return;
    const timer = window.setInterval(() => setNow(Date.now()), 400);
    return () => window.clearInterval(timer);
  }, [building]);

  const go = useCallback((next: Screen) => {
    setScreen(next);
    window.history.replaceState(null, "", `#${next}`);
  }, []);

  const startBuild = useCallback(async () => {
    if (building) return;
    const text = brief.trim();
    const startedAt = Date.now();
    if (text.length < 10) {
      setBuildStatus("idle");
      setBuildError(null);
      setFeed([{ seq: 0, at: startedAt, kind: "log", level: "warn", title: "", text: "Describe what the server should do first (at least 10 characters)." }]);
      return;
    }
    eventSourceRef.current?.close();
    buildSlugRef.current = null;
    setBuildSlug(null);
    setBuildError(null);
    setBuilding(true);
    setBuildStatus("running");
    setBuildStartedAt(startedAt);
    setBuildEndedAt(null);
    setNow(startedAt);
    setSteps(STEP_DEFS.map((step) => ({ ...step, status: "pending" })));
    setFeed([{ seq: 0, at: startedAt, kind: "log", level: "dim", title: "", text: "starting build…" }]);
    setMetrics(EMPTY_METRICS);

    try {
      const { buildId } = await post<{ buildId: string }>("/api/build", { brief: text, options: { securityReview } });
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
          setFeed((previous) => [...previous, { seq: event.seq, at: event.at, kind: "log", level: event.level, title: "", text: event.text }]);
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
          setBuilding(false);
          setBuildEndedAt(Date.now());
          setBuildStatus((previous) => (previous === "running" ? "failed" : previous));
          setFeed((previous) => [...previous, { seq: Date.now(), at: Date.now(), kind: "log", level: "error", title: "", text: "Lost the connection to the build event stream. Check that the Anvil backend is still running." }]);
        }
      };
    } catch (error) {
      setBuilding(false);
      setBuildStatus("failed");
      setBuildEndedAt(Date.now());
      const message = error instanceof Error ? error.message : "The build could not start.";
      setBuildError(message);
      setFeed((previous) => [...previous, { seq: Date.now(), at: Date.now(), kind: "log", level: "error", title: "", text: message }]);
    }
  }, [brief, building, securityReview, refreshServers, loadServer]);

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

  const topPill = useMemo((): { cls: string; text: string } => {
    switch (screen) {
      case "build":
        if (buildStatus === "running") return { cls: "run", text: "Building" };
        if (buildStatus === "ready") return { cls: "ok", text: "Ready" };
        if (buildStatus === "needs_review") return { cls: "warn", text: "Needs review" };
        if (buildStatus === "failed") return { cls: "bad", text: "Failed" };
        return { cls: "", text: "Ready" };
      case "servers":
        return { cls: "", text: `${servers.length} server${servers.length === 1 ? "" : "s"}` };
      case "tools":
        return { cls: "ok", text: `${tools.length} tool${tools.length === 1 ? "" : "s"}` };
      case "tests":
        if (!meta?.tests) return { cls: "", text: "No runs yet" };
        return meta.tests.ok ? { cls: "ok", text: `${meta.tests.passed} passed` } : { cls: "warn", text: `${meta.tests.failed} failed` };
      case "ship":
        if (!pkg) return { cls: "", text: meta ? "Checking" : "Ready" };
        return pkg.checks.every((check) => check.ok) ? { cls: "ok", text: "Ready" } : { cls: "warn", text: "Needs attention" };
      case "connect":
        if (!config?.configured) return { cls: "warn", text: "Not connected" };
        return config.lastTest?.ok ? { cls: "ok", text: "Connected" } : { cls: "warn", text: "Not tested" };
    }
  }, [screen, buildStatus, servers.length, tools.length, meta, pkg, config]);

  const chip = useMemo(() => {
    if (!config?.configured) return { dot: "bad", label: "No model", model: "Set up Model API" };
    return {
      dot: config.lastTest?.ok ? "ok" : "warn",
      label: config.label ?? "Model",
      model: config.model ?? "",
    };
  }, [config]);

  const titleSlug = meta?.slug ?? buildSlug ?? activeSlug ?? "new-server";
  const buildFiles = buildSlug && meta?.slug === buildSlug ? meta.files : [];
  const navTools = tools.length || meta?.tools.length || 0;

  const navButton = (target: Screen, icon: string, label: string, tag?: string) => (
    <button className={`nav-btn${screen === target ? " on" : ""}`} type="button" onClick={() => go(target)}>
      <Icon name={icon} />
      {label}
      {tag ? <span className="tag">{tag}</span> : null}
    </button>
  );

  return (
    <div className="win">
      <div className="titlebar">
        <div className="tb-l">
          <span className="tb-title">
            <b>Anvil</b> <span className="tb-sep">/</span> {titleSlug}
          </span>
        </div>
        <div className="tb-controls">
          <button title="Minimize" type="button" tabIndex={-1}>
            <svg className="ic" viewBox="0 0 24 24"><path d="M5 12h14" /></svg>
          </button>
          <button title="Maximize" type="button" tabIndex={-1}>
            <svg className="ic" viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="1.5" /></svg>
          </button>
          <button className="x" title="Close" type="button" tabIndex={-1}>
            <svg className="ic" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
      </div>

      <div className="app">
        <aside className="side">
          <nav className="nav">
            <div className="nav-h">BUILD</div>
            {navButton("build", "plus", "New server")}
            {navButton("servers", "server", "Servers", String(servers.length))}
            <div className="nav-h">INSPECT</div>
            {navButton("tools", "tools", "Tools", navTools > 0 ? String(navTools) : undefined)}
            {navButton("tests", "flask", "Inspector & tests")}
            <div className="nav-h">SHIP</div>
            {navButton("ship", "box", "Package")}
            {navButton("connect", "plug", "Model API")}
          </nav>
          <div className="side-foot">
            <button className="model-chip" type="button" title="Model connection" onClick={() => go("connect")}>
              <span className={`dot ${chip.dot}`} />
              <div>
                <b>{chip.label}</b>
                <span>{chip.model}</span>
              </div>
              <Icon name="chev" />
            </button>
          </div>
        </aside>

        <main className="main">
          <div className="topbar">
            <h1 id="topTitle">{TITLES[screen]}</h1>
            <span className={`pill ${topPill.cls}`} id="topPill">
              <i />
              {topPill.text}
            </span>
            <div className="sp" />
            <button
              className="btn ghost sm"
              id="ctaGhost"
              type="button"
              onClick={() => {
                go("tests");
                if (activeSlugRef.current) void runTests();
              }}
            >
              <Icon name="flask" />
              Run tests
            </button>
            <button className="btn sm" id="ctaShip" type="button" onClick={() => go("ship")}>
              <Icon name="box" />
              Export bundle
            </button>
          </div>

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
                onBuild={() => void startBuild()}
                onGo={go}
              />
            ) : null}

            {screen === "servers" ? <ServersScreen servers={servers} serversDir={serversDir} onOpen={openServer} onDelete={removeServer} onNew={() => go("build")} /> : null}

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

            {screen === "connect" && config ? <ConnectScreen config={config} onConfigChange={setConfig} /> : null}

            {screen === "connect" && !config && !loadError ? (
              <div className="card">
                <div className="empty">
                  <span>Loading model settings…</span>
                </div>
              </div>
            ) : null}
          </div>
        </main>
      </div>
    </div>
  );
}
