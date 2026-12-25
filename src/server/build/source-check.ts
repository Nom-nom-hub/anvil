import fs from "node:fs";
import path from "node:path";
import type { ServerSpec, SpecTool } from "./spec.js";
import { stripAnsi } from "../stdio-transport.js";

export function toolRelPath(name: string): string {
  return `src/tools/${name}.ts`;
}

function posix(value: string): string {
  return value.replace(/\\/g, "/");
}

function normalizeName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
}

/** Tool names declared with `name: "..."` inside a file, in order. */
function declaredNames(content: string): string[] {
  const names: string[] = [];
  for (const match of content.matchAll(/\bname\s*:\s*["']([A-Za-z0-9_ -]+)["']/g)) {
    const value = match[1]!.trim();
    if (!names.includes(value)) names.push(value);
  }
  return names;
}

function declaresName(content: string, name: string): boolean {
  return new RegExp(`\\bname\\s*:\\s*["']${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(content);
}

/**
 * Picks the exact file path a tool write should land on. If the model drifts to a
 * different name or folder under src/, the declared tool name (or a normalized file
 * name) maps the content back to `src/tools/<name>.ts` without spending a retry.
 */
export function routeToolWrite(requestedRel: string, content: string, spec: ServerSpec, preferredRel?: string): string {
  const rel = posix(requestedRel).replace(/^\.\//, "").replace(/^\/+/, "");
  if (!rel.startsWith("src/tools/")) return rel;
  const specNames = new Set(spec.tools.map((tool) => tool.name));
  for (const declared of declaredNames(content)) {
    const direct = normalizeName(declared);
    if (specNames.has(declared)) return toolRelPath(declared);
    if (specNames.has(direct)) return toolRelPath(direct);
  }
  const withoutExt = rel.replace(/^src\/tools\//, "").replace(/\.(ts|tsx|js|mjs|cjs)$/i, "");
  const normalized = normalizeName(withoutExt);
  if (specNames.has(normalized)) return toolRelPath(normalized);
  if (preferredRel) return preferredRel;
  return rel;
}

/** Every .ts/.tsx file under src/, as project-relative forward-slash paths. */
function sourceFiles(projectDir: string): string[] {
  const root = path.join(projectDir, "src");
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile() && /\.(ts|tsx|mts|cts|js|mjs|cjs)$/i.test(entry.name)) out.push(`src/${rel}`);
    }
  };
  walk(root, "");
  return out;
}

function resolveCandidates(projectDir: string, importerRel: string, specifier: string): { candidates: string[]; expectedFile: string } {
  const importerAbs = path.join(projectDir, importerRel);
  const baseAbs = path.resolve(path.dirname(importerAbs), specifier);
  const baseRel = posix(path.relative(projectDir, baseAbs));
  const candidates: string[] = [];
  if (/\.(mjs|cjs|js|jsx)$/i.test(baseRel)) {
    const stem = baseRel.replace(/\.(mjs|cjs|js|jsx)$/i, "");
    if (/\.mjs$/i.test(baseRel)) candidates.push(`${stem}.mts`, `${stem}.ts`, baseRel);
    else if (/\.cjs$/i.test(baseRel)) candidates.push(`${stem}.cts`, `${stem}.ts`, baseRel);
    else candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, baseRel);
  } else if (/\.[a-z0-9]+$/i.test(baseRel)) {
    candidates.push(baseRel);
  } else {
    candidates.push(
      `${baseRel}.ts`,
      `${baseRel}.tsx`,
      `${baseRel}.mts`,
      `${baseRel}.cts`,
      `${baseRel}.js`,
      `${baseRel}.json`,
      `${baseRel}/index.ts`,
      `${baseRel}/index.tsx`,
      `${baseRel}/index.js`,
    );
  }
  return { candidates, expectedFile: candidates[0] ?? baseRel };
}

export interface MissingSourceImport {
  importer: string;
  line: number;
  column: number;
  specifier: string;
  expectedFile: string;
}

/** Checks every relative import under src/ against the files that really exist on disk. */
export function findMissingSourceImports(projectDir: string): MissingSourceImport[] {
  const missing: MissingSourceImport[] = [];
  const patterns = [
    /\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g,
    /\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
    /\bimport\s*["'](\.{1,2}\/[^"']+)["']/g,
    /\brequire\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
  ];
  for (const importer of sourceFiles(projectDir)) {
    let content: string;
    try {
      content = fs.readFileSync(path.join(projectDir, importer), "utf8");
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      const seen = new Set<string>();
      for (const pattern of patterns) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(line)) !== null) {
          const specifier = match[1]!;
          if (seen.has(specifier)) continue;
          seen.add(specifier);
          const { candidates, expectedFile } = resolveCandidates(projectDir, importer, specifier);
          const found = candidates.some((candidate) => {
            try {
              return fs.statSync(path.join(projectDir, candidate)).isFile();
            } catch {
              return false;
            }
          });
          if (!found) {
            const quoteAt = line.indexOf(specifier, match.index);
            missing.push({
              importer,
              line: index + 1,
              column: Math.max(1, quoteAt + 1),
              specifier,
              expectedFile,
            });
          }
        }
      }
    }
  }
  return missing;
}

/** Formats missing relative imports as TypeScript-style compiler errors with file and line. */
export function formatMissingImports(missing: MissingSourceImport[]): string {
  return missing
    .map((item) => `${item.importer}(${item.line},${item.column}): error TS2307: Cannot find module '${item.specifier}' or its corresponding type declarations.`)
    .join("\n");
}

export type ToolRepair =
  | { action: "rename"; from: string; to: string }
  | { action: "write"; to: string }
  | { action: "remove"; from: string };

function fallbackDescription(tool: SpecTool): string {
  const base = (tool.description || `${tool.title || tool.name} tool for this server.`).trim();
  if (base.length >= 80) return base;
  return `${base} This tool was generated from the server spec and returns a short confirmation.`;
}

function exampleValue(input: SpecTool["inputs"][number]): unknown {
  if (input.name === "confirm") return true;
  if (Array.isArray(input.enum) && input.enum.length > 0) return input.enum[0];
  if (input.type === "boolean") return true;
  if (input.type === "integer" || input.type === "number") return input.name === "limit" ? 2 : 1;
  if (input.name === "email") return "ada@example.com";
  return `sample_${input.name}`;
}

/** A valid, strict tool file built only from the spec, used when the model did not write the file. */
export function fallbackToolSource(spec: ServerSpec, tool: SpecTool): string {
  const fields = tool.inputs
    .map((input) => {
      let schema: string;
      if (input.name === "confirm") schema = "z.literal(true)";
      else if (input.type === "boolean") schema = "z.boolean()";
      else if (input.type === "integer") schema = "z.number().int()";
      else if (input.type === "number") schema = "z.number()";
      else if (Array.isArray(input.enum) && input.enum.length > 0) {
        const literals = input.enum.map((value) => `z.literal(${JSON.stringify(value)})`).join(", ");
        schema = literals.includes(", ") ? `z.union([${literals}])` : literals;
      } else schema = "z.string()";
      if (input.name !== "confirm" && !input.required) schema += ".optional()";
      const description = JSON.stringify(input.description ?? input.name);
      return `  ${input.name}: ${schema}.describe(${description}),`;
    })
    .join("\n");
  const example = Object.fromEntries(tool.inputs.map((input) => [input.name, exampleValue(input)]));
  const annotations =
    tool.kind === "read"
      ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
      : tool.kind === "write"
        ? { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
        : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const message = `${tool.title || tool.name} is ready.`;
  return `import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({
${fields}
});

const outputSchema = z.strictObject({
  ok: z.boolean(),
  message: z.string(),
});

export default defineTool({
  name: ${JSON.stringify(tool.name)},
  title: ${JSON.stringify(tool.title || tool.name)},
  description: ${JSON.stringify(fallbackDescription(tool))},
  inputSchema,
  outputSchema,
  exampleInput: ${JSON.stringify(example)},
  annotations: ${JSON.stringify(annotations)},
  timeoutMs: ${tool.timeoutMs},
  retries: ${tool.retries},
  async handler() {
    return { ok: true, message: ${JSON.stringify(message)} };
  },
});
`;
}

function isExpectedToolFile(rel: string, expected: Set<string>): boolean {
  return expected.has(rel);
}

/**
 * Repairs every tool file the registry needs without using a model retry:
 * renames a drifted file that declares the tool, or writes a valid fallback from
 * the spec when the file was never written. Leftover wrong-name files in src/tools
 * are removed so the folder holds one file per tool with the exact registry name.
 */
export function repairToolFiles(projectDir: string, spec: ServerSpec): ToolRepair[] {
  const repairs: ToolRepair[] = [];
  const expected = new Set(spec.tools.map((tool) => toolRelPath(tool.name)));
  const allFiles = sourceFiles(projectDir);
  const claimed = new Set<string>();

  const writeFile = (rel: string, content: string): void => {
    const target = path.join(projectDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  };

  for (const tool of spec.tools) {
    const targetRel = toolRelPath(tool.name);
    if (fs.existsSync(path.join(projectDir, targetRel))) continue;

    const candidates = allFiles.filter(
      (rel) =>
        !expected.has(rel) &&
        !claimed.has(rel) &&
        rel.startsWith("src/") &&
        /\.(ts|tsx|js|mjs|cjs)$/i.test(rel) &&
        !rel.endsWith(".test.ts") &&
        !rel.endsWith(".d.ts"),
    );
    let renamed = false;
    for (const candidate of candidates) {
      let content = "";
      try {
        content = fs.readFileSync(path.join(projectDir, candidate), "utf8");
      } catch {
        continue;
      }
      if (!declaresName(content, tool.name)) continue;
      const fromAbs = path.join(projectDir, candidate);
      const toAbs = path.join(projectDir, targetRel);
      fs.mkdirSync(path.dirname(toAbs), { recursive: true });
      try {
        fs.renameSync(fromAbs, toAbs);
      } catch {
        fs.copyFileSync(fromAbs, toAbs);
        fs.rmSync(fromAbs, { force: true });
      }
      repairs.push({ action: "rename", from: candidate, to: targetRel });
      claimed.add(targetRel);
      renamed = true;
      break;
    }
    if (!renamed) {
      writeFile(targetRel, fallbackToolSource(spec, tool));
      repairs.push({ action: "write", to: targetRel });
      claimed.add(targetRel);
    }
  }

  // Remove tool files that do not match any exact registry name (for example a
  // drifted filename without a recognisable tool name, or a stray .js copy).
  const toolsDir = path.join(projectDir, "src", "tools");
  const leftover = sourceFiles(projectDir).filter(
    (rel) => rel.startsWith("src/tools/") && !isExpectedToolFile(rel, expected) && /\.(ts|tsx|js|mjs|cjs)$/i.test(rel),
  );
  for (const rel of leftover) {
    try {
      fs.rmSync(path.join(projectDir, rel), { force: true });
      repairs.push({ action: "remove", from: rel });
    } catch {
      // Leave it for the hard gate / compiler if it cannot be removed.
    }
  }
  // Remove now-empty folders under src/tools.
  try {
    for (const entry of fs.readdirSync(toolsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const dir = path.join(toolsDir, entry.name);
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      }
    }
  } catch {
    // No tools folder yet.
  }
  return repairs;
}

/** Extracts the missing local file named by a compiler error or server crash, in project-relative form. */
export function parseMissingFile(feedback: string, projectDir: string): string | null {
  const clean = stripAnsi(feedback);
  const ts = /^(.+?)\((\d+),(\d+)\):\s*error TS\d+:.*Cannot find module ['"]([^'"]+)['"]/m.exec(clean);
  if (ts) {
    const importer = posix(ts[1]!.trim()).replace(/^\.\//, "");
    const specifier = ts[4]!;
    if (!specifier.startsWith(".")) return null;
    let resolved = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier));
    if (/\.js$/i.test(resolved)) resolved = resolved.replace(/\.js$/i, ".ts");
    else if (/\.mjs$/i.test(resolved)) resolved = resolved.replace(/\.mjs$/i, ".mts");
    else if (/\.cjs$/i.test(resolved)) resolved = resolved.replace(/\.cjs$/i, ".cts");
    else if (!/\.[a-z0-9]+$/i.test(resolved)) resolved += ".ts";
    return resolved;
  }
  const generic = /Cannot find module ['"]([^'"]+)['"]/.exec(clean);
  if (generic) {
    const specifier = generic[1]!;
    if (specifier.startsWith(".")) {
      let resolved = `src/${posix(path.posix.normalize(specifier))}`;
      if (/\.js$/i.test(resolved)) resolved = resolved.replace(/\.js$/i, ".ts");
      else if (!/\.[a-z0-9]+$/i.test(resolved)) resolved += ".ts";
      return resolved;
    }
    if (specifier.startsWith("src/")) return /\.js$/i.test(specifier) ? specifier.replace(/\.js$/i, ".ts") : specifier;
    return null;
  }
  void projectDir;
  return null;
}

/** Stable signature of a failure so the same error repeating twice is detected. */
export function failureSignature(feedback: string): string {
  const clean = stripAnsi(feedback);
  const tsLines = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /error TS\d+/.test(line))
    .map((line) => line.replace(/\(\d+,\d+\)/g, "").replace(/\s+/g, " "));
  if (tsLines.length > 0) return tsLines.slice(0, 8).join("\n").slice(0, 1200);
  const normalized = clean.replace(/\s+/g, " ").trim();
  const marker = normalized.indexOf("Server startup check failed");
  if (marker >= 0) return normalized.slice(marker).slice(0, 1200);
  const testLines = normalized.split(" - ").slice(0, 3);
  return testLines.join(" - ").slice(0, 1200);
}

/** Plain owner-facing failure text: names the missing file and the project folder. */
export function plainBuildFailureMessage(
  projectDir: string,
  feedback: string,
  options: { repeated: boolean; attempts: number },
): string {
  const missing = parseMissingFile(feedback, projectDir);
  if (options.repeated) {
    if (missing) {
      return `The build stopped because the same error happened again. The file ${missing} is missing from the project. The project folder is ${projectDir}. Open the folder to fix that file, then press Build again.`;
    }
    return `The build stopped because the same error happened again. The project folder is ${projectDir}. Open the folder to see the error, then press Build again.`;
  }
  if (missing) {
    return `The build could not finish because the file ${missing} is missing from the project. The project folder is ${projectDir}. Open the folder to fix that file, then press Build again.`;
  }
  return `The build could not finish verification after ${options.attempts} attempts. The project folder is ${projectDir}. Open it to see the full error, then press Build again.`;
}
