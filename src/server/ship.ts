import fs from "node:fs";
import path from "node:path";
import { zipSync } from "fflate";
import { runCommand } from "./build/run.js";
import { builtEntry, listMcpTools, type McpToolInfo } from "./mcp.js";
import { ensureDir } from "./paths.js";
import type { ServerMeta } from "./projects.js";

export interface ConnectSnippets {
  claude: unknown;
  cursor: unknown;
  vscode: unknown;
  note: string;
}

/** Real client configs that point at the built server on this machine. */
export function buildConnect(slug: string, meta: ServerMeta, dir: string): ConnectSnippets {
  const entry = builtEntry(dir);
  const env: Record<string, string> = {};
  const localOnly = meta.spec.api.baseUrl === "https://local.invalid";
  if (meta.secretName && !localOnly) env[meta.secretName] = `<your ${meta.spec.api.name || "API"} key>`;
  const claude = {
    mcpServers: {
      [slug]: {
        command: "node",
        args: [entry],
        ...(Object.keys(env).length > 0 ? { env } : {}),
      },
    },
  };
  const cursor = { mcpServers: { [slug]: { url: "http://127.0.0.1:8787/mcp" } } };
  const vscode = { servers: { [slug]: { type: "http", url: "http://127.0.0.1:8787/mcp" } } };
  const note = meta.secretName && !localOnly
    ? `Claude Desktop starts the server with the absolute path to dist/server.js. Set ${meta.secretName} in the OS keychain with "npm run set-secret -- ${meta.secretName}" or replace the placeholder in env. Cursor and VS Code use streamable HTTP: run "npm run start:http" in the project folder first.`
    : `Claude Desktop starts the server with the absolute path to dist/server.js. Cursor and VS Code use streamable HTTP: run "npm run start:http" in the project folder first.`;
  return { claude, cursor, vscode, note };
}

export interface ReleaseCheck {
  label: string;
  ok: boolean;
}

export interface ReleaseReport {
  checks: ReleaseCheck[];
  tools: McpToolInfo[] | null;
  toolsError: string | null;
}

/**
 * Release checks are computed from real state on disk and from a live tools/list call
 * on the built server. A check is only true when the property really holds.
 */
export async function releaseChecks(meta: ServerMeta, dir: string): Promise<ReleaseReport> {
  const hasDist = fs.existsSync(builtEntry(dir));
  let tools: McpToolInfo[] | null = null;
  let toolsError: string | null = null;
  if (hasDist) {
    try {
      tools = await listMcpTools(dir);
    } catch (error) {
      toolsError = error instanceof Error ? error.message : String(error);
    }
  }

  const tests = meta.tests;
  const testsOk = Boolean(tests && tests.ok);
  const nonStrict = tools ? tools.filter((tool) => tool.inputSchema?.additionalProperties !== false) : [];
  const strictOk = Boolean(tools && tools.length > 0 && nonStrict.length === 0);
  const noSecrets = meta.security.findings.length === 0;
  const hasLock = fs.existsSync(path.join(dir, "package-lock.json"));

  let manifestOk = false;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "server.json"), "utf8")) as { name?: unknown; version?: unknown; packages?: unknown };
    manifestOk = typeof manifest.name === "string" && typeof manifest.version === "string" && Array.isArray(manifest.packages) && manifest.packages.length > 0;
  } catch {
    manifestOk = false;
  }
  const docsOk = ["README.md", "SECURITY.md", "docs/tools.md"].every((file) => fs.existsSync(path.join(dir, file)));

  const checks: ReleaseCheck[] = [
    {
      ok: hasDist,
      label: hasDist ? "TypeScript build passed: dist/server.js is present" : "TypeScript build output is missing (dist/server.js)",
    },
    {
      ok: testsOk,
      label: tests ? (testsOk ? `Tests passing (${tests.passed}/${tests.total})` : `Tests not green (${tests.passed} passed, ${tests.failed} failed)`) : "Tests have not run yet",
    },
    {
      ok: strictOk,
      label:
        tools && tools.length > 0
          ? strictOk
            ? `Strict schemas validated on all ${tools.length} tools`
            : `Strict schema (additionalProperties: false) missing on ${nonStrict.length} of ${tools.length} tools`
          : toolsError
            ? `tools/list failed: ${toolsError}`
            : "Tool schemas could not be validated",
    },
    {
      ok: noSecrets,
      label: noSecrets ? "No secrets in repo, logs or build output" : `${meta.security.findings.length} security finding(s) in the security scan`,
    },
    {
      ok: hasLock,
      label: hasLock ? "Lockfile present (package-lock.json)" : "package-lock.json is missing",
    },
    {
      ok: manifestOk,
      label: manifestOk ? "Server manifest (server.json) is valid" : "server.json is missing or invalid",
    },
    {
      ok: docsOk,
      label: docsOk ? "README, SECURITY.md and tool reference present" : "README, SECURITY.md or docs/tools.md is missing",
    },
  ];
  return { checks, tools, toolsError };
}

const ZIP_SKIP_DIRS = new Set(["node_modules", ".git", ".anvil", "export", "coverage"]);

/** Builds a real zip of the project folder (sources, tests, docs, built dist, lockfile). */
export function buildZip(slug: string, dir: string): { fileName: string; data: Uint8Array; fileCount: number } {
  const entries: Record<string, Uint8Array> = {};
  let fileCount = 0;
  const walk = (current: string, prefix: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (ZIP_SKIP_DIRS.has(entry.name)) continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        if (entry.name === ".anvil-test-results.json" || entry.name.endsWith(".tgz") || entry.name === ".DS_Store") continue;
        entries[`${slug}/${rel}`] = new Uint8Array(fs.readFileSync(abs));
        fileCount += 1;
      }
    }
  };
  walk(dir, "");
  const data = zipSync(entries, { level: 6 });
  return { fileName: `${slug}.zip`, data, fileCount };
}

export async function npmPack(slug: string, dir: string): Promise<{ fileName: string; output: string }> {
  if (!fs.existsSync(builtEntry(dir))) throw new Error("Build the server first: dist/server.js is missing.");
  const exportDir = ensureDir(path.join(dir, "export"));
  for (const existing of fs.readdirSync(exportDir).filter((name) => name.endsWith(".tgz"))) fs.rmSync(path.join(exportDir, existing), { force: true });
  const result = await runCommand("npm", ["pack", "--pack-destination", exportDir], { cwd: dir, timeoutMs: 300_000 });
  const tgz = fs.readdirSync(exportDir).filter((name) => name.endsWith(".tgz")).sort()[0];
  if (result.code !== 0 || !tgz) throw new Error(`npm pack failed (exit ${result.code}): ${result.output.slice(-800)}`);
  return { fileName: tgz, output: result.output };
}

export async function dockerAvailable(cwd: string): Promise<boolean> {
  const result = await runCommand("docker", ["--version"], { cwd, timeoutMs: 20_000 });
  return result.code === 0 && !result.timedOut;
}

export async function dockerBuildImage(slug: string, dir: string): Promise<{ image: string; output: string }> {
  if (!(await dockerAvailable(dir))) throw new Error("Docker is not installed or not on PATH on this machine.");
  const image = `anvil-${slug}:1.0.0`;
  const result = await runCommand("docker", ["build", "-t", image, "."], { cwd: dir, timeoutMs: 900_000 });
  if (result.code !== 0) throw new Error(`docker build failed (exit ${result.code}): ${result.output.slice(-1200)}`);
  return { image, output: result.output.slice(-1200) };
}
