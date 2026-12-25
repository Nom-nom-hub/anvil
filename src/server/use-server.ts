import fs from "node:fs";
import path from "node:path";
import { Entry } from "@napi-rs/keyring";
import { builtEntry } from "./mcp.js";
import { writeFileAtomic } from "./paths.js";
import { readMeta, type ServerMeta } from "./projects.js";
import { getSecret } from "./secrets.js";

export type UseTarget = "claude" | "cursor" | "vscode";
export type UseStatus = "created" | "written" | "missing-folder" | "parse-error";

/** Shown in the panel and in the copy text in place of a saved key value. */
export const MASKED_SECRET = "********";

export interface ServerUseEntry {
  command: string;
  args: string[];
  /** Present when the server has saved keys. Real values go only into the config file. */
  env?: Record<string, string>;
}

export interface UseResult {
  target: UseTarget;
  label: string;
  configPath: string | null;
  /** The entry with masked key values. The real values are never sent to the screen. */
  entry: ServerUseEntry;
  snippet: { mcpServers: Record<string, ServerUseEntry> };
  /** The exact JSON shown in the panel and copied by "Copy config". Key values are masked. */
  entryText: string;
  status: UseStatus;
  message: string;
  backupPath: string | null;
  restartNote: string;
  /** Names of the saved keys whose real values were written into the config entry. */
  envKeys: string[];
  /** Required key names that are not saved. The entry is written without them. */
  missingKeys: string[];
  /** One plain line about the real keys written into the entry, or null when there is no saved key. */
  secretLine: string | null;
  /** One plain line that names the missing key, or null when every required key is saved. */
  missingLine: string | null;
}

interface TargetDef {
  label: string;
  envVar: "APPDATA" | "USERPROFILE";
  segments: string[];
  file: string;
}

const TARGETS: Record<UseTarget, TargetDef> = {
  claude: { label: "Claude Desktop", envVar: "APPDATA", segments: ["Claude"], file: "claude_desktop_config.json" },
  cursor: { label: "Cursor", envVar: "USERPROFILE", segments: [".cursor"], file: "mcp.json" },
  vscode: { label: "VS Code", envVar: "APPDATA", segments: ["Code", "User"], file: "mcp.json" },
};

export function isUseTarget(value: unknown): value is UseTarget {
  return value === "claude" || value === "cursor" || value === "vscode";
}

export function targetFolder(target: UseTarget, env: NodeJS.ProcessEnv = process.env): { label: string; folder: string | null; configPath: string | null } {
  const def = TARGETS[target];
  const base = env[def.envVar];
  if (!base || base.trim().length === 0) return { label: def.label, folder: null, configPath: null };
  const folder = path.join(path.resolve(base), ...def.segments);
  return { label: def.label, folder, configPath: path.join(folder, def.file) };
}

/** The entry written under mcpServers: the node command plus the real absolute launch script path. */
export function serverCommand(dir: string): ServerUseEntry {
  const entryPath = path.resolve(builtEntry(dir));
  if (!fs.existsSync(entryPath)) throw new Error("This server is not built yet. Rebuild it first.");
  return { command: "node", args: [entryPath] };
}

/**
 * The keys this server needs: the metadata names plus secret variables listed in
 * server.json (written by the scaffold for each keyed server).
 */
export function serverSecretNames(dir: string, meta?: ServerMeta | null): string[] {
  const names: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== "string") return;
    const name = value.trim();
    if (!name || name === "LOCAL_NO_KEY") return;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
    if (!names.includes(name)) names.push(name);
  };
  const localOnly = meta?.spec?.api?.baseUrl === "https://local.invalid";
  if (localOnly) return names;
  add(meta?.secretName);
  add(meta?.spec?.auth?.secretName);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "server.json"), "utf8")) as { packages?: unknown };
    if (Array.isArray(manifest.packages)) {
      for (const item of manifest.packages) {
        if (!item || typeof item !== "object") continue;
        const vars = (item as { environmentVariables?: unknown }).environmentVariables;
        if (!Array.isArray(vars)) continue;
        for (const entry of vars) {
          if (!entry || typeof entry !== "object") continue;
          const def = entry as { name?: unknown; isSecret?: unknown; isRequired?: unknown };
          if (def.isSecret === true || def.isRequired === true) add(def.name);
        }
      }
    }
  } catch {
    // No readable manifest: the metadata names above are still checked.
  }
  return names;
}

/**
 * Reads a saved server key from the store the generated server uses: the environment
 * first, then the OS keychain entry under service "anvil.<slug>", then Anvil's own
 * secret store. Returns undefined when no key is saved. Values are never logged.
 */
export function readSavedServerKey(serviceSlug: string, name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env[name];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  try {
    const value = new Entry(`anvil.${serviceSlug}`, name).getPassword();
    if (value && value.trim().length > 0) return value.trim();
  } catch {
    // No OS keychain on this machine or no key saved under this service.
  }
  try {
    const value = getSecret(name);
    if (value && value.trim().length > 0) return value.trim();
  } catch {
    // The local fallback store is unreadable: treat the key as not saved.
  }
  return undefined;
}

function backupPathFor(configPath: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const base = `${configPath}.backup-${stamp}`;
  let candidate = base;
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

export interface InstallOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  meta?: ServerMeta | null;
  /** Tests can supply the saved key store directly. Default reads the real store. */
  readSecret?: (name: string) => string | undefined;
}

/**
 * Writes the server entry into the target app's mcpServers config.
 * Saved keys go into the entry's env block as real values in the config file only.
 * The returned entry, snippet and copy text always show the key names with a masked value.
 * It backs up an existing file next to itself first, preserves every other server
 * and top-level key, never creates a missing app folder, and never rewrites a file
 * that cannot be parsed.
 */
export function installServerEntry(slug: string, dir: string, target: UseTarget, options: InstallOptions = {}): UseResult {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const { label, folder, configPath } = targetFolder(target, env);
  const command = serverCommand(dir);
  const meta = options.meta ?? readMeta(dir);
  const serviceSlug = meta?.keychainSlug ?? slug;
  const readSecret = options.readSecret ?? ((name: string) => readSavedServerKey(serviceSlug, name));
  const names = serverSecretNames(dir, meta);

  const saved: string[] = [];
  const missing: string[] = [];
  const realEnv: Record<string, string> = {};
  const maskedEnv: Record<string, string> = {};
  for (const name of names) {
    const value = readSecret(name);
    if (typeof value === "string" && value.trim().length > 0) {
      saved.push(name);
      realEnv[name] = value.trim();
      maskedEnv[name] = MASKED_SECRET;
    } else {
      missing.push(name);
    }
  }

  const actualEntry: ServerUseEntry = {
    command: command.command,
    args: command.args,
    ...(saved.length > 0 ? { env: realEnv } : {}),
  };
  const maskedEntry: ServerUseEntry = {
    command: command.command,
    args: command.args,
    ...(saved.length > 0 ? { env: maskedEnv } : {}),
  };
  const snippet: { mcpServers: Record<string, ServerUseEntry> } = { mcpServers: { [slug]: maskedEntry } };
  const actualSnippet: { mcpServers: Record<string, ServerUseEntry> } = { mcpServers: { [slug]: actualEntry } };
  const entryText = JSON.stringify(snippet, null, 2);
  const restartNote = `Restart ${label} to load this server.`;
  const result = (status: UseStatus, message: string, extra: { configPath?: string | null; backupPath?: string | null } = {}): UseResult => {
    const written = status === "created" || status === "written";
    const secretLine = saved.length === 0
      ? null
      : written
        ? saved.length === 1
          ? `The real key for ${saved[0]} is written into the entry.`
          : `The real keys for ${saved.join(", ")} are written into the entry.`
        : saved.length === 1
          ? `The real key for ${saved[0]} is not written because the config file was not changed.`
          : `The real keys for ${saved.join(", ")} are not written because the config file was not changed.`;
    const missingLine = missing.length === 0
      ? null
      : missing.length === 1
        ? `The required key ${missing[0]} is not saved. ${written ? "The entry was written without it." : "The entry does not include it."}`
        : `The required keys ${missing.join(", ")} are not saved. ${written ? "The entry was written without them." : "The entry does not include them."}`;
    return {
      target,
      label,
      configPath: extra.configPath ?? configPath,
      entry: maskedEntry,
      snippet,
      entryText,
      status,
      message,
      backupPath: extra.backupPath ?? null,
      restartNote,
      envKeys: saved,
      missingKeys: missing,
      secretLine,
      missingLine,
    };
  };

  if (!folder || !configPath) {
    return result("missing-folder", `${label} is not installed: its config folder was not found. Anvil did not create it.`);
  }
  let folderExists = false;
  try {
    folderExists = fs.statSync(folder).isDirectory();
  } catch {
    folderExists = false;
  }
  if (!folderExists) {
    return result("missing-folder", `${label} is not installed: ${folder} was not found. Anvil did not create it.`);
  }

  if (!fs.existsSync(configPath)) {
    try {
      writeFileAtomic(configPath, `${JSON.stringify(actualSnippet, null, 2)}\n`);
    } catch (error) {
      throw new Error(`Could not write ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return result("created", `Created ${configPath} with the server entry.`);
  }

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch {
    return result("parse-error", `Could not read ${configPath}. Anvil did not rewrite the file.`, { backupPath: null });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return result("parse-error", `${configPath} is not valid JSON. Anvil did not rewrite the file.`, { backupPath: null });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return result("parse-error", `${configPath} is not a JSON object. Anvil did not rewrite the file.`, { backupPath: null });
  }
  const root = parsed as Record<string, unknown>;
  const existingServers = root.mcpServers;
  if (existingServers !== undefined && (!existingServers || typeof existingServers !== "object" || Array.isArray(existingServers))) {
    return result("parse-error", `The "mcpServers" value in ${configPath} is not an object. Anvil did not rewrite the file.`, { backupPath: null });
  }
  const servers = existingServers && typeof existingServers === "object" ? (existingServers as Record<string, unknown>) : {};
  const merged = { ...root, mcpServers: { ...servers, [slug]: actualEntry } };
  const backupPath = backupPathFor(configPath, now);
  try {
    fs.copyFileSync(configPath, backupPath);
  } catch (error) {
    throw new Error(`Could not back up ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    writeFileAtomic(configPath, `${JSON.stringify(merged, null, 2)}\n`);
  } catch (error) {
    throw new Error(`Could not write ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return result("written", `Saved the server entry to ${configPath}.`, { backupPath });
}
