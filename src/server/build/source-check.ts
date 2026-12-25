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

export interface HelperRepair {
  path: string;
  line: number;
  change: string;
}

export interface ToolSetIssue {
  file: string;
  line: number;
  column: number;
  message: string;
}

interface SourceScan {
  mask: string;
  templateExpressions: Array<{ start: number; end: number }>;
}

/** Blanks comments and string/template text while keeping string interpolation code and source length. */
function scanSource(source: string): SourceScan {
  const out = source.split("");
  const templateExpressions: Array<{ start: number; end: number }> = [];
  let i = 0;
  const blank = (from: number, to: number): void => {
    const end = Math.min(source.length, to);
    for (let k = Math.max(0, from); k < end; k += 1) {
      if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
    }
  };
  function scanTemplate(): void {
    out[i] = " ";
    i += 1;
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === "\\") {
        blank(i, i + 2);
        i = Math.min(source.length, i + 2);
        continue;
      }
      if (ch === "`") {
        out[i] = " ";
        i += 1;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        out[i] = " ";
        out[i + 1] = " ";
        i += 2;
        const start = i;
        scanCode(true);
        templateExpressions.push({ start, end: Math.max(start, i - 1) });
        continue;
      }
      if (ch !== "\n" && ch !== "\r") out[i] = " ";
      i += 1;
    }
  }
  function scanCode(stopAtBrace: boolean): void {
    let depth = 0;
    while (i < source.length) {
      const ch = source[i]!;
      if (stopAtBrace && ch === "{") {
        depth += 1;
        i += 1;
        continue;
      }
      if (stopAtBrace && ch === "}") {
        if (depth === 0) {
          out[i] = " ";
          i += 1;
          return;
        }
        depth -= 1;
        i += 1;
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        const start = i;
        i += 2;
        while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i += 1;
        blank(start, i);
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        const start = i;
        i += 2;
        while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
        i = Math.min(source.length, i + 2);
        blank(start, i);
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        const start = i;
        i += 1;
        while (i < source.length) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === quote) {
            i += 1;
            break;
          }
          if (source[i] === "\n" || source[i] === "\r") break;
          i += 1;
        }
        blank(start, i);
        continue;
      }
      if (ch === "`") {
        scanTemplate();
        continue;
      }
      i += 1;
    }
  }
  scanCode(false);
  return { mask: out.join(""), templateExpressions };
}

const STRING_FILE_PROPERTIES = new Set([
  "length",
  "trim",
  "trimStart",
  "trimEnd",
  "split",
  "slice",
  "substring",
  "substr",
  "toLowerCase",
  "toUpperCase",
  "startsWith",
  "endsWith",
  "includes",
  "indexOf",
  "lastIndexOf",
  "replace",
  "replaceAll",
  "match",
  "matchAll",
  "search",
  "charAt",
  "charCodeAt",
  "codePointAt",
  "padStart",
  "padEnd",
  "repeat",
  "localeCompare",
  "normalize",
  "concat",
  "at",
]);
const STRING_SINKS = new Set(["JSON.parse", "String", "Buffer.from", "encodeURIComponent", "decodeURIComponent", "parseInt", "parseFloat"]);
const OBJECT_FILE_PROPERTIES = new Set(["path", "content", "truncated"]);
const HELPER_RESULT_SHAPE = "'{ path: string; content: string; truncated: boolean; }'";

interface CallSite {
  name: string;
  start: number;
  open: number;
  close: number;
  args: Array<{ start: number; end: number }>;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMatchingParen(mask: string, open: number): number {
  let depth = 0;
  for (let i = open; i < mask.length; i += 1) {
    if (mask[i] === "(") depth += 1;
    else if (mask[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return mask.length - 1;
}

function splitArguments(mask: string, open: number, close: number): Array<{ start: number; end: number }> {
  const args: Array<{ start: number; end: number }> = [];
  let start = open + 1;
  let depth = 0;
  const pushSpan = (from: number, to: number): void => {
    let a = from;
    let b = to;
    while (a < b && /\s/.test(mask[a]!)) a += 1;
    while (b > a && /\s/.test(mask[b - 1]!)) b -= 1;
    if (a < b) args.push({ start: a, end: b });
  };
  for (let i = open + 1; i < close; i += 1) {
    const ch = mask[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      pushSpan(start, i);
      start = i + 1;
    }
  }
  pushSpan(start, close);
  return args;
}

function findCalls(mask: string): CallSite[] {
  const calls: CallSite[] = [];
  const skip = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof"]);
  const re = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(mask)) !== null) {
    const name = match[1]!;
    if (skip.has(name)) continue;
    const open = match.index + match[0].length - 1;
    const close = findMatchingParen(mask, open);
    if (close <= open) continue;
    calls.push({ name, start: match.index, open, close, args: splitArguments(mask, open, close) });
  }
  return calls;
}

function containingCallArg(calls: CallSite[], pos: number): { call: CallSite; argIndex: number } | undefined {
  let best: { call: CallSite; argIndex: number } | undefined;
  for (const call of calls) {
    if (pos <= call.open || pos >= call.close) continue;
    const argIndex = call.args.findIndex((arg) => pos >= arg.start && pos < arg.end);
    if (argIndex < 0) continue;
    if (!best || call.close - call.open < best.call.close - best.call.open) best = { call, argIndex };
  }
  return best;
}

function stripDefault(param: string): string {
  let depth = 0;
  for (let i = 0; i < param.length; i += 1) {
    const ch = param[i]!;
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth = Math.max(0, depth - 1);
    else if (ch === "=" && depth === 0) return param.slice(0, i);
  }
  return param;
}

function stringParamIndexes(paramsText: string): Set<number> {
  const indexes = new Set<number>();
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < paramsText.length; i += 1) {
    const ch = paramsText[i]!;
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(paramsText.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(paramsText.slice(start));
  parts.forEach((part, index) => {
    const cleaned = stripDefault(part).trim().replace(/^\.\.\./, "");
    const match = /^[A-Za-z_$][\w$]*\s*\??\s*:\s*([\s\S]+)$/.exec(cleaned);
    if (!match) return;
    const type = match[1]!.replace(/\s+/g, " ").trim();
    if (/\bstring\b/.test(type) && !/\b(?:any|unknown)\b/.test(type)) indexes.add(index);
  });
  return indexes;
}

function localStringFunctions(source: string, mask: string): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  const add = (name: string, params: string): void => {
    const indexes = stringParamIndexes(params);
    if (indexes.size > 0) map.set(name, indexes);
  };
  const fnRe = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(mask)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = findMatchingParen(mask, open);
    if (close > open) add(match[1]!, source.slice(open + 1, close));
  }
  const arrowRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g;
  while ((match = arrowRe.exec(mask)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = findMatchingParen(mask, open);
    if (close <= open) continue;
    const tail = mask.slice(close + 1, close + 120);
    if (!/^\s*(?::[^=]+)?=>/.test(tail)) continue;
    add(match[1]!, source.slice(open + 1, close));
  }
  return map;
}

function localFileHelperNames(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']\.\.\/local\.js["']/g)) {
    for (const part of match[1]!.split(",")) {
      const bits = part.trim().split(/\s+as\s+/);
      if (bits[0]?.trim() === "readLocalFile") names.add((bits[1] ?? "readLocalFile").trim());
    }
  }
  if (names.size === 0) names.add("readLocalFile");
  return [...names].filter(Boolean);
}

function lineColumnAt(source: string, pos: number): { line: number; column: number } {
  const before = source.slice(0, pos);
  const line = before.split(/\r?\n/).length;
  const lastNewline = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r"));
  return { line, column: pos - lastNewline };
}

interface HelperFixEdit {
  start: number;
  end: number;
  line: number;
  change: string;
}

interface AliasInfo {
  name: string;
  declaredString: boolean;
  declStart: number;
  initEnd: number;
}

function analyzeHelperUsage(rel: string, source: string): { fixes: HelperFixEdit[]; issues: ToolSetIssue[] } {
  const { mask, templateExpressions } = scanSource(source);
  const calls = findCalls(mask);
  const localStrings = localStringFunctions(source, mask);
  const helperNames = localFileHelperNames(source);
  const helperRe = new RegExp(`\\b(?:${helperNames.map(escapeRegex).join("|")})\\s*\\(`, "g");
  const fixes: HelperFixEdit[] = [];
  const issues: ToolSetIssue[] = [];
  const fixedAt = new Set<number>();
  const issueKeys = new Set<string>();
  const addFix = (pos: number, change: string): void => {
    if (fixedAt.has(pos)) return;
    fixedAt.add(pos);
    fixes.push({ start: pos, end: pos, line: lineColumnAt(source, pos).line, change });
  };
  const addIssue = (pos: number, message: string): void => {
    const { line, column } = lineColumnAt(source, pos);
    const key = `${line}:${column}:${message}`;
    if (issueKeys.has(key)) return;
    issueKeys.add(key);
    issues.push({ file: rel, line, column, message });
  };
  const postfixAfter = (end: number): { prop: string; dot: number } | undefined => {
    let j = end;
    while (j < mask.length && (mask[j] === " " || mask[j] === "\t")) j += 1;
    if (mask[j] !== ".") return undefined;
    const dot = j;
    j += 1;
    while (j < mask.length && (mask[j] === " " || mask[j] === "\t")) j += 1;
    const match = /^[A-Za-z_$][\w$]*/.exec(mask.slice(j));
    if (!match) return undefined;
    return { prop: match[0], dot };
  };
  const inTemplate = (pos: number): boolean => templateExpressions.some((range) => pos >= range.start && pos < range.end);
  const missingContentIssue = "error TS2345: Argument of type " + HELPER_RESULT_SHAPE + " is not assignable to parameter of type 'string'.";
  const propertyIssue = (prop: string): string =>
    `error TS2339: Property '${prop}' does not exist on type ${HELPER_RESULT_SHAPE}. Did you mean 'content'?`;

  let match: RegExpExecArray | null;
  while ((match = helperRe.exec(mask)) !== null) {
    const callStart = match.index;
    const open = match.index + match[0].length - 1;
    const close = findMatchingParen(mask, open);
    if (close <= open) continue;
    const exprEnd = close + 1;
    const post = postfixAfter(exprEnd);
    if (post && OBJECT_FILE_PROPERTIES.has(post.prop)) continue;
    if (post && STRING_FILE_PROPERTIES.has(post.prop)) {
      addFix(exprEnd, `added .content before .${post.prop}`);
      addIssue(callStart, propertyIssue(post.prop));
      continue;
    }
    const argCtx = containingCallArg(calls, callStart);
    if (argCtx && STRING_SINKS.has(argCtx.call.name) && argCtx.argIndex === 0) {
      addFix(exprEnd, `added .content for ${argCtx.call.name}() argument`);
      addIssue(callStart, missingContentIssue);
      continue;
    }
    if (argCtx && localStrings.get(argCtx.call.name)?.has(argCtx.argIndex)) {
      addIssue(callStart, missingContentIssue);
      continue;
    }
    if (inTemplate(callStart)) {
      addFix(exprEnd, "added .content in template literal");
      addIssue(callStart, missingContentIssue);
    }
  }

  const aliases: AliasInfo[] = [];
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$<>[\]| .]*?))?\s*=\s*/g;
  let decl: RegExpExecArray | null;
  while ((decl = declRe.exec(mask)) !== null) {
    const name = decl[1]!;
    let p = decl.index + decl[0].length;
    while (p < mask.length && /\s/.test(mask[p]!)) p += 1;
    let helper: string | undefined;
    for (const helperName of helperNames) {
      if (!mask.startsWith(helperName, p)) continue;
      const afterName = mask.slice(p + helperName.length);
      if (/^\s*\(/.test(afterName)) {
        helper = helperName;
        break;
      }
    }
    if (!helper) continue;
    const spacesAfterName = mask.slice(p + helper.length).match(/^\s*/)?.[0].length ?? 0;
    const open = p + helper.length + spacesAfterName;
    const close = findMatchingParen(mask, open);
    if (close <= open) continue;
    const initEnd = close + 1;
    if (postfixAfter(initEnd)) continue;
    aliases.push({
      name,
      declaredString: /\bstring\b/.test(decl[2] ?? ""),
      declStart: decl.index,
      initEnd,
    });
  }

  for (const alias of aliases) {
    if (alias.declaredString) {
      addFix(alias.initEnd, `added .content to ${alias.name} (declared as string)`);
      addIssue(alias.declStart, missingContentIssue);
      continue;
    }
    const useRe = new RegExp(`\\b${escapeRegex(alias.name)}\\b`, "g");
    let use: RegExpExecArray | null;
    while ((use = useRe.exec(mask)) !== null) {
      const pos = use.index;
      if (pos < alias.initEnd) continue;
      const charBefore = pos > 0 ? mask[pos - 1] : "";
      if (charBefore === ".") continue;
      const useEnd = pos + alias.name.length;
      const post = postfixAfter(useEnd);
      if (post && OBJECT_FILE_PROPERTIES.has(post.prop)) continue;
      if (post && STRING_FILE_PROPERTIES.has(post.prop)) {
        addFix(useEnd, `added .content to ${alias.name} before .${post.prop}`);
        addIssue(pos, propertyIssue(post.prop));
        continue;
      }
      const argCtx = containingCallArg(calls, pos);
      if (argCtx && STRING_SINKS.has(argCtx.call.name) && argCtx.argIndex === 0) {
        addFix(useEnd, `added .content to ${alias.name} for ${argCtx.call.name}() argument`);
        addIssue(pos, missingContentIssue);
        continue;
      }
      if (argCtx && localStrings.get(argCtx.call.name)?.has(argCtx.argIndex)) {
        addIssue(pos, missingContentIssue);
        continue;
      }
      if (inTemplate(pos)) {
        addFix(useEnd, `added .content to ${alias.name} in template literal`);
        addIssue(pos, missingContentIssue);
        continue;
      }
      let before = pos - 1;
      while (before >= 0 && /\s/.test(mask[before]!)) before -= 1;
      let after = useEnd;
      while (after < mask.length && /\s/.test(mask[after]!)) after += 1;
      if ((mask[before] === "+" && mask[before - 1] !== "+") || (mask[after] === "+" && mask[after + 1] !== "+")) {
        addFix(useEnd, `added .content to ${alias.name} for string concatenation`);
        addIssue(pos, missingContentIssue);
      }
    }
  }

  return { fixes, issues };
}

/**
 * Scans every generated tool file for known readLocalFile helper misuse and applies the
 * direct fixes Anvil knows from the scaffold shape (missing .content) without a model call.
 */
export function repairHelperMisuse(projectDir: string): HelperRepair[] {
  const repairs: HelperRepair[] = [];
  const toolsDir = path.join(projectDir, "src", "tools");
  let names: string[] = [];
  try {
    names = fs.readdirSync(toolsDir).filter((name) => name.endsWith(".ts")).sort();
  } catch {
    return repairs;
  }
  for (const name of names) {
    const rel = `src/tools/${name}`;
    const abs = path.join(projectDir, rel);
    let source: string;
    try {
      source = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const analysis = analyzeHelperUsage(rel, source);
    if (analysis.fixes.length === 0) continue;
    let updated = source;
    const applied = new Set<number>();
    for (const fix of [...analysis.fixes].sort((a, b) => b.start - a.start)) {
      if (applied.has(fix.start)) continue;
      applied.add(fix.start);
      updated = `${updated.slice(0, fix.start)}.content${updated.slice(fix.start)}`;
      repairs.push({ path: rel, line: fix.line, change: fix.change });
    }
    if (updated !== source) fs.writeFileSync(abs, updated, "utf8");
  }
  return repairs;
}

/**
 * Set-wide compile-shaped check over all generated tool files. It reads every file as
 * one set against the scaffold's real helper shapes, so helper misuse that needs a model
 * edit (for example an indirect readLocalFile value passed to a string helper) is caught
 * before the first verification run.
 */
export function checkGeneratedToolSet(projectDir: string): ToolSetIssue[] {
  const issues: ToolSetIssue[] = [];
  const toolsDir = path.join(projectDir, "src", "tools");
  let names: string[] = [];
  try {
    names = fs.readdirSync(toolsDir).filter((name) => name.endsWith(".ts")).sort();
  } catch {
    return issues;
  }
  for (const name of names) {
    const rel = `src/tools/${name}`;
    let source: string;
    try {
      source = fs.readFileSync(path.join(projectDir, rel), "utf8");
    } catch {
      continue;
    }
    issues.push(...analyzeHelperUsage(rel, source).issues);
  }
  return issues;
}

export function formatToolSetIssues(issues: ToolSetIssue[]): string {
  return issues.map((issue) => `${issue.file}(${issue.line},${issue.column}): ${issue.message}`).join("\n");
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
  options: { repeated: boolean; attempts: number; emptyFix?: boolean },
): string {
  const missing = parseMissingFile(feedback, projectDir);
  if (options.repeated) {
    if (missing) {
      return `The build stopped because the same error happened again. The file ${missing} is missing from the project. The project folder is ${projectDir}. Open the folder to fix that file, then press Build again.`;
    }
    return `The build stopped because the same error happened again. The project folder is ${projectDir}. Open the folder to see the error, then press Build again.`;
  }
  if (options.emptyFix) {
    const missingLine = missing ? ` The file ${missing} is missing from the project.` : "";
    return `The build stopped because the model did not change any file after reading the files and retrying the fix with the exact error.${missingLine} The project folder is ${projectDir}. Open it to see the error, then press Build again.`;
  }
  if (missing) {
    return `The build could not finish because the file ${missing} is missing from the project. The project folder is ${projectDir}. Open the folder to fix that file, then press Build again.`;
  }
  return `The build could not finish verification after ${options.attempts} attempts. The project folder is ${projectDir}. Open it to see the full error, then press Build again.`;
}
