import fs from "node:fs";
import path from "node:path";
import { Entry } from "@napi-rs/keyring";
import {
  ADD_TOOL_SYSTEM_PROMPT,
  addToRegistry,
  buildAddToolPrompt,
  buildAddToolRetryPrompt,
  cleanReason,
  collectContext,
  existingToolNames,
  parseCandidate,
  toolNeedsKey,
  type Candidate,
} from "./add-tool-prompt.js";
import {
  addToolEnv,
  addToolExampleInputs,
  addToolVersion,
  addToolVersionChanges,
  bumpAddToolPatch,
  type AddToolFileChange,
  type AddToolLogEntry,
} from "./add-tool-files.js";
import { runCommand } from "./build/run.js";
import { buildProject } from "./build/verify.js";
import { callMcpTool, listMcpTools } from "./mcp.js";
import { requireProvider } from "./model-config.js";
import { anvilHome, readJson, writeFileAtomic } from "./paths.js";
import { getServer, listProjectFiles, writeMeta, type ServerMeta } from "./projects.js";
import type { ChatMessage, Provider } from "./providers/types.js";
import { guardUntrusted } from "./untrusted.js";

export interface PendingAddTool {
  tool: string;
  title: string;
  description: string;
  file: string;
  beforeVersion: string;
  afterVersion: string;
  line: string;
  callLine: string;
  needsKey: boolean;
  missingKey?: string;
  responseText?: string;
  untrusted: boolean;
  createdAt: string;
}

export interface AddToolLast {
  ok: boolean;
  tool?: string;
  line: string;
  callLine?: string;
  missingKey?: string;
  untrusted?: boolean;
  at: string;
}

export interface SavedAddedTool {
  id: string;
  at: string;
  tool: string;
  file: string;
  fromVersion: string;
  toVersion: string;
  logFile: string;
}

export interface AddToolState {
  slug: string;
  pending: PendingAddTool | null;
  last: AddToolLast | null;
  added: string[];
  saved: SavedAddedTool[];
}

interface PendingInternal extends PendingAddTool {
  kind: "read" | "write" | "destructive";
  testLine: string;
  candidate: string;
  registryBefore: string;
  registryAfter: string;
}

interface StoredAddState {
  slug: string;
  last: AddToolLast | null;
  added: string[];
  saved: SavedAddedTool[];
}

const pendingAdds = new Map<string, PendingInternal>();
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
/** Up to three real model retries after the first unusable reply. */
export const ADD_TOOL_MAX_RETRIES = 3;

function addStatePath(slug: string): string {
  return path.join(anvilHome(), "heals", slug, "add-tool.json");
}

function readStored(slug: string): StoredAddState {
  if (!SLUG_RE.test(slug)) throw new Error("Invalid server name.");
  const raw = readJson<Partial<StoredAddState>>(addStatePath(slug), {});
  return {
    slug,
    last: raw.last ?? null,
    added: Array.isArray(raw.added) ? raw.added.filter((item): item is string => typeof item === "string") : [],
    saved: Array.isArray(raw.saved) ? raw.saved : [],
  };
}

function persist(state: AddToolState): void {
  const stored: StoredAddState = {
    slug: state.slug,
    last: state.last,
    added: state.added,
    saved: state.saved,
  };
  writeFileAtomic(addStatePath(state.slug), JSON.stringify(stored, null, 2));
}

function publicPending(pending: PendingInternal | undefined): PendingAddTool | null {
  if (!pending) return null;
  return {
    tool: pending.tool,
    title: pending.title,
    description: pending.description,
    file: pending.file,
    beforeVersion: pending.beforeVersion,
    afterVersion: pending.afterVersion,
    line: pending.line,
    callLine: pending.callLine,
    needsKey: pending.needsKey,
    ...(pending.missingKey ? { missingKey: pending.missingKey } : {}),
    ...(pending.responseText !== undefined ? { responseText: pending.responseText } : {}),
    untrusted: pending.untrusted,
    createdAt: pending.createdAt,
  };
}

export function getAddToolState(slug: string): AddToolState {
  const stored = readStored(slug);
  return { ...stored, pending: publicPending(pendingAdds.get(slug)) };
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function copyTree(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function prepareStage(projectDir: string, stageDir: string): void {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  copyTree(path.join(projectDir, "src"), path.join(stageDir, "src"));
  for (const file of ["package.json", "tsconfig.json"]) {
    const source = path.join(projectDir, file);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(stageDir, file));
  }
}

async function compileStage(projectDir: string, stageDir: string): Promise<{ ok: boolean; reason: string }> {
  const tsc = path.join(projectDir, "node_modules", "typescript", "bin", "tsc");
  if (!fs.existsSync(tsc)) return { ok: false, reason: "TypeScript is not installed for this server. Rebuild it first" };
  const command = process.platform === "win32" && /\s/.test(process.execPath) ? `"${process.execPath}"` : process.execPath;
  const result = await runCommand(command, [tsc, "-p", path.join(stageDir, "tsconfig.json")], { cwd: stageDir, timeoutMs: 120_000 });
  if (!result.timedOut && result.code === 0 && fs.existsSync(path.join(stageDir, "dist", "server.js"))) {
    return { ok: true, reason: "" };
  }
  const lines = result.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const first = lines.find((line) => /error TS\d+/.test(line)) ?? lines[lines.length - 1] ?? `exit ${result.code}`;
  return { ok: false, reason: cleanReason(first, 260) || `exit ${result.code}` };
}

function secretSaved(slug: string, name: string): boolean {
  if (!name || name === "LOCAL_NO_KEY") return false;
  const fromEnv = process.env[name];
  if (fromEnv && fromEnv.trim().length > 0) return true;
  try {
    const value = new Entry(`anvil.${slug}`, name).getPassword();
    return Boolean(value && value.trim().length > 0);
  } catch {
    return false;
  }
}

function failState(slug: string, line: string, extra: { tool?: string; callLine?: string; missingKey?: string; untrusted?: boolean } = {}): AddToolState {
  const stored = readStored(slug);
  const state: AddToolState = {
    ...stored,
    pending: null,
    last: {
      ok: false,
      ...(extra.tool ? { tool: extra.tool } : {}),
      line,
      ...(extra.callLine ? { callLine: extra.callLine } : {}),
      ...(extra.missingKey ? { missingKey: extra.missingKey } : {}),
      ...(extra.untrusted ? { untrusted: true } : {}),
      at: new Date().toISOString(),
    },
  };
  pendingAdds.delete(slug);
  persist(state);
  return state;
}

/**
 * Asks the model for one new tool file, builds and checks it in a hidden staging
 * folder, and keeps the live server untouched until Save.
 */
export async function addTool(slug: string, sentenceInput: string, override?: { provider: Provider; model: string }): Promise<AddToolState> {
  const sentence = (sentenceInput ?? "").trim();
  if (sentence.length < 8) throw new Error("Describe the new tool in one sentence first.");
  const { dir, meta } = getServer(slug);
  if (!fs.existsSync(path.join(dir, "dist", "server.js"))) throw new Error("This server is not built yet. Rebuild it first.");
  if (!fs.existsSync(path.join(dir, "node_modules", "typescript", "bin", "tsc"))) throw new Error("Dependencies are not installed for this server. Rebuild it first.");
  const state = getAddToolState(slug);
  pendingAdds.delete(slug);

  const existing = existingToolNames(dir, meta);
  const registryBefore = readText(path.join(dir, "src", "registry.ts"));
  if (registryBefore === undefined) throw new Error("The server tool registry is missing. Rebuild it first.");
  const beforeVersion = addToolVersion(dir);
  const afterVersion = bumpAddToolPatch(beforeVersion);
  const secretName = meta.secretName || meta.spec?.auth?.secretName || "";

  const bundle = override ?? requireProvider();
  const messages: ChatMessage[] = [
    { role: "system", content: ADD_TOOL_SYSTEM_PROMPT },
    { role: "user", content: buildAddToolPrompt(meta, sentence, collectContext(dir, existing)) },
  ];
  let candidate: Candidate | null = null;
  let lastReply = "";
  let lastReason = "";
  let failed = false;

  for (let retry = 0; retry <= ADD_TOOL_MAX_RETRIES; retry += 1) {
    let response;
    try {
      response = await bundle.provider.chat({
        model: bundle.model,
        messages: [...messages],
        maxTokens: 8000,
        temperature: 0.1,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failState(slug, `The model call failed while writing the new tool: ${cleanReason(message)}. The old files were kept.`);
    }
    lastReply = response.content ?? "";
    const parsed = parseCandidate(lastReply, existing);
    if (parsed.ok) {
      candidate = parsed.value;
      break;
    }
    lastReason = parsed.reason;
    if (retry === ADD_TOOL_MAX_RETRIES) {
      failed = true;
      break;
    }
    // Each retry is a real model call: the failed reply is quoted back with the parse error.
    messages.push({ role: "assistant", content: lastReply.trim().length > 0 ? lastReply : "(empty reply)" });
    messages.push({ role: "user", content: buildAddToolRetryPrompt(parsed.reason, lastReply) });
  }

  if (failed || !candidate) {
    const sent = lastReply.trim().length === 0 ? "(an empty reply)" : `"${cleanReason(lastReply, 500)}"`;
    return failState(
      slug,
      `The model did not return a usable new tool file after ${ADD_TOOL_MAX_RETRIES} retries: ${lastReason}. The model sent back: ${sent}. The old files were kept.`,
    );
  }
  const toolRel = `src/tools/${candidate.name}.ts`;
  const registryAfter = addToRegistry(registryBefore, candidate.name);
  if (!registryAfter) {
    return failState(slug, "The tool registry could not be updated for the new tool. The old files were kept.", { tool: candidate.name });
  }

  const stageDir = path.join(dir, ".anvil", "add-tool-stage");
  try {
    prepareStage(dir, stageDir);
    fs.writeFileSync(path.join(stageDir, toolRel), candidate.source, "utf8");
    fs.writeFileSync(path.join(stageDir, "src", "registry.ts"), registryAfter, "utf8");

    const compiled = await compileStage(dir, stageDir);
    if (!compiled.ok) {
      return failState(slug, `The new tool did not compile: ${compiled.reason}. The old files were kept.`, { tool: candidate.name });
    }

    let stagedTools: Array<{ name: string }>;
    try {
      stagedTools = await listMcpTools(stageDir, { env: addToolEnv(meta), timeoutMs: 45_000 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failState(slug, `The tool list failed: ${cleanReason(message)}. The old files were kept.`, { tool: candidate.name });
    }
    if (!stagedTools.some((tool) => tool.name === candidate.name)) {
      return failState(slug, `The tool list did not show the new tool ${candidate.name}. The old files were kept.`, { tool: candidate.name });
    }

    const needsKey = toolNeedsKey(candidate.source, secretName);
    let callLine: string;
    let testLine = `The new tool "${candidate.name}" is listed. Press Save tool to add it to the server.`;
    let responseText: string | undefined;
    let untrusted = false;
    let missingKey: string | undefined;

    if (needsKey) {
      if (!secretSaved(slug, secretName)) {
        missingKey = secretName;
        callLine = `The tool needs the key ${secretName}, and it is not saved. The tool was still kept.`;
        testLine = `The new tool "${candidate.name}" is listed, but it needs a key that is not saved. Press Save tool to keep it.`;
      } else {
        callLine = `The tool uses the key ${secretName}, and it is already saved.`;
      }
    } else {
      let outcome: Awaited<ReturnType<typeof callMcpTool>>;
      try {
        const examples = await addToolExampleInputs(stageDir);
        const args = examples.get(candidate.name) ?? {};
        outcome = await callMcpTool(stageDir, candidate.name, args, { env: addToolEnv(meta), timeoutMs: 45_000 });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failState(slug, `The new tool failed its first call: ${cleanReason(message)}. The old files were kept.`, { tool: candidate.name });
      }
      const guard = guardUntrusted(outcome.text, `first call ${candidate.name}`);
      untrusted = guard.untrusted;
      responseText = outcome.text.slice(0, 4000);
      if (!outcome.ok || outcome.isError) {
        return failState(slug, `The new tool failed its first call: ${cleanReason(outcome.text || "the server returned an error")}. The old files were kept.`, {
          tool: candidate.name,
          untrusted,
        });
      }
      callLine = "The new tool ran once and returned a result.";
      testLine = `The new tool "${candidate.name}" is listed and answered its first call. Press Save tool to add it to the server.`;
    }

    const createdAt = new Date().toISOString();
    const line = `The new tool "${candidate.name}" passed the build and the tool list.`;
    const internal: PendingInternal = {
      tool: candidate.name,
      title: candidate.title,
      description: candidate.description,
      kind: candidate.kind,
      file: toolRel,
      beforeVersion,
      afterVersion,
      line,
      callLine,
      testLine,
      needsKey,
      ...(missingKey ? { missingKey } : {}),
      ...(responseText !== undefined ? { responseText } : {}),
      untrusted,
      createdAt,
      candidate: candidate.source,
      registryBefore,
      registryAfter,
    };
    pendingAdds.set(slug, internal);
    const nextState: AddToolState = {
      ...readStored(slug),
      pending: publicPending(internal),
      last: {
        ok: true,
        tool: candidate.name,
        line,
        callLine,
        ...(missingKey ? { missingKey } : {}),
        ...(untrusted ? { untrusted: true } : {}),
        at: createdAt,
      },
    };
    persist(nextState);
    return nextState;
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

/** Writes the tested new tool, registry and version bump, rebuilds, and logs before/after like a fix. */
export async function saveAddedTool(slug: string): Promise<AddToolState> {
  const { dir } = getServer(slug);
  const state = getAddToolState(slug);
  const pending = pendingAdds.get(slug);
  if (!pending) throw new Error("No tested tool is waiting to be saved. Press Add a tool first.");
  const toolFile = path.join(dir, pending.file);
  const clearPending = (): void => {
    pendingAdds.delete(slug);
    persist({ ...state, pending: null });
  };
  if (fs.existsSync(toolFile)) {
    clearPending();
    throw new Error(`${pending.file} already exists. The old files were kept.`);
  }
  if (readText(path.join(dir, "src", "registry.ts")) !== pending.registryBefore) {
    clearPending();
    throw new Error("The tool registry changed after the new tool was tested. The old files were kept.");
  }
  const currentVersion = addToolVersion(dir);
  if (currentVersion !== pending.beforeVersion) {
    clearPending();
    throw new Error("The server version changed after the new tool was tested. The old files were kept.");
  }
  const afterVersion = bumpAddToolPatch(currentVersion);
  const changes: AddToolFileChange[] = [
    { path: pending.file, before: "", after: pending.candidate, created: true },
    { path: "src/registry.ts", before: pending.registryBefore, after: pending.registryAfter },
    ...addToolVersionChanges(dir, currentVersion, afterVersion),
  ];

  for (const change of changes) {
    const file = path.join(dir, change.path);
    if (change.created) fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, change.after);
  }
  const build = await buildProject(dir);
  if (build.timedOut || build.code !== 0) {
    for (const change of [...changes].reverse()) {
      const file = path.join(dir, change.path);
      if (change.created) fs.rmSync(file, { force: true });
      else writeFileAtomic(file, change.before);
    }
    await buildProject(dir).catch(() => undefined);
    const lines = build.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const first = lines.find((line) => /error TS\d+/.test(line)) ?? lines[lines.length - 1] ?? `exit ${build.code}`;
    const line = build.timedOut
      ? "The new tool did not build in time. The old files were kept."
      : `The new tool did not build: ${cleanReason(first)}. The old files were kept.`;
    pendingAdds.delete(slug);
    const failedState: AddToolState = {
      ...state,
      pending: null,
      last: { ok: false, tool: pending.tool, line, at: new Date().toISOString() },
    };
    persist(failedState);
    throw new Error(line);
  }

  const at = new Date().toISOString();
  const id = `${Date.now()}-add-${pending.tool}`;
  const logRel = `heals/${slug}/${id}.json`;
  const log: AddToolLogEntry = {
    id,
    at,
    slug,
    action: "add-tool",
    tool: pending.tool,
    file: pending.file,
    fromVersion: pending.beforeVersion,
    toVersion: afterVersion,
    files: changes,
    test: { line: pending.testLine, responseText: pending.responseText ?? "", untrusted: pending.untrusted },
    undone: false,
  };
  writeFileAtomic(path.join(anvilHome(), "heals", slug, `${id}.json`), JSON.stringify(log, null, 2));

  const { meta } = getServer(slug);
  if (!meta.tools.includes(pending.tool)) meta.tools = [...meta.tools, pending.tool];
  meta.spec = {
    ...meta.spec,
    tools: [
      ...meta.spec.tools,
      {
        name: pending.tool,
        title: pending.title,
        kind: pending.kind,
        description: pending.description,
        timeoutMs: 10_000,
        retries: pending.kind === "read" ? 2 : 0,
        inputs: [],
      },
    ],
  };
  meta.newTools = [...new Set([...(meta.newTools ?? []), pending.tool])];
  meta.files = listProjectFiles(dir);
  meta.lastBuildAt = at;
  writeMeta(dir, meta);

  const saved: SavedAddedTool = {
    id,
    at,
    tool: pending.tool,
    file: pending.file,
    fromVersion: pending.beforeVersion,
    toVersion: afterVersion,
    logFile: logRel,
  };
  const nextState: AddToolState = {
    ...state,
    pending: null,
    added: state.added.includes(pending.tool) ? state.added : [...state.added, pending.tool],
    saved: [...state.saved, saved],
    last: {
      ok: true,
      tool: pending.tool,
      line: `Added ${pending.tool}: version ${pending.beforeVersion} -> ${afterVersion}.`,
      callLine: pending.callLine,
      ...(pending.missingKey ? { missingKey: pending.missingKey } : {}),
      ...(pending.untrusted ? { untrusted: true } : {}),
      at,
    },
  };
  pendingAdds.delete(slug);
  persist(nextState);
  return nextState;
}
