import { useEffect, useRef } from "react";
import type { BuildMetrics, BuildStepState, LogEntry, PublicConfig } from "../api";
import { formatDuration } from "../api";
import { Icon } from "../highlight";
import { FileTree } from "../tree";

const EXAMPLES: Array<{ label: string; brief: string }> = [
  {
    label: "GitHub issues triage",
    brief:
      "Connect to the GitHub REST API so an assistant can list open issues in a repository, read one issue with its comments, add labels to an issue and post a triage comment. Read-only except labels and comments. Use a fine-grained token and keep it in the OS keychain.",
  },
  {
    label: "Stripe payments ops",
    brief:
      "Connect to the Stripe API so an assistant can list customers, read invoices and create payment links. Read-only except payment links. Use our sandbox key and keep it in the OS keychain.",
  },
  {
    label: "Notion docs search",
    brief:
      "Connect to the Notion API so an assistant can search pages by title, read a page's properties and append a short note block to a page. Read-only except appending notes. Use an internal integration token and keep it in the OS keychain.",
  },
  {
    label: "Linear project ops",
    brief:
      "Connect to the Linear API so an assistant can list teams, list recent issues for a team, read one issue and create a new issue with a title and description. Read-only except creating issues. Use a personal API key and keep it in the OS keychain.",
  },
];

const LOG_CLASS: Record<LogEntry["level"], string> = { info: "", accent: "a", ok: "g", warn: "y", error: "r", dim: "d" };

const PRODUCTION_CHECKS = [
  "Strict JSON schemas on every input and output.",
  "Tool annotations: read-only, destructive and idempotent hints.",
  "Typed errors and retries with backoff, plus rate-limit handling.",
  "Secrets in the OS keychain, never in prompts or logs.",
  "Injection and SSRF tests, secret redaction in every result.",
  "Official MCP SDK with stdio and streamable HTTP transports.",
];

export interface BuildScreenProps {
  config: PublicConfig | null;
  brief: string;
  setBrief: (value: string) => void;
  securityReview: boolean;
  setSecurityReview: (value: boolean) => void;
  steps: BuildStepState[];
  logs: LogEntry[];
  metrics: BuildMetrics;
  status: "idle" | "running" | "ready" | "needs_review" | "failed";
  building: boolean;
  startedAt: number | null;
  endedAt: number | null;
  now: number;
  files: string[];
  rootName: string;
  error: string | null;
  onBuild: () => void;
  onGo: (screen: "connect" | "tools" | "ship") => void;
}

export function BuildScreen(props: BuildScreenProps) {
  const { config, brief, setBrief, securityReview, setSecurityReview, steps, logs, metrics, status, building, startedAt, endedAt, now, files, rootName, error, onBuild, onGo } = props;
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  const connected = Boolean(config?.configured);
  const pipeSub = status === "idle" ? "idle" : status === "running" ? "running" : `${status === "failed" ? "failed" : "finished"}${startedAt ? ` · ${formatDuration((endedAt ?? now) - startedAt)}` : ""}`;
  const testPill = metrics.testsTotal > 0 ? `${metrics.testsPassed} / ${metrics.testsTotal}` : "–";

  return (
    <section className="screen" id="scr-build">
      <div className="grid">
        <div className="card">
          <div className="card-b">
            <label className="label" htmlFor="brief">
              <span>What should this server do?</span>
              <kbd>Ctrl ↵</kbd>
            </label>
            <textarea
              id="brief"
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                  event.preventDefault();
                  onBuild();
                }
              }}
              placeholder={'Connect to the Stripe API so an assistant can list customers, read invoices and create payment links. Read-only except payment links. Use our sandbox key and keep it in the OS keychain.'}
            />
            <div className="chips-label">Examples</div>
            <div className="chips">
              {EXAMPLES.map((example) => (
                <button key={example.label} className="chip" type="button" onClick={() => setBrief(example.brief)}>
                  {example.label}
                </button>
              ))}
            </div>
            <div className="sep" />
            <div className="model-row">
              <div className={`logo${connected && config?.lastTest?.ok ? " ok" : ""}`}>{connected ? (config?.label ?? "M").slice(0, 1) : "?"}</div>
              {connected ? (
                <div>
                  <b>{config?.model}</b>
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
            <button className="btn pri" id="buildBtn" type="button" onClick={onBuild} disabled={building} style={{ width: "100%", justifyContent: "center", padding: 9, marginTop: 14, fontSize: 13 }}>
              <Icon name="play" />
              {building ? "Building…" : status === "idle" ? "Build production server" : "Rebuild server"}
            </button>
          </div>
        </div>

        <div>
          <div className="card">
            <div className="card-h">
              <Icon name="shield" />
              Build pipeline
              <span className="sub">{pipeSub}</span>
            </div>
            <div className="card-b" style={{ padding: "8px 15px" }}>
              <div className="steps" id="steps">
                {steps.map((step, index) => {
                  const cls = step.status === "running" ? "run" : step.status === "pending" ? "" : step.status;
                  const time = step.status === "pending" ? "–" : step.status === "skipped" ? "skipped" : step.startedAt ? formatDuration((step.endedAt ?? now) - step.startedAt) : "–";
                  return (
                    <div key={step.key} className={`step ${cls}`} data-s>
                      <span className="mark">{step.status === "done" ? "✓" : step.status === "failed" ? "!" : index + 1}</span>
                      {step.label}
                      <span className="t">{time}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="term">
            <div className="term-h">
              <i />
              <i />
              <i />
              <span style={{ marginLeft: 6 }}>anvil · build log</span>
            </div>
            <div className="term-b" id="log" ref={logRef}>
              {logs.length === 0 ? (
                <span className="d">ready. describe your server and press Build.</span>
              ) : (
                logs.map((entry, index) => (
                  <span key={index} className={LOG_CLASS[entry.level]}>
                    {entry.text}
                    {"\n"}
                  </span>
                ))
              )}
              {error && logs.length > 0 ? <span className="r">{"\n"}{error}{"\n"}</span> : null}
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
      </div>

      <div className="twocol">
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
        <div className="card">
          <div className="card-h">
            <Icon name="check" />
            What "production" adds
          </div>
          <div className="card-b checks">
            {PRODUCTION_CHECKS.map((line) => (
              <div key={line}>
                <Icon name="check" />
                {line}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
