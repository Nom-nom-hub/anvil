import { useEffect, useMemo, useState } from "react";
import type { McpTool, ServerMeta } from "../api";
import { Icon, JsonBlock, toolBadge } from "../highlight";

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

export function ToolsScreen({ meta, tools, loading, error, onGo }: ToolsScreenProps) {
  const [search, setSearch] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(null);

  useEffect(() => {
    setSelectedName((previous) => (tools.some((tool) => tool.name === previous) ? previous : (tools[0]?.name ?? null)));
  }, [tools]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return tools;
    return tools.filter((tool) => `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(query));
  }, [tools, search]);

  const selected = tools.find((tool) => tool.name === selectedName) ?? null;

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
  const strict = selected ? selected.inputSchema?.additionalProperties === false : false;

  return (
    <section className="screen" id="scr-tools">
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
            return (
              <button key={tool.name} type="button" className={`titem${tool.name === selectedName ? " on" : ""}`} onClick={() => setSelectedName(tool.name)}>
                <div className="n">
                  {tool.name} <span className={`m ${badge.cls}`}>{badge.text}</span>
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
              </h2>
              <p id="toolDesc">{selected.description}</p>
              <div className="kv">
                <span className="pill" style={strict ? undefined : { color: "var(--amber)", borderColor: "rgba(245,181,68,.3)" }}>{strict ? "strict schema" : "schema not strict"}</span>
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
                  annotations: selected.annotations,
                }}
              />
              <p style={{ margin: "12px 0 0", fontSize: 11.5, color: "var(--dim)" }}>
                {contract ? `Generated tests: contract ${contract.passed}/${contract.total} · last run ${meta.tests?.ok ? "passed" : "failed"}` : "Generated tests: no contract run recorded yet"}
              </p>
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
