import fs from "node:fs";
import path from "node:path";
import { builtEntry } from "./mcp.js";
import { writeFileAtomic } from "./paths.js";

export type UseTarget = "claude" | "cursor" | "vscode";
export type UseStatus = "created" | "written" | "missing-folder" | "parse-error";

export interface ServerUseEntry {
  command: string;
  args: string[];
}

export interface UseResult {
  target: UseTarget;
  label: string;
  configPath: string | null;
  entry: ServerUseEntry;
  snippet: { mcpServers: Record<string, ServerUseEntry> };
  /** The exact JSON shown in the panel and copied by "Copy config". */
  entryText: string;
  status: UseStatus;
  message: string;
  backupPath: string | null;
  restartNote: string;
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
  const entryPath = path.resolve(buildEntry(dir));
  if (!fs.existsSync(entryPath)) throw new Error("This server is not built yet. Rebuild it first.");
  return { command: "node", args: [entryPath] };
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
}

/**
 * Writes the server entry into the target app's mcpServers config.
 * It backs up an existing file next to itself first, preserves every other server
 * and top-level key, never creates a missing app folder, and never rewrites a file
 * that cannot be parsed.
 */
export function installServerEntry(slug: string, dir: string, target: UseTarget, options: InstallOptions = {}): UseResult {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const { label, folder, configPath } = targetFolder(target, env);
  const entry = serverCommand(dir);
  const snippet: { mcpServers: Record<string, ServerUseEntry> } = { mcpServers: { [slug]: entry } };
  const entryText = JSON.stringify(snippet, null, 2);
  const restartNote = `Restart ${label} to load this server.`;
  const result = (status: UseStatus, message: string, extra: { configPath?: string | null; backupPath?: string | null } = {}): UseResult => ({
    target,
    label,
    configPath: extra.configPath ?? configPath,
    entry,
    snippet,
    entryText,
    status,
    message,
    backupPath: extra.backupPath ?? null,
    restartNote,
  });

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
      writeFileAtomic(configPath, `${JSON.stringify(snippet, null, 2)}\n`);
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
  const merged = { ...root, mcpServers: { ...servers, [slug]: entry } };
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
