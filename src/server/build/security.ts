import fs from "node:fs";
import path from "node:path";
import type { ServerSpec } from "./spec.js";

export interface Finding {
  severity: "high" | "medium" | "low";
  file: string;
  message: string;
}

export interface SecurityReport {
  findings: Finding[];
  scannedFiles: number;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "export", ".anvil", "coverage", "test"]);

const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "Stripe-style secret key", pattern: /sk_(?:live|test)_[A-Za-z0-9]{8,}/ },
  { name: "GitHub token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "GitHub fine-grained token", pattern: /github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "AWS access key", pattern: /AKIA[0-9A-Z]{16}/ },
  { name: "private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "Slack token", pattern: /xox[abprs]-[A-Za-z0-9-]{10,}/ },
];

function walk(dir: string, prefix: string, includeDist: boolean, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === "dist") {
        if (includeDist) walk(path.join(dir, entry.name), rel, includeDist, out);
        continue;
      }
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), rel, includeDist, out);
    } else if (entry.isFile()) {
      if (entry.name === "package-lock.json" || entry.name === ".anvil-test-results.json" || entry.name.endsWith(".tgz")) continue;
      if (/\.(ts|js|mjs|cjs|json|md|yml|yaml|txt|dockerfile)$/i.test(entry.name) || entry.name === "Dockerfile") out.push(rel);
    }
  }
}

/**
 * Real static review of the generated project:
 * 1. secret-shaped strings in source, docs, config and build output,
 * 2. forbidden APIs in tool files (direct fetch, env access, shell, eval),
 * 3. required structure (strict schemas, defineTool, one file per spec tool).
 */
export function scanProject(projectDir: string, spec: ServerSpec): SecurityReport {
  const findings: Finding[] = [];
  const files: string[] = [];
  walk(projectDir, "", true, files);

  for (const rel of files) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(projectDir, rel), "utf8");
    } catch {
      continue;
    }
    const inDist = rel.startsWith("dist/");
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (pattern.test(text)) {
        findings.push({
          severity: "high",
          file: rel,
          message: `${name} found in ${inDist ? "build output" : "the project"}. Secrets must come from the keychain or environment.`,
        });
      }
    }

    if (rel.startsWith("src/tools/") && rel.endsWith(".ts")) {
      if (/\bfetch\s*\(/.test(text)) findings.push({ severity: "high", file: rel, message: "Tool file calls fetch directly. Use ctx.request instead." });
      if (/process\.env/.test(text)) findings.push({ severity: "high", file: rel, message: "Tool file reads process.env. Secrets must go through ctx.request({ secret })." });
      if (/child_process|execSync|exec\s*\(|\beval\s*\(|new Function/.test(text)) findings.push({ severity: "high", file: rel, message: "Tool file uses a shell or dynamic code execution." });
      if (/from\s+["'](?:node:|axios|got|node-fetch)/.test(text)) findings.push({ severity: "high", file: rel, message: "Tool file imports a network or node module. Tool files may import only zod and ../tool.js." });
      if (!/z\.strictObject\s*\(/.test(text)) findings.push({ severity: "high", file: rel, message: "Tool file does not declare a strict zod object schema." });
      if (!/const\s+outputSchema\s*=\s*z\.strictObject\s*\(/.test(text) || !/\boutputSchema\s*[,:]/.test(text)) {
        findings.push({ severity: "high", file: rel, message: "Tool file does not declare a strict zod output schema." });
      }
      if (/\bz\.(?:any|unknown)\s*\(|\.passthrough\s*\(/.test(text)) {
        findings.push({ severity: "high", file: rel, message: "Tool file uses loose typing in a schema." });
      }
      if (!/defineTool\s*\(/.test(text)) findings.push({ severity: "high", file: rel, message: "Tool file does not use defineTool." });
    } else if (rel.startsWith("src/") && rel.endsWith(".ts")) {
      if (/\beval\s*\(|new Function|child_process/.test(text)) findings.push({ severity: "high", file: rel, message: "Source file uses dynamic code execution or a shell." });
    }
  }

  for (const tool of spec.tools) {
    const rel = `src/tools/${tool.name}.ts`;
    if (!fs.existsSync(path.join(projectDir, rel))) {
      findings.push({ severity: "high", file: rel, message: `Tool ${tool.name} from the spec has no implementation file.` });
    }
  }

  return { findings, scannedFiles: files.length };
}
