import { useEffect, useMemo, useState } from "react";
import type { InspectOutcome, McpTool, ServerExportResult, ServerMeta, ServerTestResult, UseResult, UseTarget } from "../api";
import { formatDuration, post } from "../api";
import { CopyButton, Icon, JsonBlock, toolBadge } from "../highlight";
import { AddToolControls } from "../AddToolControls";
import { buildTryArguments, tryFieldsFromSchema, type TryField } from "../try-tool";

export interface ToolsScreenProps {
  meta: ServerMeta | null;
  tools: McpTool[];
  loading: boolean;
  error: string | null;
  onGo: (screen: "servers" | "build") => void;
}

const ANNOTATION_PILLS: Array<[string, string]> = [
  ["readOnlyHint", "read-only"],
  ["destructiveHint", "destructive"],
  ["idempotentHint", "idempotent"],
  ["openWorldHint", "open world"],
];

export const USE_TARGETS: Array<{ id: UseTarget; label: string }> = [
  { id: "claude", label: "Claude Desktop" },
  { id: "cursor", label: "Cursor" },
  { id: "vscode", label: "VS Code" },
];

export interface UseServerPanelProps {
  slug: string;
  open?: boolean;
  target: UseTarget | null;
  result: UseResult | null;
  busy: UseTarget | null;
  error: string | null;
  onPick: (target: UseTarget) => void;
}

export function UseServerPanel({ slug, open = true, target, result, busy, error, onPick }: UseServerPanelProps) {
  const busyLabel = USE_TARGETS.find((item) => item.id === busy)?.label;
  return (
    <div className={`use-panel${open ? " open" : ""}`} id="usePanel" hidden={!open}>
      <div className="card">
        <div className="card-h">
          <Icon name="plug" />
          Use this server
          <span className="sub">{slug}</span>
        </div>
        <div className="card-b">
          <p className="use-lead">Pick the app that should run this server. Anvil writes the server entry into that app's config file and keeps a backup of the old file.</p>
          <div className="tabs use-targets" id="useTargets" role="group" aria-label="Target app">
            {USE_TARGETS.map((item) => (
              <button
                key={item.id}
                id={`use-${item.id}`}
                type="button"
                className={target === item.id ? "on" : ""}
                aria-pressed={target === item.id}
                disabled={busy !== null}
                onClick={() => onPick(item.id)}
              >
                {busy === item.id ? "Writing…" : item.label}
              </button>
            ))}
          </div>
          {error ? <div className="use-line bad" id="useError">{error}</div> : null}
          {result ? (
            <>
              <div className={`use-line ${result.status === "created" || result.status === "written" ? "ok" : "warn"}`} id="useStatus">
                {result.message}
              </div>
              {result.secretLine ? <div className="use-line ok" id="useSecretNote">{result.secretLine}</div> : null}
              {result.missingLine ? <div className="use-line warn" id="useMissingKey">{result.missingLine}</div> : null}
              {result.backupPath ? <div className="use-sub" id="useBackup">Backup: {result.backupPath}</div> : null}
              <div className="label use-entry-label">
                <span>Config entry for {result.label}</span>
                <span>JSON</span>
              </div>
              <div className="code-wrap use-entry">
                <JsonBlock value={result.snippet} />
                <CopyButton text={result.entryText} label="Copy config" />
              </div>
              <div className="use-restart" id="useRestart">{result.restartNote}</div>
            </>
          ) : (
            <div className="use-placeholder" id="usePlaceholder">
              {busy ? `Writing the entry for ${busyLabel ?? "the app"}…` : "Pick a target app to write the server entry."}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export interface TestServerResultViewProps {
  result: ServerTestResult;
  detailsOpen: boolean;
  onToggleDetails: () => void;
}

/** Renders one test run. Raw server output is rendered only when detailsOpen is true. */
export function TestServerResultView({ result, detailsOpen, onToggleDetails }: TestServerResultViewProps) {
  const summaryClass = result.status === "failed" ? "bad" : result.needsKey > 0 || result.needsInput > 0 ? "warn" : "ok";
  const envLine =
    result.envKeys.length > 0
      ? `Keys passed in the env block: ${result.envKeys.map((name) => `${name}=********`).join(", ")}.`
      : result.missingKeys.length > 0
        ? "No saved keys were passed in the env block."
        : null;
  const missingLine =
    result.missingKeys.length > 0
      ? result.missingKeys.length === 1
        ? `Required key ${result.missingKeys[0]} is not saved.`
        : `Required keys ${result.missingKeys.join(", ")} are not saved.`
      : null;
  return (
    <>
      {result.failureLine ? (
        <div className="use-line bad" id="testFailure">{result.failureLine}</div>
      ) : (
        <>
          <div className={`test-summary ${summaryClass}`} id="testSummary">{result.summary}</div>
          {envLine ? <div className="use-line" id="testEnvLine">{envLine}</div> : null}
          {missingLine ? <div className="use-line warn" id="testMissingLine">{missingLine}</div> : null}
          {result.tools.length > 0 ? (
            <div className="test-tools" id="testTools">
              {result.tools.map((tool) => {
                const mark = tool.status === "passed" ? "✓" : tool.status === "failed" ? "✗" : "–";
                const cls = tool.status === "passed" ? "ok" : tool.status === "failed" ? "bad" : "warn";
                return (
                  <div key={tool.name} className={`test-tool-line ${cls}`} id={`test-tool-${tool.name}`}>
                    <span className="test-mark" aria-hidden="true">{mark}</span>
                    <span>{tool.line}</span>
                  </div>
                );
              })}
            </div>
          ) : null}
        </>
      )}
      <div className="test-actions">
        <button className="btn sm ghost" id="showDetailsBtn" type="button" aria-expanded={detailsOpen} aria-controls="testDetails" onClick={onToggleDetails}>
          {detailsOpen ? "Hide details" : "Show details"}
        </button>
        <CopyButton text={result.detailsText} label="Copy details" />
        {!result.failureLine && result.tools.length > 0 ? <span className="small">Finished in {formatDuration(result.durationMs)}</span> : null}
      </div>
      {detailsOpen ? <pre className="test-details" id="testDetails">{result.detailsText}</pre> : null}
    </>
  );
}

export interface TestServerPanelProps {
  slug: string;
  open?: boolean;
  testing: boolean;
  result: ServerTestResult | null;
  error: string | null;
}

export function TestServerPanel({ slug, open = true, testing, result, error }: TestServerPanelProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  useEffect(() => {
    setDetailsOpen(false);
  }, [result, slug]);
  return (
    <div className={`test-panel${open ? " open" : ""}`} id="testPanel" hidden={!open}>
      <div className="card">
        <div className="card-h">
          <Icon name="play" />
          Test this server
          <span className="sub">{slug}</span>
        </div>
        <div className="card-b">
          <p className="use-lead">Anvil starts the built server the same way Claude Desktop or Cursor does, performs the MCP handshake and calls each tool with a sample input. Keys go in the env block and are masked here.</p>
          {testing ? <div className="use-line" id="testRunning">Starting the server over stdio in its folder…</div> : null}
          {error ? <div className="use-line bad" id="testError">{error}</div> : null}
          {!testing && result ? (
            <TestServerResultView result={result} detailsOpen={detailsOpen} onToggleDetails={() => setDetailsOpen((open) => !open)} />
          ) : null}
          {!testing && !result && !error ? <div className="use-placeholder" id="testPlaceholder">Press Test this server to start it the way a client does.</div> : null}
        </div>
      </div>
    </div>
  );
}

export interface TryToolResultView extends InspectOutcome {
  tool?: string;
}

/** Feed-style result card for a real tools/call, with the same untrusted-text chip as the build feed. */
export function TryToolResult({ result }: { result: TryToolResultView }) {
  const ok = result.ok && !result.isError;
  return (
    <div className={`fa try-result k-tool${ok ? "" : " s-fail"}`} id="tryResult" role="status" aria-live="polite">
      <div className="fa-h">
        <span className="fa-tag">TOOL</span>
        <span className="fa-title">{result.tool ?? "Tool result"}</span>
        {result.untrusted ? (
          <span className="untrusted-chip" title="This result contains instruction-like text. Treat it as untrusted data.">
            Untrusted text in result
          </span>
        ) : null}
        <span className="fa-dur">
          {ok ? "ok" : "error"} · {formatDuration(result.durationMs)}
        </span>
      </div>
      <div className="fa-body try-result-body">
        {result.json !== undefined ? <JsonBlock value={result.json} /> : <pre>{result.text || "(empty result)"}</pre>}
      </div>
    </div>
  );
}

function TryFieldInput({ field, value, onChange }: { field: TryField; value: string; onChange: (value: string) => void }) {
  const id = `try-${field.name}`;
  if (field.kind === "boolean") {
    return (
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Not set</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }
  if (field.kind === "number") {
    return (
      <input
        id={id}
        type="number"
        inputMode={field.integer ? "numeric" : "decimal"}
        step={field.integer ? "1" : "any"}
        value={value}
        placeholder="number"
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }
  if (field.kind === "json") {
    return (
      <textarea
        id={id}
        className="code try-json"
        spellCheck={false}
        value={value}
        placeholder='{"key": "value"}'
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }
  return <input id={id} type="text" value={value} placeholder="text" onChange={(event) => onChange(event.target.value)} />;
}

export function ToolsScreen({ meta, tools, loading, error, onGo }: ToolsScreenProps) {
  const [search, setSearch] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(() => tools[0]?.name ?? null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [tryError, setTryError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [tryResult, setTryResult] = useState<TryToolResultView | null>(null);
  const [useOpen, setUseOpen] = useState(false);
  const [useTarget, setUseTarget] = useState<UseTarget | null>(null);
  const [useResult, setUseResult] = useState<UseResult | null>(null);
  const [useBusy, setUseBusy] = useState<UseTarget | null>(null);
  const [useError, setUseError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [testOpen, setTestOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ServerTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedName((previous) => (tools.some((tool) => tool.name === previous) ? previous : (tools[0]?.name ?? null)));
  }, [tools]);

  useEffect(() => {
    setUseOpen(false);
    setUseTarget(null);
    setUseResult(null);
    setUseError(null);
    setUseBusy(null);
    setExporting(false);
    setExportMsg(null);
    setTestOpen(false);
    setTesting(false);
    setTestResult(null);
    setTestError(null);
  }, [meta?.slug]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return tools;
    return tools.filter((tool) => `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(query));
  }, [tools, search]);

  const activeName = selectedName && tools.some((tool) => tool.name === selectedName) ? selectedName : (tools[0]?.name ?? null);
  const selected = tools.find((tool) => tool.name === activeName) ?? null;
  const fields = useMemo(() => tryFieldsFromSchema(selected?.inputSchema), [selected]);

  useEffect(() => {
    setValues({});
    setTryError(null);
    setTryResult(null);
  }, [activeName]);

  const pickTool = (name: string) => {
    setSelectedName(name);
    setValues({});
    setTryError(null);
    setTryResult(null);
  };

  const installUse = async (target: UseTarget) => {
    if (!meta || useBusy) return;
    setUseTarget(target);
    setUseBusy(target);
    setUseError(null);
    setUseResult(null);
    try {
      const result = await post<UseResult>(`/api/servers/${meta.slug}/use`, { target });
      setUseResult(result);
    } catch (caught) {
      setUseError(caught instanceof Error ? caught.message : "The server config could not be written.");
    } finally {
      setUseBusy(null);
    }
  };

  const runExport = async () => {
    if (!meta || exporting) return;
    setExporting(true);
    setExportMsg(null);
    try {
      const result = await post<ServerExportResult>(`/api/servers/${meta.slug}/export`, {});
      setExportMsg({ ok: true, text: `Exported to ${result.exportPath}.` });
    } catch (caught) {
      setExportMsg({ ok: false, text: caught instanceof Error ? caught.message : "The server could not be exported." });
    } finally {
      setExporting(false);
    }
  };

  const runServerTest = async () => {
    if (!meta || testing) return;
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    setTestOpen(true);
    try {
      const result = await post<ServerTestResult>(`/api/servers/${meta.slug}/test`, {});
      setTestResult(result);
    } catch (caught) {
      setTestError(caught instanceof Error ? caught.message : "The server could not be tested.");
    } finally {
      setTesting(false);
    }
  };

  const runTry = async () => {
    if (!meta || !selected || running) return;
    const built = buildTryArguments(fields, values);
    if (!built.ok) {
      setTryError(built.message);
      setTryResult(null);
      return;
    }
    setTryError(null);
    setRunning(true);
    setTryResult(null);
    try {
      const outcome = await post<InspectOutcome>(`/api/servers/${meta.slug}/inspect`, { tool: selected.name, arguments: built.args });
      setTryResult({ ...outcome, tool: selected.name });
    } catch (caught) {
      setTryResult({
        ok: false,
        isError: true,
        text: caught instanceof Error ? caught.message : "The tool call failed.",
        durationMs: 0,
        calledAt: new Date().toISOString(),
        untrusted: false,
        tool: selected.name,
      });
    } finally {
      setRunning(false);
    }
  };

  if (!meta) {
    return (
      <section className="screen" id="scr-tools">
        <div className="card">
          <div className="empty">
            <Icon name="tools" />
            <b>No server open</b>
            <span>Open a built server from Servers, or build a new one. Anvil asks the built server for its tool list over MCP, so every schema and annotation here is real.</span>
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

  const contract = meta.tests?.suites.find((suite) => suite.key === "contract");
  const strictInput = selected ? selected.inputSchema?.additionalProperties === false : false;
  const strictOutput = selected ? selected.outputSchema?.additionalProperties === false : false;
  const strict = strictInput && strictOutput;

  return (
    <section className="screen" id="scr-tools">
      <div className="tools-bar">
        <AddToolControls slug={meta.slug} />
        <button className="btn sm" id="testServerBtn" type="button" onClick={() => void runServerTest()} disabled={testing}>
          <Icon name="play" />
          {testing ? "Testing…" : "Test this server"}
        </button>
        <button className="btn sm" id="useServerBtn" type="button" aria-expanded={useOpen} aria-controls="usePanel" onClick={() => setUseOpen((open) => !open)}>
          <Icon name="plug" />
          {useOpen ? "Close" : "Use this server"}
        </button>
        <button className="btn sm" id="exportBtn" type="button" onClick={() => void runExport()} disabled={exporting}>
          <Icon name="box" />
          {exporting ? "Exporting…" : "Export"}
        </button>
      </div>
      {exportMsg ? (
        <div className={`use-line ${exportMsg.ok ? "ok" : "bad"}`} id="exportMsg">
          {exportMsg.text}
        </div>
      ) : null}
      <TestServerPanel slug={meta.slug} open={testOpen} testing={testing} result={testResult} error={testError} />
      <UseServerPanel
        slug={meta.slug}
        open={useOpen}
        target={useTarget}
        result={useResult}
        busy={useBusy}
        error={useError}
        onPick={(target) => void installUse(target)}
      />
      <div className="split">
        <div>
          <div className="search">
            <Icon name="tools" />
            <input type="text" id="toolSearch" placeholder="Filter tools…" value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
          {loading ? <div className="tree-placeholder" style={{ padding: "10px 4px" }}>Asking the built server for tools/list over MCP…</div> : null}
          {!loading && error ? (
            <div className="tree-placeholder" style={{ padding: "10px 4px", color: "var(--amber)" }}>
              tools/list failed: {error}
            </div>
          ) : null}
          {!loading && !error && tools.length === 0 ? <div className="tree-placeholder" style={{ padding: "10px 4px" }}>This server exposes no tools.</div> : null}
          {filtered.map((tool) => {
            const badge = toolBadge(tool.annotations);
            const isNew = meta.newTools?.includes(tool.name) === true;
            return (
              <button key={tool.name} type="button" className={`titem${tool.name === activeName ? " on" : ""}`} onClick={() => pickTool(tool.name)}>
                <div className="n">
                  {tool.name} <span className={`m ${badge.cls}`}>{badge.text}</span>
                  {isNew ? <span className="m new">new</span> : null}
                </div>
                <div className="d">{(tool.description ?? "").slice(0, 120)}{(tool.description ?? "").length > 120 ? "…" : ""}</div>
              </button>
            );
          })}
        </div>
        <div className="card">
          <div className="card-h">
            <Icon name="tools" />
            Tool definition
            <span className="sub">{selected?.name ?? "–"}</span>
          </div>
          {selected ? (
            <div className="kwrap">
              <h2 id="toolName">
                {selected.name} <span className={`m ${toolBadge(selected.annotations).cls}`}>{toolBadge(selected.annotations).text}</span>
                {meta.newTools?.includes(selected.name) ? <span className="m new">new</span> : null}
              </h2>
              <p id="toolDesc">{selected.description}</p>
              <div className="kv">
                <span className="pill" style={strict ? undefined : { color: "var(--amber)", borderColor: "rgba(245,181,68,.3)" }}>
                  {strict ? "strict input and output schemas" : !strictInput ? "input schema not strict" : "no strict output schema"}
                </span>
                {ANNOTATION_PILLS.filter(([key]) => selected.annotations?.[key] === true).map(([key, label]) => (
                  <span key={key} className="pill">{label}</span>
                ))}
                {selected.annotations?.destructiveHint === false ? <span className="pill">not destructive</span> : null}
                {meta.tests?.ok ? <span className="pill">contract tested</span> : null}
              </div>
              <JsonBlock
                value={{
                  name: selected.name,
                  ...(selected.title ? { title: selected.title } : {}),
                  inputSchema: selected.inputSchema,
                  outputSchema: selected.outputSchema ?? null,
                  annotations: selected.annotations,
                }}
              />
              <p style={{ margin: "12px 0 0", fontSize: 11.5, color: "var(--dim)" }}>
                {contract ? `Generated tests: contract ${contract.passed}/${contract.total} · last run ${meta.tests?.ok ? "passed" : "failed"}` : "Generated tests: no contract run recorded yet"}
              </p>

              <div className="try-box" id="tryTool">
                <div className="try-head">
                  <b>Try a tool</b>
                  <span className="small">{selected.name}</span>
                </div>
                <p className="field-note try-lead">Fill the fields from the schema and press Run. Anvil calls the built server over MCP stdio and shows the real result.</p>
                {fields.length > 0 ? (
                  <div className="try-fields">
                    {fields.map((field) => (
                      <div className="try-field" key={field.name}>
                        <label className="label try-label" htmlFor={`try-${field.name}`}>
                          <span>
                            {field.name}
                            {field.required ? <span className="try-req"> *</span> : null}
                          </span>
                          <span>{field.kind === "boolean" ? "true / false" : field.kind === "json" ? "JSON" : field.kind}</span>
                        </label>
                        {field.description ? <div className="try-desc">{field.description}</div> : null}
                        <TryFieldInput
                          field={field}
                          value={values[field.name] ?? ""}
                          onChange={(value) => {
                            setValues((previous) => ({ ...previous, [field.name]: value }));
                            setTryError(null);
                          }}
                        />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="field-note">This tool has no input fields.</div>
                )}
                <div className="try-actions">
                  <button className="btn pri" id="tryRunBtn" type="button" onClick={() => void runTry()} disabled={running || !selected}>
                    <Icon name="play" />
                    {running ? "Running…" : "Run"}
                  </button>
                  {running ? <span className="small">Calling {selected.name} over MCP stdio…</span> : null}
                </div>
                {tryError ? <div className="field-note warn" id="tryError">{tryError}</div> : null}
                {tryResult ? <TryToolResult result={tryResult} /> : null}
              </div>
            </div>
          ) : (
            <div className="empty">
              <span>Pick a tool on the left to see its real JSON schema and annotations.</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
