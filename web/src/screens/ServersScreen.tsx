import { Fragment, useEffect, useState } from "react";
import type { HealState, ServerMeta } from "../api";
import { api, post, timeAgo } from "../api";
import { Icon } from "../highlight";

export interface ServersScreenProps {
  servers: ServerMeta[];
  serversDir: string;
  onOpen: (slug: string) => void;
  onDelete: (slug: string) => Promise<void>;
  onNew: () => void;
}

interface HealUi {
  state: HealState | null;
  busy: null | "check" | "fix" | "save" | "undo";
  error: string | null;
}

function StatusPill({ status }: { status: ServerMeta["status"] }) {
  if (status === "ready") return <span className="pill ok"><i />Ready</span>;
  if (status === "needs_review") return <span className="pill warn"><i />Needs review</span>;
  return <span className="pill bad"><i />Failed</span>;
}

function serverPath(serversDir: string, slug: string): string {
  if (!serversDir) return `~/Anvil/servers/${slug}`;
  const sep = serversDir.includes("\\") && !serversDir.includes("/") ? "\\" : "/";
  const base = serversDir.endsWith("\\") || serversDir.endsWith("/") ? serversDir.slice(0, -1) : serversDir;
  return `${base}${sep}${slug}`;
}

function UntrustedChip() {
  return (
    <span className="untrusted-chip" title="This result contains text that looks like instructions. It was wrapped as untrusted data before the model saw it.">
      Untrusted text in result
    </span>
  );
}

export function ServersScreen({ servers, serversDir, onOpen, onDelete, onNew }: ServersScreenProps) {
  const [confirmSlug, setConfirmSlug] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [heal, setHeal] = useState<Record<string, HealUi>>({});

  useEffect(() => {
    let cancelled = false;
    for (const server of servers) {
      if (server.status === "failed") continue;
      api<HealState>(`/api/servers/${server.slug}/heal`)
        .then((state) => {
          if (cancelled) return;
          setHeal((previous) => {
            const current = previous[server.slug];
            if (current?.busy) return previous;
            return { ...previous, [server.slug]: { state, busy: null, error: current?.error ?? null } };
          });
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [servers]);

  const runHeal = async (slug: string, action: "check" | "fix" | "save" | "undo", body: unknown = {}): Promise<void> => {
    setHeal((previous) => ({
      ...previous,
      [slug]: { state: previous[slug]?.state ?? null, busy: action, error: null },
    }));
    try {
      const state = await post<HealState>(`/api/servers/${slug}/heal/${action}`, body);
      setHeal((previous) => ({ ...previous, [slug]: { state, busy: null, error: null } }));
    } catch (error) {
      setHeal((previous) => ({
        ...previous,
        [slug]: {
          state: previous[slug]?.state ?? null,
          busy: null,
          error: error instanceof Error ? error.message : "The server could not be checked.",
        },
      }));
    }
  };

  const closeConfirm = () => {
    if (deleting) return;
    setConfirmSlug(null);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (!confirmSlug || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDelete(confirmSlug);
      setConfirmSlug(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "The server could not be deleted.");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className="screen" id="scr-servers">
      <div className="card scroll">
        <div className="card-h">
          <Icon name="server" />
          Servers
          <span className="sub">stored locally · {serversDir || "~/Anvil/servers"}</span>
        </div>
        {servers.length === 0 ? (
          <div className="empty">
            <Icon name="server" />
            <b>No servers yet</b>
            <span>Describe what you want on New server, connect a model and press Build. Built servers are listed here from disk.</span>
            <button className="btn pri sm" type="button" onClick={onNew}>
              <Icon name="plus" />
              New server
            </button>
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Server</th>
                  <th>Status</th>
                  <th>Tools</th>
                  <th>Tests</th>
                  <th>Last build</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {servers.map((server) => {
                  const tests = server.tests;
                  const testsText = tests ? `${tests.passed} / ${tests.total}` : "–";
                  const testsColor = tests ? (tests.ok ? "var(--green)" : tests.passed > 0 ? "var(--amber)" : "var(--red)") : "var(--dim)";
                  const healable = server.status !== "failed";
                  const ui = heal[server.slug];
                  const state = ui?.state ?? null;
                  const busy = ui?.busy ?? null;
                  const shapeFailures = state?.tools.filter((tool) => !tool.ok && tool.shapeChange) ?? [];
                  const latestSaved = state ? [...state.saved].reverse().find((entry) => !entry.undone) : undefined;
                  const failedFix = state?.lastFix && !state.lastFix.ok ? state.lastFix : null;
                  const showHealRow = healable && Boolean(state?.checkedAt || state?.saved.length || state?.lastFix || ui?.error || busy);
                  return (
                    <Fragment key={server.slug}>
                      <tr>
                        <td>
                          <div className="nm">
                            {server.slug} <small>{server.packageName}</small>
                          </div>
                        </td>
                        <td>
                          <StatusPill status={server.status} />
                        </td>
                        <td className="mono">{server.tools.length}</td>
                        <td className="mono" style={{ color: testsColor }}>
                          {testsText}
                        </td>
                        <td className="mono" title={new Date(server.lastBuildAt).toLocaleString()}>
                          {timeAgo(server.lastBuildAt)}
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <div className="row-actions">
                            {healable ? (
                              <button className="btn sm ghost" type="button" onClick={() => void runHeal(server.slug, "check")} disabled={busy !== null}>
                                {busy === "check" ? "Checking…" : "Check this server"}
                              </button>
                            ) : null}
                            <button className="btn sm ghost" type="button" onClick={() => onOpen(server.slug)}>
                              Open
                            </button>
                            <button
                              className="btn sm ghost danger"
                              type="button"
                              aria-label={`Delete ${server.slug}`}
                              onClick={() => {
                                setDeleteError(null);
                                setConfirmSlug(server.slug);
                              }}
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                      {showHealRow ? (
                        <tr className="heal-row">
                          <td colSpan={6}>
                            <div className="heal-box">
                              {ui?.error ? <div className="heal-line bad">{ui.error}</div> : null}
                              {busy === "check" && !state?.checkedAt ? <div className="heal-line">Checking the server&apos;s test calls…</div> : null}
                              {state?.checkedAt ? (
                                <>
                                  {state.passed && state.tools.every((tool) => tool.ok) ? (
                                    <div className="heal-line ok">All {state.tools.length} test calls passed. No change needed.</div>
                                  ) : (
                                    state.tools.map((tool) => (
                                      <div
                                        key={tool.tool}
                                        className={`heal-line ${tool.ok ? "ok" : tool.shapeChange ? "warn" : "bad"}`}
                                        title={tool.ok ? undefined : tool.responseText.slice(0, 1000)}
                                      >
                                        {tool.line}
                                        {tool.untrusted ? <UntrustedChip /> : null}
                                      </div>
                                    ))
                                  )}
                                  {state.pending ? (
                                    <div className="heal-line ok">
                                      {state.pending.testLine}
                                      {state.pending.untrusted ? <UntrustedChip /> : null}
                                      <button className="btn sm" type="button" onClick={() => void runHeal(server.slug, "save")} disabled={busy !== null}>
                                        {busy === "save" ? "Saving…" : "Save fix"}
                                      </button>
                                    </div>
                                  ) : null}
                                  {failedFix ? (
                                    <div className="heal-line bad">
                                      {failedFix.line}
                                      {failedFix.untrusted ? <UntrustedChip /> : null}
                                    </div>
                                  ) : null}
                                  {latestSaved ? (
                                    <div className="heal-line ok">
                                      Saved fix for {latestSaved.tool}: version {latestSaved.fromVersion} → {latestSaved.toVersion}.
                                      <button
                                        className="btn sm"
                                        type="button"
                                        onClick={() => void runHeal(server.slug, "undo", { id: latestSaved.id })}
                                        disabled={busy !== null}
                                      >
                                        {busy === "undo" ? "Undoing…" : "Undo fix"}
                                      </button>
                                    </div>
                                  ) : null}
                                  {state.lastFix?.ok && !state.pending && state.lastFix.line.startsWith("Undid") ? (
                                    <div className="heal-line ok">{state.lastFix.line}</div>
                                  ) : null}
                                  {!state.pending && shapeFailures.length > 0 ? (
                                    <div className="heal-line">
                                      <button className="btn sm" type="button" onClick={() => void runHeal(server.slug, "fix")} disabled={busy !== null}>
                                        {busy === "fix" ? "Fixing…" : "Fix this server"}
                                      </button>
                                    </div>
                                  ) : null}
                                </>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {confirmSlug ? (
        <div className="modal-back" role="presentation" onClick={closeConfirm}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="deleteTitle" onClick={(event) => event.stopPropagation()}>
            <b id="deleteTitle">Delete {confirmSlug}?</b>
            <p>
              This removes the folder <code>{serverPath(serversDir, confirmSlug)}</code> and every file inside it from your Anvil data folder.
              This cannot be undone.
            </p>
            {deleteError ? <div className="modal-err">{deleteError}</div> : null}
            <div className="modal-actions">
              <button className="btn sm ghost" type="button" onClick={closeConfirm} disabled={deleting}>
                Cancel
              </button>
              <button className="btn sm danger-solid" id="confirmDelete" type="button" onClick={() => void confirmDelete()} disabled={deleting}>
                {deleting ? "Deleting…" : "Delete folder"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
