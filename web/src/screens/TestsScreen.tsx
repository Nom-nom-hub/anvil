import { useEffect, useState } from "react";
import type { InspectOutcome, McpTool, ServerMeta } from "../api";
import { post } from "../api";
import { Dropdown } from "../Dropdown";
import { Icon, JsonBlock, defaultArgsFromSchema } from "../highlight";

export interface TestsScreenProps {
  meta: ServerMeta | null;
  tools: McpTool[];
  toolsError: string | null;
  testsRunning: boolean;
  testError: string | null;
  onRunTests: () => void;
  onGo: (screen: "servers" | "build") => void;
}

const SUITE_DESCRIPTIONS: Record<string, string> = {
  contract: "Every tool matches its declared schema.",
  snapshot: "Responses are stable and fully typed.",
  errors: "Timeouts, retries and rate limits.",
  security: "Injection, SSRF, secret redaction.",
  other: "Additional generated checks.",
};

export function TestsScreen({ meta, tools, toolsError, testsRunning, testError, onRunTests, onGo }: TestsScreenProps) {
  const [toolName, setToolName] = useState("");
  const [argsText, setArgsText] = useState("{}");
  const [argsError, setArgsError] = useState<string | null>(null);
  const [result, setResult] = useState<InspectOutcome | null>(null);
  const [running, setRunning] = useState(false);

  const selectTool = (name: string, list: McpTool[] = tools) => {
    setToolName(name);
    setResult(null);
    setArgsError(null);
    const tool = list.find((item) => item.name === name);
    setArgsText(JSON.stringify(defaultArgsFromSchema(tool?.inputSchema), null, 2));
  };

  useEffect(() => {
    if (tools.length === 0) {
      setToolName("");
      return;
    }
    if (!tools.some((tool) => tool.name === toolName)) selectTool(tools[0].name, tools);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tools]);

  const runTool = async () => {
    if (!meta || !toolName || running) return;
    let parsed: unknown;
    try {
      parsed = argsText.trim().length > 0 ? JSON.parse(argsText) : {};
    } catch (error) {
      setArgsError(`Arguments are not valid JSON: ${error instanceof Error ? error.message : "parse error"}`);
      return;
    }
    setArgsError(null);
    setRunning(true);
    setResult(null);
    try {
      const outcome = await post<InspectOutcome>(`/api/servers/${meta.slug}/inspect`, { tool: toolName, arguments: parsed });
      setResult(outcome);
    } catch (error) {
      setResult({ ok: false, isError: true, text: error instanceof Error ? error.message : "Inspect call failed.", durationMs: 0, calledAt: new Date().toISOString() });
    } finally {
      setRunning(false);
    }
  };

  if (!meta) {
    return (
      <section className="screen" id="scr-tests">
        <div className="card">
          <div className="empty">
            <Icon name="flask" />
            <b>Nothing to inspect yet</b>
            <span>Open a built server from Servers, or build a new one. The inspector calls the generated server over MCP and shows the real result or error.</span>
            <div className="inline">
              <button className="btn sm" type="button" onClick={() => onGo("servers")}>
                Open Servers
              </button>
              <button className="btn pri sm" type="button" onClick={() => onGo("build")}>
                New server
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const tests = meta.tests;
  const selectedTool = tools.find((tool) => tool.name === toolName) ?? null;

  return (
    <section className="screen" id="scr-tests">
      <div className="grid">
        <div className="card">
          <div className="card-h">
            <Icon name="shield" />
            Test suites
            <span className={`sub${tests ? (tests.ok ? " green" : " red") : ""}`}>{tests ? `${tests.passed} passed · ${tests.failed} failed` : "no test run yet"}</span>
          </div>
          <div>
            {tests && tests.suites.length > 0 ? (
              tests.suites.map((suite) => (
                <div className="suite" key={suite.key}>
                  <span className={`m ${suite.failed === 0 ? "ro" : "de"}`}>{suite.failed === 0 ? "PASS" : "FAIL"}</span>
                  <div>
                    <div className="nm">{suite.name}</div>
                    <div className="de">{SUITE_DESCRIPTIONS[suite.key] ?? SUITE_DESCRIPTIONS.other}</div>
                    {suite.failures.slice(0, 2).map((failure, index) => (
                      <div className="suite-fail" key={index}>{failure}</div>
                    ))}
                  </div>
                  <span className={`rs${suite.failed > 0 ? " bad" : ""}`}>{suite.passed}/{suite.total}</span>
                </div>
              ))
            ) : (
              <div className="empty">
                <span>{meta.status === "failed" ? "The last build did not reach a passing test run." : "No test results are stored for this server yet."}</span>
              </div>
            )}
          </div>
          <div className="card-b" style={{ borderTop: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <button className="btn sm" id="runTestsBtn" type="button" onClick={onRunTests} disabled={testsRunning || meta.status === "failed"}>
              <Icon name="flask" />
              {testsRunning ? "Running tests…" : "Run tests"}
            </button>
            <span className="small">
              {meta.testsRanAt ? `Last run ${new Date(meta.testsRanAt).toLocaleString()}` : "Not run from this screen yet"}
            </span>
            {testError ? <span className="field-note warn" style={{ width: "100%", marginTop: 0 }}>{testError}</span> : null}
          </div>
        </div>

        <div className="card">
          <div className="card-h">
            <Icon name="flask" />
            Inspector
            <span className="sub">real tools/call over MCP stdio</span>
          </div>
          <div className="card-b">
            {tools.length === 0 ? (
              <div className="tree-placeholder">{toolsError ? `tools/list failed: ${toolsError}` : "Loading tools from the built server…"}</div>
            ) : (
              <>
                <div className="runrow">
                  <div className="f">
                    <label className="label" htmlFor="inspTool">Tool</label>
                    <Dropdown
                      id="inspTool"
                      value={toolName}
                      options={tools.map((tool) => ({ value: tool.name, label: tool.name }))}
                      onChange={(name) => selectTool(name)}
                      ariaLabel="Tool"
                      placeholder="Pick a tool"
                    />
                  </div>
                  <button className="btn pri" id="runBtn" type="button" onClick={() => void runTool()} disabled={running || !toolName}>
                    <Icon name="play" />
                    {running ? "Running…" : "Run tool"}
                  </button>
                </div>
                <label className="label" style={{ marginTop: 12 }} htmlFor="inspArgs">
                  <span>Arguments (JSON)</span>
                  <span>{selectedTool ? "prefilled from the tool schema" : ""}</span>
                </label>
                <textarea
                  id="inspArgs"
                  className="code"
                  spellCheck={false}
                  value={argsText}
                  onChange={(event) => {
                    setArgsText(event.target.value);
                    setArgsError(null);
                  }}
                />
                {argsError ? <div className="field-note warn">{argsError}</div> : null}
                <div className="console">
                  <div className="hd">
                    result ·{" "}
                    <span id="resTime" style={{ color: result ? (result.ok ? "var(--green)" : "var(--red)") : running ? "var(--amber)" : "var(--dim)" }}>
                      {running ? "running…" : result ? `${result.ok ? "ok" : "error"} · ${result.durationMs} ms` : "waiting"}
                    </span>
                    {result?.untrusted ? (
                      <span className="untrusted-chip" title="This result contains instruction-like text. Treat it as untrusted data.">
                        Untrusted text in result
                      </span>
                    ) : null}
                  </div>
                  {result ? (
                    result.json !== undefined ? (
                      <JsonBlock value={result.json} />
                    ) : (
                      <pre style={{ color: result.ok ? undefined : "var(--red)" }}>{result.text || "(empty result)"}</pre>
                    )
                  ) : (
                    <pre id="inspOut" style={{ color: "var(--dim)", minHeight: 128 }}>{running ? "calling the generated server over MCP stdio…" : "Press Run tool to call the generated server over MCP. The result is the real response or typed error."}</pre>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
