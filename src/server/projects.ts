import fs from "node:fs";
import path from "node:path";
import type { SecurityReport } from "./build/security.js";
import type { ServerSpec } from "./build/spec.js";
import type { TestSummary } from "./build/verify.js";
import { readJson, serversDir, writeFileAtomic } from "./paths.js";

export type ServerStatus = "ready" | "needs_review" | "failed";

export interface ServerMeta {
  slug: string;
  packageName: string;
  displayName: string;
  description: string;
  brief: string;
  status: ServerStatus;
  provider: string;
  providerLabel: string;
  model: string;
  createdAt: string;
  lastBuildAt: string;
  durationMs: number;
  tools: string[];
  tests: TestSummary | null;
  testsRanAt: string | null;
  buildAttempts: number;
  security: SecurityReport;
  spec: ServerSpec;
  files: string[];
  secretName: string;
  /** Tool names added after the first build, shown with a "new" mark on the Tools page. */
  newTools?: string[];
  /** True for a server created by importing an Anvil export zip. */
  imported?: boolean;
  importedAt?: string;
  /** Slug named in the export zip this server came from. */
  importedFrom?: string;
  /** Slug the generated auth helper uses for its OS keychain service after a rename on import. */
  keychainSlug?: string;
  lastError?: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

export function metaPath(projectDir: string): string {
  return path.join(projectDir, ".anvil", "meta.json");
}

export function writeMeta(projectDir: string, meta: ServerMeta): void {
  writeFileAtomic(metaPath(projectDir), JSON.stringify(meta, null, 2));
}

export function readMeta(projectDir: string): ServerMeta | null {
  const meta = readJson<ServerMeta | null>(metaPath(projectDir), null);
  if (!meta || typeof meta.slug !== "string" || typeof meta.lastBuildAt !== "string") return null;
  return meta;
}

export function resolveProjectDir(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new Error("Invalid server name.");
  const root = path.resolve(serversDir());
  const dir = path.resolve(root, slug);
  if (path.dirname(dir) !== root || !fs.existsSync(dir)) throw new Error(`Server not found: ${slug}`);
  return dir;
}

export function getServer(slug: string): { dir: string; meta: ServerMeta } {
  const dir = resolveProjectDir(slug);
  const meta = readMeta(dir);
  if (!meta) throw new Error(`Server metadata is missing for ${slug}. Rebuild the server.`);
  return { dir, meta };
}

export function listServers(): ServerMeta[] {
  const root = serversDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const servers: ServerMeta[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SLUG_RE.test(entry.name)) continue;
    const meta = readMeta(path.join(root, entry.name));
    if (meta) servers.push(meta);
  }
  return servers.sort((a, b) => (a.lastBuildAt < b.lastBuildAt ? 1 : -1));
}

/** Project files for the tree view and the export. Excludes dependencies, build output and Anvil state. */
export function listProjectFiles(projectDir: string, max = 400): string[] {
  const skipDirs = new Set(["node_modules", ".git", ".anvil", "export", "dist", "coverage"]);
  const output: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (output.length >= max) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (output.length >= max) return;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (entry.name === ".anvil-test-results.json" || entry.name.endsWith(".tgz")) continue;
        output.push(rel);
      }
    }
  };
  walk(projectDir, "");
  return output;
}

/**
 * Removes one server folder under the Anvil data folder (`<AnvilHome>/servers/<slug>`).
 * The slug is validated and the resolved folder must be a direct child of the servers
 * folder that is a real directory, not a symlink, so nothing outside the data folder
 * can be removed.
 */
export function deleteServer(slug: string): void {
  if (!SLUG_RE.test(slug)) throw new Error("Invalid server name.");
  const root = path.resolve(serversDir());
  const dir = path.resolve(root, slug);
  if (path.dirname(dir) !== root || dir === root) throw new Error("Invalid server name.");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    throw new Error(`Server not found: ${slug}.`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Server not found: ${slug}.`);
  fs.rmSync(dir, { recursive: true, force: false });
}

export function updateServerAfterTest(slug: string, tests: TestSummary, ranAt: string): ServerMeta {
  const { dir, meta } = getServer(slug);
  meta.tests = tests;
  meta.testsRanAt = ranAt;
  meta.status = meta.status === "failed" ? (tests.ok ? "ready" : "failed") : tests.ok ? (meta.security.findings.length > 0 ? "needs_review" : "ready") : "needs_review";
  writeMeta(dir, meta);
  return meta;
}
