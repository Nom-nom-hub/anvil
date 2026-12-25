import fs from "node:fs";
import path from "node:path";
import { runCommand, type RunResult } from "./run.js";

export type { RunResult } from "./run.js";

export const TEST_RESULTS_FILE = ".anvil-test-results.json";

/** Generous limits for the child commands of the build loop. Slow machines and big installs get time to finish. */
export const BUILD_TIMEOUTS = {
  installMs: 900_000,
  buildMs: 300_000,
  testMs: 300_000,
} as const;

export interface SuiteResult {
  key: string;
  name: string;
  passed: number;
  failed: number;
  total: number;
  failures: string[];
}

export interface TestSummary {
  passed: number;
  failed: number;
  total: number;
  ok: boolean;
  suites: SuiteResult[];
}

const SUITE_ORDER = ["contract", "snapshot", "errors", "security", "other"] as const;
const SUITE_NAMES: Record<string, string> = {
  contract: "Contract tests",
  snapshot: "Snapshot tests",
  errors: "Error handling",
  security: "Security tests",
  other: "Other tests",
};

interface VitestAssertion {
  ancestorTitles?: string[];
  title?: string;
  fullName?: string;
  status?: string;
  failureMessages?: string[];
}

interface VitestFile {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestAssertion[];
}

interface VitestReport {
  success?: boolean;
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  testResults?: VitestFile[];
}

function suiteKey(file: VitestFile, assertion?: VitestAssertion): string {
  const fromFile = (file.name ?? "").split(/[\\/]/).pop() ?? "";
  for (const key of ["contract", "snapshot", "errors", "security"]) {
    if (fromFile.startsWith(`${key}.`) || (assertion?.ancestorTitles ?? []).some((title) => title.toLowerCase().includes(key))) return key;
  }
  return "other";
}

function cleanFailure(messages: string[] | undefined): string {
  const first = (messages ?? [])[0] ?? "";
  return first
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .slice(0, 6)
    .join(" ")
    .slice(0, 500);
}

/** Parses the real vitest JSON report. Returns null when the run produced no report. */
export function parseVitestJson(file: string): TestSummary | null {
  let report: VitestReport;
  try {
    report = JSON.parse(fs.readFileSync(file, "utf8")) as VitestReport;
  } catch {
    return null;
  }
  if (!report || !Array.isArray(report.testResults)) return null;

  const suites = new Map<string, SuiteResult>();
  const ensure = (key: string): SuiteResult => {
    let suite = suites.get(key);
    if (!suite) {
      suite = { key, name: SUITE_NAMES[key] ?? SUITE_NAMES.other, passed: 0, failed: 0, total: 0, failures: [] };
      suites.set(key, suite);
    }
    return suite;
  };

  for (const file of report.testResults) {
    const assertions = file.assertionResults ?? [];
    if (assertions.length === 0 && file.status === "failed") {
      const suite = ensure(suiteKey(file));
      suite.failed += 1;
      suite.total += 1;
      suite.failures.push(`${path.basename(file.name ?? "test file")} failed to load: ${cleanFailure([file.message ?? ""])}`);
      continue;
    }
    for (const assertion of assertions) {
      const suite = ensure(suiteKey(file, assertion));
      suite.total += 1;
      if (assertion.status === "passed") suite.passed += 1;
      else {
        suite.failed += 1;
        suite.failures.push(`${assertion.fullName ?? assertion.title ?? "test"}: ${cleanFailure(assertion.failureMessages)}`);
      }
    }
  }

  const ordered = SUITE_ORDER.filter((key) => suites.has(key)).map((key) => suites.get(key)!);
  const passed = ordered.reduce((sum, suite) => sum + suite.passed, 0);
  const failed = ordered.reduce((sum, suite) => sum + suite.failed, 0);
  const total = passed + failed;
  return { passed, failed, total, ok: failed === 0 && total > 0 && report.success !== false, suites: ordered };
}

export async function installProject(projectDir: string, onLine?: (line: string) => void): Promise<RunResult> {
  return runCommand("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: projectDir, timeoutMs: BUILD_TIMEOUTS.installMs, onLine });
}

export async function buildProject(projectDir: string, onLine?: (line: string) => void): Promise<RunResult> {
  return runCommand("npm", ["run", "build"], { cwd: projectDir, timeoutMs: BUILD_TIMEOUTS.buildMs, onLine });
}

export async function runProjectTests(projectDir: string, onLine?: (line: string) => void): Promise<{ result: RunResult; tests: TestSummary | null }> {
  const resultsPath = path.join(projectDir, TEST_RESULTS_FILE);
  try {
    fs.rmSync(resultsPath, { force: true });
  } catch {
    // Nothing to remove.
  }
  const result = await runCommand("npm", ["test", "--", "--reporter=json", `--outputFile=${TEST_RESULTS_FILE}`], {
    cwd: projectDir,
    timeoutMs: BUILD_TIMEOUTS.testMs,
    onLine,
  });
  return { result, tests: parseVitestJson(resultsPath) };
}

/** Builds a compact failure report for the model from real test results and output. */
export function summarizeFailures(tests: TestSummary | null, output: string): string {
  const lines: string[] = [];
  if (tests) {
    for (const suite of tests.suites) {
      for (const failure of suite.failures) lines.push(`- [${suite.name}] ${failure}`);
    }
  }
  const tail = output
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-40)
    .join("\n");
  return `${lines.join("\n")}\n\n--- command output (tail) ---\n${tail}`.slice(0, 8000);
}
