import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ServerMeta } from "./projects.js";

export interface AddToolFileChange {
  path: string;
  /** Empty when `created` is true: the file did not exist before this change. */
  before: string;
  after: string;
  /** True when this change added a new file. */
  created?: boolean;
}

export interface AddToolLogEntry {
  id: string;
  at: string;
  slug: string;
  action: "add-tool";
  tool: string;
  file: string;
  fromVersion: string;
  toVersion: string;
  files: AddToolFileChange[];
  test: { line: string; responseText: string; untrusted: boolean };
  undone: boolean;
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Environment passed to the generated server: saved API key plus optional API overrides. */
export function addToolEnv(meta: ServerMeta): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["API_BASE_URL", "API_RETRIES", "API_RETRY_BASE_DELAY_MS"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  for (const name of [meta.secretName, meta.spec?.auth?.secretName]) {
    if (name && process.env[name]) env[name] = process.env[name] as string;
  }
  return env;
}

/** Reads the test call arguments (exampleInput) from the staged server's own registry. */
export async function addToolExampleInputs(projectDir: string): Promise<Map<string, Record<string, unknown>>> {
  const registry = path.join(projectDir, "dist", "registry.js");
  if (!fs.existsSync(registry)) throw new Error("This server is not built yet: dist/server.js is missing.");
  type RegistryModule = { tools?: Array<{ name?: unknown; exampleInput?: unknown }> };
  let imported: RegistryModule;
  try {
    imported = (await import(`${pathToFileURL(registry).href}?add-tool=${Date.now()}`)) as RegistryModule;
  } catch (error) {
    throw new Error(`Could not load the server's own test calls: ${error instanceof Error ? error.message : String(error)}`);
  }
  const entries = new Map<string, Record<string, unknown>>();
  for (const tool of imported.tools ?? []) {
    if (typeof tool?.name !== "string" || tool.name.length === 0) continue;
    const input = tool.exampleInput;
    entries.set(tool.name, input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {});
  }
  return entries;
}

export function addToolVersion(projectDir: string): string {
  const raw = readText(path.join(projectDir, "package.json"));
  if (!raw) throw new Error("The server package.json is missing.");
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(raw) as { version?: unknown };
  } catch {
    throw new Error("The server package.json is not valid JSON.");
  }
  if (typeof parsed.version !== "string" || !/^\d+\.\d+\.\d+/.test(parsed.version)) {
    throw new Error("The server version in package.json is not a semantic version.");
  }
  return parsed.version;
}

export function bumpAddToolPatch(version: string): string {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error("The server version in package.json is not a semantic version.");
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

export function addToolVersionChanges(projectDir: string, before: string, after: string): AddToolFileChange[] {
  const changes: AddToolFileChange[] = [];
  const push = (rel: string, next: string): void => {
    const file = path.join(projectDir, rel);
    const current = readText(file);
    if (current === undefined || current === next) return;
    changes.push({ path: rel, before: current, after: next });
  };

  const pkgRaw = readText(path.join(projectDir, "package.json"));
  if (!pkgRaw) throw new Error("The server package.json is missing.");
  const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
  if (pkg.version !== before) throw new Error(`The server version in package.json is not ${before}.`);
  pkg.version = after;
  push("package.json", `${JSON.stringify(pkg, null, 2)}\n`);

  const manifestRaw = readText(path.join(projectDir, "server.json"));
  if (manifestRaw) {
    try {
      const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
      if (manifest.version === before) manifest.version = after;
      if (Array.isArray(manifest.packages)) {
        for (const item of manifest.packages) {
          if (item && typeof item === "object" && (item as Record<string, unknown>).version === before) {
            (item as Record<string, unknown>).version = after;
          }
        }
      }
      push("server.json", `${JSON.stringify(manifest, null, 2)}\n`);
    } catch {
      // Leave an unreadable manifest as it is.
    }
  }

  const serverTs = readText(path.join(projectDir, "src", "server.ts"));
  if (serverTs) {
    const next = serverTs.replace(/(export\s+const\s+SERVER_VERSION\s*=\s*["'])[^"']+(["'])/, `$1${after}$2`);
    if (next !== serverTs) push("src/server.ts", next);
  }

  const lockRaw = readText(path.join(projectDir, "package-lock.json"));
  if (lockRaw) {
    try {
      const lock = JSON.parse(lockRaw) as Record<string, unknown>;
      let changed = false;
      if (lock.version === before) {
        lock.version = after;
        changed = true;
      }
      const packages = lock.packages;
      if (packages && typeof packages === "object" && !Array.isArray(packages)) {
        const root = (packages as Record<string, unknown>)[""];
        if (root && typeof root === "object" && (root as Record<string, unknown>).version === before) {
          (root as Record<string, unknown>).version = after;
          changed = true;
        }
      }
      if (changed) push("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);
    } catch {
      // Leave an unreadable lockfile as it is.
    }
  }
  return changes;
}
