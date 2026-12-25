import fs from "node:fs";
import path from "node:path";
import { unzipSync, zipSync } from "fflate";
import { buildProject, installProject } from "./build/verify.js";
import { listMcpTools } from "./mcp.js";
import { anvilHome, ensureDir, serversDir } from "./paths.js";
import { listProjectFiles, writeMeta, type ServerMeta } from "./projects.js";
import { readSavedServerKey, serverSecretNames } from "./use-server.js";

export const EXPORT_FORMAT = "anvil-server-export";
export const EXPORT_VERSION = 1;
export const EXPORT_MARKER = "anvil-export.json";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const MAX_IMPORT_BYTES = 40 * 1024 * 1024;
const MAX_IMPORT_FILES = 3000;

export interface ServerExportResult {
  slug: string;
  fileName: string;
  exportPath: string;
  bytes: number;
  fileCount: number;
}

export interface ServerExportManifest {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  slug: string;
  keychainSlug: string;
  exportedAt: string;
  files: string[];
  server: {
    packageName: string;
    displayName: string;
    description: string;
    brief: string;
    provider: string;
    providerLabel: string;
    model: string;
    tools: string[];
    secretName: string;
    spec: ServerMeta["spec"];
    newTools?: string[];
  };
}

export interface ServerImportResult {
  slug: string;
  importedFrom: string;
  meta: ServerMeta;
}

const EXPORT_SKIP_DIRS = new Set(["node_modules", ".git", ".anvil", "export", "dist", "coverage", ".turbo", ".cache"]);

function skipExportFile(name: string): boolean {
  if (name === EXPORT_MARKER || name === ".anvil-test-results.json" || name === ".DS_Store") return true;
  if (name === "secrets.json" || name === ".env" || name.startsWith(".env.")) return true;
  if (/\.(pem|key|p12|pfx|tgz|log)$/i.test(name)) return true;
  return false;
}

const decoder = new TextDecoder("utf-8", { fatal: false });
const encoder = new TextEncoder();

function parseJsonFile(data: Uint8Array | undefined, fileName: string): unknown {
  if (!data) throw new Error(`The zip is not a complete server export: ${fileName} is missing.`);
  try {
    return JSON.parse(decoder.decode(data)) as unknown;
  } catch {
    throw new Error(`The zip is not a complete server export: ${fileName} is not valid JSON.`);
  }
}

function buildExportManifest(slug: string, meta: ServerMeta, files: string[]): ServerExportManifest {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    slug,
    keychainSlug: meta.keychainSlug ?? slug,
    exportedAt: new Date().toISOString(),
    files,
    server: {
      packageName: meta.packageName,
      displayName: meta.displayName,
      description: meta.description,
      brief: meta.brief,
      provider: meta.provider,
      providerLabel: meta.providerLabel,
      model: meta.model,
      tools: meta.tools,
      secretName: meta.secretName,
      spec: meta.spec,
      ...(meta.newTools && meta.newTools.length > 0 ? { newTools: meta.newTools } : {}),
    },
  };
}

function writeBinaryAtomic(file: string, data: Uint8Array): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The temp file may not have been written.
    }
    throw error;
  }
}

/**
 * Writes one portable export zip next to the server folder (`serversDir/<slug>-export.zip`).
 * It contains the server source, manifest, tools, tests and docs. Build output, dependencies,
 * Anvil state and secret files are left out. Saved key values are never written into the zip.
 */
export function exportServer(slug: string, dir: string, meta: ServerMeta): ServerExportResult {
  if (!fs.existsSync(path.join(dir, "dist", "server.js"))) {
    throw new Error("This server is not built yet. Rebuild it first.");
  }
  const secretValues: string[] = [];
  for (const name of serverSecretNames(dir, meta)) {
    const value = readSavedServerKey(meta.keychainSlug ?? slug, name);
    if (value && value.length >= 4) secretValues.push(value);
  }

  const entries: Record<string, Uint8Array> = {};
  const files: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (EXPORT_SKIP_DIRS.has(entry.name)) continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        if (skipExportFile(entry.name)) continue;
        const data = new Uint8Array(fs.readFileSync(abs));
        for (const value of secretValues) {
          if (Buffer.from(data).includes(Buffer.from(value, "utf8"))) {
            throw new Error(`Export stopped: a saved key was found in ${rel}. Remove the key from the project before export.`);
          }
        }
        entries[rel] = data;
        files.push(rel);
      }
    }
  };
  walk(dir, "");

  const manifest = buildExportManifest(slug, meta, files);
  entries[EXPORT_MARKER] = encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
  const data = zipSync(entries, { level: 6 });
  const fileName = `${slug}-export.zip`;
  const exportPath = path.join(serversDir(), fileName);
  try {
    writeBinaryAtomic(exportPath, data);
  } catch (error) {
    throw new Error(`Could not write the export zip: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { slug, fileName, exportPath, bytes: data.length, fileCount: files.length };
}

interface ParsedExport {
  marker: ServerExportManifest;
  files: Map<string, Uint8Array>;
  packageName: string;
  packageDescription: string;
}

function parseExportZip(buffer: Uint8Array): ParsedExport {
  if (!buffer || buffer.length === 0) throw new Error("Pick an Anvil export zip to import.");
  if (buffer.length > MAX_IMPORT_BYTES) throw new Error("The zip is too large to be an Anvil server export.");
  let raw: Record<string, Uint8Array>;
  try {
    raw = unzipSync(buffer);
  } catch {
    throw new Error("The file is not a valid zip. Pick an Anvil server export zip.");
  }
  const rawKeys = Object.keys(raw).filter((key) => !key.endsWith("/"));
  if (rawKeys.length === 0) throw new Error("The zip is empty. Pick an Anvil server export zip.");
  if (rawKeys.length > MAX_IMPORT_FILES) throw new Error("The zip has too many files to be an Anvil server export.");

  const all = new Map<string, Uint8Array>();
  let total = 0;
  for (const key of rawKeys) {
    if (key.includes("\\") || key.includes("\0") || key.startsWith("/") || /^[A-Za-z]:/.test(key)) {
      throw new Error("The zip contains an unsafe file path.");
    }
    const segments = key.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new Error("The zip contains an unsafe file path.");
    }
    const data = raw[key];
    if (!data) continue;
    total += data.length;
    if (total > MAX_IMPORT_BYTES) throw new Error("The zip is too large to be an Anvil server export.");
    all.set(key, data);
  }

  let prefix = "";
  if (!all.has(EXPORT_MARKER)) {
    const firstSegments = new Set([...all.keys()].map((key) => key.split("/")[0]));
    const wrappers = [...firstSegments].filter((first) => all.has(`${first}/${EXPORT_MARKER}`));
    if (wrappers.length === 1 && [...all.keys()].every((key) => key.startsWith(`${wrappers[0]}/`))) {
      prefix = `${wrappers[0]}/`;
    }
  }
  const files = new Map<string, Uint8Array>();
  for (const [key, data] of all) {
    const rel = prefix ? key.slice(prefix.length) : key;
    if (rel) files.set(rel, data);
  }
  if (!files.has(EXPORT_MARKER)) {
    throw new Error("The zip is not an Anvil server export: anvil-export.json is missing.");
  }

  const markerRaw = parseJsonFile(files.get(EXPORT_MARKER), EXPORT_MARKER);
  if (!markerRaw || typeof markerRaw !== "object" || Array.isArray(markerRaw)) {
    throw new Error("The zip is not an Anvil server export: anvil-export.json is not a valid export file.");
  }
  const candidate = markerRaw as Partial<ServerExportManifest>;
  if (candidate.format !== EXPORT_FORMAT) {
    throw new Error("The zip is not an Anvil server export: anvil-export.json has an unknown format.");
  }
  if (candidate.version !== EXPORT_VERSION) {
    throw new Error("The zip uses an export version Anvil does not support.");
  }
  if (typeof candidate.slug !== "string" || !SLUG_RE.test(candidate.slug)) {
    throw new Error("The export file does not name a valid server.");
  }
  const server = candidate.server;
  if (!server || typeof server !== "object" || Array.isArray(server)) {
    throw new Error("The zip is not a complete server export: server details are missing.");
  }
  if (typeof server.packageName !== "string" || !server.spec || typeof server.spec !== "object" || Array.isArray(server.spec)) {
    throw new Error("The zip is not a complete server export: server details are missing.");
  }
  const spec = server.spec as Partial<ServerMeta["spec"]>;
  if (
    !spec.api ||
    typeof spec.api.baseUrl !== "string" ||
    !spec.auth ||
    typeof spec.auth.secretName !== "string" ||
    !Array.isArray(spec.tools) ||
    !Array.isArray(server.tools)
  ) {
    throw new Error("The zip is not a complete server export: server details are damaged.");
  }
  const keychainSlug = typeof candidate.keychainSlug === "string" && SLUG_RE.test(candidate.keychainSlug) ? candidate.keychainSlug : candidate.slug;
  const marker: ServerExportManifest = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    slug: candidate.slug,
    keychainSlug,
    exportedAt: typeof candidate.exportedAt === "string" ? candidate.exportedAt : "",
    files: Array.isArray(candidate.files) ? candidate.files.filter((item): item is string => typeof item === "string") : [],
    server: {
      packageName: server.packageName,
      displayName: typeof server.displayName === "string" && server.displayName.trim() ? server.displayName : server.packageName,
      description: typeof server.description === "string" ? server.description : "",
      brief: typeof server.brief === "string" ? server.brief : "Imported server",
      provider: typeof server.provider === "string" ? server.provider : "imported",
      providerLabel: typeof server.providerLabel === "string" ? server.providerLabel : "Imported",
      model: typeof server.model === "string" ? server.model : "",
      tools: server.tools.filter((item): item is string => typeof item === "string"),
      secretName: typeof server.secretName === "string" ? server.secretName : spec.auth.secretName,
      spec: spec as ServerMeta["spec"],
      ...(Array.isArray(server.newTools) ? { newTools: server.newTools.filter((item): item is string => typeof item === "string") } : {}),
    },
  };

  for (const rel of files.keys()) {
    if (
      rel.startsWith("node_modules/") ||
      rel.startsWith("dist/") ||
      rel.startsWith(".git/") ||
      rel.startsWith(".anvil/") ||
      rel.startsWith("export/") ||
      rel === "secrets.json" ||
      rel === ".env" ||
      rel.startsWith(".env.") ||
      /\.(pem|key|p12|pfx)$/i.test(rel)
    ) {
      throw new Error("The zip contains build output or secret files. Export the server again from Anvil.");
    }
  }

  const manifest = parseJsonFile(files.get("server.json"), "server.json");
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("The zip has no valid server manifest (server.json).");
  }
  const serverManifest = manifest as { name?: unknown; packages?: unknown };
  if (typeof serverManifest.name !== "string" || !Array.isArray(serverManifest.packages) || serverManifest.packages.length === 0) {
    throw new Error("The zip has no valid server manifest (server.json).");
  }

  const pkgRaw = parseJsonFile(files.get("package.json"), "package.json");
  if (!pkgRaw || typeof pkgRaw !== "object" || Array.isArray(pkgRaw)) {
    throw new Error("The zip has no valid package manifest (package.json).");
  }
  const pkg = pkgRaw as { name?: unknown; version?: unknown; scripts?: unknown; dependencies?: unknown; description?: unknown };
  const scripts = pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts) ? (pkg.scripts as Record<string, unknown>) : {};
  if (
    typeof pkg.name !== "string" ||
    typeof pkg.version !== "string" ||
    typeof scripts.build !== "string" ||
    !pkg.dependencies ||
    typeof pkg.dependencies !== "object" ||
    Array.isArray(pkg.dependencies)
  ) {
    throw new Error("The zip has no valid package manifest (package.json).");
  }

  for (const required of ["src/server.ts", "src/registry.ts", "tsconfig.json"]) {
    if (!files.has(required)) throw new Error(`The zip is not a complete server export: ${required} is missing.`);
  }
  let toolFiles = 0;
  for (const rel of files.keys()) {
    if (/^src\/tools\/[^/]+\.ts$/.test(rel)) toolFiles += 1;
  }
  if (toolFiles === 0) throw new Error("The zip has no tools under src/tools.");

  return {
    marker,
    files,
    packageName: pkg.name,
    packageDescription: typeof pkg.description === "string" ? pkg.description : "",
  };
}

function freshImportSlug(desired: string): string {
  const root = serversDir();
  const base = (SLUG_RE.test(desired) ? desired : "imported-server").slice(0, 48).replace(/-+$/g, "") || "imported-server";
  const exists = (slug: string): boolean => {
    try {
      fs.lstatSync(path.join(root, slug));
      return true;
    } catch {
      return false;
    }
  };
  if (!exists(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const stem = base.slice(0, 48 - suffix.length).replace(/-+$/g, "") || "server";
    const candidate = `${stem}${suffix}`;
    if (!exists(candidate)) return candidate;
  }
  throw new Error("Could not find a free folder name for the imported server.");
}

function plainLastLine(output: string, fallback: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim())
    .filter((line) => line.length > 0);
  const picked = [...lines].reverse().find((line) => /error|err!|failed|cannot|not found|ENOENT|TS\d+/i.test(line)) ?? lines[lines.length - 1] ?? fallback;
  return picked.replace(/\s+/g, " ").slice(0, 240);
}

/**
 * Imports a zip written by exportServer. The archive is validated in memory first, so a bad
 * or unrelated zip creates nothing. A valid export is installed and built in a hidden temp
 * folder; only a server that builds and lists its tools is moved into the servers folder.
 */
export async function importServerZip(buffer: Uint8Array): Promise<ServerImportResult> {
  const parsed = parseExportZip(buffer);
  const { marker, files } = parsed;
  const started = Date.now();
  let stage: string | null = null;
  try {
    const home = ensureDir(anvilHome());
    const workDir = fs.mkdtempSync(path.join(home, ".anvil-import-"));
    stage = workDir;
    for (const [rel, data] of files) {
      if (rel === EXPORT_MARKER) continue;
      const target = path.resolve(workDir, rel);
      if (!target.startsWith(`${path.resolve(workDir)}${path.sep}`)) throw new Error("The zip contains an unsafe file path.");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }

    const installed = await installProject(workDir);
    if (installed.timedOut || installed.code !== 0) {
      throw new Error(`The imported server could not install its dependencies: ${plainLastLine(installed.output, "npm install failed")}.`);
    }
    const built = await buildProject(workDir);
    if (built.timedOut || built.code !== 0 || !fs.existsSync(path.join(workDir, "dist", "server.js"))) {
      throw new Error(`The imported server did not build: ${plainLastLine(built.output, "npm run build failed")}.`);
    }
    let liveTools: Array<{ name: string }>;
    try {
      liveTools = await listMcpTools(workDir, { timeoutMs: 45_000 });
    } catch (error) {
      throw new Error(`The imported server did not answer tools/list: ${plainLastLine(error instanceof Error ? error.message : String(error), "tools/list failed")}.`);
    }
    if (liveTools.length === 0) throw new Error("The imported server listed no tools.");

    const slug = freshImportSlug(marker.slug);
    const now = new Date().toISOString();
    const packageName = marker.server.packageName || parsed.packageName;
    const spec: ServerMeta["spec"] = { ...marker.server.spec, slug, packageName };
    const meta: ServerMeta = {
      slug,
      packageName,
      displayName: marker.server.displayName,
      description: marker.server.description || parsed.packageDescription,
      brief: marker.server.brief,
      status: "ready",
      provider: marker.server.provider,
      providerLabel: marker.server.providerLabel,
      model: marker.server.model,
      createdAt: now,
      lastBuildAt: now,
      durationMs: Date.now() - started,
      tools: liveTools.map((tool) => tool.name),
      tests: null,
      testsRanAt: null,
      buildAttempts: 1,
      security: { findings: [], scannedFiles: 0 },
      spec,
      files: listProjectFiles(workDir),
      secretName: marker.server.secretName || spec.auth.secretName || "",
      ...(marker.server.newTools && marker.server.newTools.length > 0 ? { newTools: marker.server.newTools } : {}),
      imported: true,
      importedAt: now,
      importedFrom: marker.slug,
      keychainSlug: marker.keychainSlug,
    };
    writeMeta(workDir, meta);

    ensureDir(serversDir());
    const targetDir = path.join(serversDir(), slug);
    try {
      fs.renameSync(workDir, targetDir);
      stage = null;
    } catch {
      try {
        fs.cpSync(workDir, targetDir, { recursive: true });
        fs.rmSync(workDir, { recursive: true, force: true });
        stage = null;
      } catch (error) {
        fs.rmSync(targetDir, { recursive: true, force: true });
        throw new Error(`Could not move the imported server into place: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { slug, importedFrom: marker.slug, meta };
  } catch (error) {
    if (stage) {
      try {
        fs.rmSync(stage, { recursive: true, force: true });
      } catch {
        // Best effort cleanup.
      }
    }
    if (error instanceof Error) throw error;
    throw new Error("The server could not be imported.");
  }
}
