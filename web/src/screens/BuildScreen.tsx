import { useEffect, useMemo, useRef, useState } from "react";
import type { BuildMetrics, BuildStepState, FeedItem, PublicConfig } from "../api";
import { formatDuration } from "../api";
import { BRIEF_LIMIT_BYTES, briefBytes, briefSizeNote } from "../brief";
import { buildStatusLine } from "../build-status";
import { Dropdown } from "../Dropdown";
import { formatWorkingTime, isAtFeedBottom } from "../feed-follow";
import { Icon } from "../highlight";
import { STARTER_RECIPES } from "../recipes";
import { FileTree } from "../tree";

const LOG_CLASS: Record<NonNullable<FeedItem["level"]>, string> = { info: "", accent: "a", ok: "g", warn: "y", error: "r", dim: "d" };

const KIND_TAG: Record<Exclude<FeedItem["kind"], "log">, string> = {
  phase: "STEP",
  model: "MODEL",
  write: "WRITE",
  tool: "TOOL",
  command: "CMD",
  attempt: "TRY",
  result: "OUT",
  info: "DONE",
  error: "FAIL",
};

export interface BuildScreenProps {
  config: PublicConfig | null;
  brief: string;
  setBrief: (value: string) => void;
  securityReview: boolean;
  setSecurityReview: (value: boolean) => void;
  steps: BuildStepState[];
  feed: FeedItem[];
  metrics: BuildMetrics;
  status: "idle" | "running" | "ready" | "needs_review" | "failed";
  building: boolean;
  startedAt: number | null;
  endedAt: number | null;
  now: number;
  files: string[];
  rootName: string;
  error: string | null;
  modelOptions: string[];
  modelsLoading: boolean;
  modelSaving: boolean;
  modelError: string | null;
  onPickModel: (model: string) => void;
  onBuild: () => void;
  onStop: () => void;
  onGo: (screen: "connect" | "tools" | "ship") => void;
}

export function BuildScreen(props: BuildScreenProps) {
  const {
    config,
    brief,
    setBrief,
    securityReview,
    setSecurityReview,
    steps,
    feed,
    metrics,
    status,
    building,
    startedAt,
    endedAt,
    now,
    files,
    rootName,
    error,
    modelOptions,
    modelsLoading,
    modelSaving,
    modelError,
    onPickModel,
    onBuild,
    onStop,
    onGo,
  } = props;
  const logRef = useRef<HTMLDivElement>(null);
  const briefRef = useRef<HTMLTextAreaElement>(null);
  const followingRef = useRef(true);
  const lastStartedRef = useRef<number | null>(startedAt);
  const [following, setFollowing] = useState(true);
  const bytes = useMemo(() => briefBytes(brief), [brief]);
  const briefOverLimit = bytes > BRIEF_LIMIT_BYTES;

  const scrollToLatest = (): void => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  };

  // Follow new lines only while follow mode is on. A finished or failed build does not move the feed.
  useEffect(() => {
    if (followingRef.current) scrollToLatest();
  }, [feed]);

  // A new build starts following again, even if the previous feed was left scrolled up.
  useEffect(() => {
    if (startedAt !== lastStartedRef.current) {
      lastStartedRef.current = startedAt;
      if (building) {
        followingRef.current = true;
        setFollowing(true);
        scrollToLatest();
      }
    }
  }, [startedAt, building]);

  const handleFeedScroll = (): void => {
    const element = logRef.current;
    if (!element) return;
    const atBottom = isAtFeedBottom(element.scrollHeight, element.scrollTop, element.clientHeight);
    if (atBottom) {
      if (!followingRef.current) {
        followingRef.current = true;
        setFollowing(true);
      }
    } else if (followingRef.current) {
      followingRef.current = false;
      setFollowing(false);
    }
  };

  const jumpToLatest = (): void => {
    followingRef.current = true;
    setFollowing(true);
    scrollToLatest();
  };

  // The brief box is uncontrolled so a large paste does not rewrite the DOM on every render.
  // Recipe buttons and resets still update the text through this sync.
  useEffect(() => {
    if (briefRef.current && briefRef.current.value !== brief) briefRef.current.value = brief;
  }, [brief]);

  // The last model entry says plainly whether the model is working and what it is doing.
  let modelState: { title: string; mode: "waiting" | "thinking" | "writing" } | null = null;
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const item = feed[index];
    if (item && item.kind === "model") {
      if (item.status === "run") {
        const body = item.text ?? "";
        const mode = body.includes("Model text:") ? "writing" : body.includes("Thinking:") ? "thinking" : "waiting";
        modelState = { title: item.title, mode };
      }
      break;
    }
  }
  const offset = (at: number): string => (startedAt ? `+${formatDuration(Math.max(0, at - startedAt))}` : "");

  const connected = Boolean(config?.configured);
  const pipeSub = status === "idle" ? "idle" : status === "running" ? "running" : `${status === "failed" ? "failed" : "finished"}${startedAt ? ` · ${formatDuration((endedAt ?? now) - startedAt)}` : ""}`;
  const testPill = metrics.testsTotal > 0 ? `${metrics.testsPassed} / ${metrics.testsTotal}` : "–";
  // One line above the log: what is happening right now.
  const statusLine = buildStatusLine({ status, building, steps, feed });
  const workingFor = startedAt !== null ? Math.max(0, now - startedAt) : 0;
  const errorAlreadyInFeed = Boolean(
    error &&
      feed.some(
        (item) =>
          item.kind === "error" ||
          (item.status === "fail" && (item.kind === "model" || item.kind === "command") && item.text.includes(error)) ||
          (item.kind === "log" && item.text === error),
      ),
  );

  return (
    <section className="screen build-screen" id="scr-build">
      <div className="build-top">
        <div className="card">
          <div className="card-b">
            <label className="label" htmlFor="brief">
              <span>What should this server do?</span>
              <kbd>Ctrl ↵</kbd>
            </label>
            <textarea
              id="brief"
              ref={briefRef}
              defaultValue={brief}
              onChange={(event) => setBrief(event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                  event.preventDefault();
                  onBuild();
                }
              }}
              placeholder={'Connect to the Stripe API so an assistant can list customers, read invoices and create payment links. Read-only except payment links. Use your sandbox key and keep it in the OS keychain.'}
            />
            <div className={`field-note${briefOverLimit ? " warn" : ""}`} id="briefSize" style={{ marginTop: 6 }}>
              {briefSizeNote(bytes)}
            </div>
            <div className="chips-label">Recipes</div>
            <div className="chips recipes" id="recipeRow" role="group" aria-label="Starter recipes">
              {STARTER_RECIPES.map((recipe) => (
                <button
                  key={recipe.id}
                  id={`recipe-${recipe.id}`}
                  className={`chip${brief === recipe.brief ? " on" : ""}`}
                  type="button"
                  aria-pressed={brief === recipe.brief}
                  onClick={() => setBrief(recipe.brief)}
                >
                  {recipe.label}
                </button>
              ))}
            </div>
            <div className="sep" />
            <div className="model-row">
              <div className={`logo${connected && config?.lastTest?.ok ? " ok" : ""}`}>{connected ? (config?.label ?? "M").slice(0, 1) : "?"}</div>
              {connected ? (
                <div className="model-pick">
                  <Dropdown
                    id="buildModel"
                    value={config?.model ?? ""}
                    options={modelOptions.map((name) => ({ value: name, label: name }))}
                    onChange={onPickModel}
                    disabled={modelSaving}
                    ariaLabel="Builder model"
                    emptyText={modelsLoading ? "Looking for models…" : "No models found — open Model API"}
                  />
                  <span>
                    {config?.label} · {config?.lastTest?.ok ? "connected" : "not tested yet"} · tool use on
                  </span>
                </div>
              ) : (
                <div>
                  <b>No model connected</b>
                  <span>Connect Ollama local, Ollama Cloud or another provider</span>
                </div>
              )}
              <button className="link" type="button" onClick={() => onGo("connect")}>
                {connected ? "Change" : "Set up"}
              </button>
            </div>
            {modelError ? (
              <div className="field-note warn" style={{ marginTop: 6 }}>
                {modelError}
              </div>
            ) : null}
            <div className="opts">
              <div className="opt fixed" title="Always included">
                <b>TypeScript</b>
                <span className="sw on locked" aria-hidden="true" />
              </div>
              <div className="opt fixed" title="Always included">
                <b>Streamable HTTP + stdio</b>
                <span className="sw on locked" aria-hidden="true" />
              </div>
              <div className="opt fixed" title="Always included">
                <b>Keychain-backed secrets</b>
                <span className="sw on locked" aria-hidden="true" />
              </div>
              <button className="opt" type="button" onClick={() => setSecurityReview(!securityReview)} aria-pressed={securityReview}>
                <b>Security review pass</b>
                <span className={`sw${securityReview ? " on" : ""}`} aria-hidden="true" />
              </button>
            </div>
            <button className="btn pri" id="buildBtn" type="button" onClick={onBuild} disabled={building || briefOverLimit} title={briefOverLimit ? "The limit is 32 MB." : undefined} style={{ width: "100%", justifyContent: "center", padding: 9, marginTop: 14, fontSize: 13 }}>
              <Icon name="play" />
              {building ? "Building…" : status === "idle" ? "Build production server" : "Rebuild server"}
            </button>
          </div>
        </div>

        <div className="build-side">
          <div className="build-status" id="buildStatus" role="status" aria-live="polite">
            <span className={`build-dot ${status === "running" ? "run" : status}`} aria-hidden="true" />
            <span className="build-status-text">{statusLine}</span>
            <span className="build-status-sub">{pipeSub}</span>
          </div>
          <div className="twocol one">
            <div className="card">
              <div className="card-h">
                <Icon name="server" />
                Generated project
                {files.length > 0 ? <span className="sub">{files.length} files</span> : null}
              </div>
              <div className="card-b">
                {files.length > 0 ? (
                  <FileTree rootName={rootName} files={files} />
                ) : (
                  <div className="tree-placeholder">
                    {status === "running"
                      ? "The model is writing files now. The real project tree appears here when the build finishes."
                      : "No project yet. Describe your server and press Build. Files are written to your Anvil folder and shown here as soon as the build finishes."}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="build-feed-panel">
        <div className="term build-term">
          <div className="term-h">
            <i />
            <i />
            <i />
            <span style={{ marginLeft: 6 }}>anvil · live feed</span>
            {building ? (
              <span className={`feed-state${modelState ? " on" : ""}`} id="feedState">
                <span className="feed-dot" />
                {modelState
                  ? modelState.mode === "waiting"
                    ? `thinking · waiting on the model · ${modelState.title}`
                    : modelState.mode === "thinking"
                      ? "model is thinking…"
                      : "model is writing the reply…"
                  : "working…"}
              </span>
            ) : null}
            {building ? (
              <>
                <span className="build-timer" id="buildTimer">
                  Working, {formatWorkingTime(workingFor)}
                </span>
                <button className="btn sm build-stop" id="buildStopBtn" type="button" onClick={onStop}>
                  Stop
                </button>
              </>
            ) : null}
            {feed.length > 0 ? <span className="feed-count">{feed.length}</span> : null}
          </div>
          <div className="feed-wrap">
            <div className="term-b feed" id="log" ref={logRef} onScroll={handleFeedScroll}>
              {feed.length === 0 ? (
                <span className="d">ready. describe your server and press Build.</span>
              ) : (
                feed.map((item) => {
                  if (item.kind === "log") {
                    return (
                      <div key={item.seq} className={`fl ${LOG_CLASS[item.level ?? "info"]}`}>
                        <span className="fl-t">{offset(item.at)}</span>
                        <span className="fl-x">{item.text}</span>
                        <span className="fa-dur">{formatDuration(item.durationMs ?? 0)}</span>
                      </div>
                    );
                  }
                  const itemStatus = item.status ?? "ok";
                  return (
                    <div key={item.seq} className={`fa k-${item.kind} s-${itemStatus}`}>
                      <div className="fa-h">
                        <span className="fa-t">{offset(item.at)}</span>
                        <span className="fa-tag">{KIND_TAG[item.kind]}</span>
                        {item.kind === "write" ? (
                          <span className="fa-path" title={item.text}>{item.text}</span>
                        ) : (
                          <span className="fa-title">{item.title}</span>
                        )}
                        {item.untrusted ? (
                          <span className="untrusted-chip" title="This result contains text that looks like instructions. It was wrapped as untrusted data before the model saw it.">
                            Untrusted text in result
                          </span>
                        ) : null}
                        <span className="fa-dur">{formatDuration(item.durationMs ?? 0)}</span>
                      </div>
                      {item.kind !== "write" && item.kind === "result" ? <div className="fa-path">{item.text}</div> : null}
                      {item.kind !== "write" && item.kind !== "result" && item.text ? <div className="fa-body">{item.text}</div> : null}
                      {item.detail ? <pre className="fa-detail">{item.detail}</pre> : null}
                    </div>
                  );
                })
              )}
              {error && feed.length > 0 && !errorAlreadyInFeed ? (
                <div className="fl r">
                  <span className="fl-t">{startedAt ? offset(now) : ""}</span>
                  <span className="fl-x">{error}</span>
                  <span className="fa-dur">{formatDuration(0)}</span>
                </div>
              ) : null}
            </div>
            {!following && feed.length > 0 ? (
              <button className="jump-latest" id="jumpLatest" type="button" onClick={jumpToLatest}>
                Jump to latest
              </button>
            ) : null}
          </div>
        </div>
        <div className="metrics">
          <span>
            <b>{metrics.tools}</b> tools
          </span>
          <span>
            <b>{testPill}</b> tests passing
          </span>
          <span>
            <b>{metrics.securityFindings}</b> security findings
          </span>
          <span>
            <b>{metrics.attempts}</b> / 3 build attempts
          </span>
        </div>
      </div>
    </section>
  );
}
