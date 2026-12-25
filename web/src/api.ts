export type ProviderId = "ollama-local" | "ollama-cloud" | "anthropic" | "openai" | "openrouter";

export interface ProviderDef {
  id: ProviderId;
  label: string;
  short: string;
  description: string;
  defaultBaseUrl: string;
  requiresKey: boolean;
  keyLabel: string;
  modelPlaceholder: string;
}

export interface LastTest {
  ok: boolean;
  latencyMs: number;
  detail: string;
  at: string;
  provider: ProviderId;
  model: string;
}

export interface PublicConfig {
  configured: boolean;
  provider: ProviderId | null;
  label: string | null;
  baseUrl: string | null;
  model: string | null;
  hasKey: boolean;
  requiresKey: boolean;
  keyStorage: "keychain" | "local-file";
  lastTest: LastTest | null;
  providers: ProviderDef[];
}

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

export interface Finding {
  severity: "high" | "medium" | "low";
  file: string;
  message: string;
}

export interface ServerSpec {
  slug: string;
  displayName: string;
  description: string;
  packageName: string;
  api: { name: string; baseUrl: string; docsUrl?: string };
  auth: { secretName: string; header: string; scheme: "Bearer" | "raw" };
  tools: Array<{ name: string; title?: string; description: string; kind: "read" | "write" | "destructive"; timeoutMs?: number; retries?: number }>;
}

export interface ServerMeta {
  slug: string;
  packageName: string;
  displayName: string;
  description: string;
  brief: string;
  status: "ready" | "needs_review" | "failed";
  provider: string;
  providerLabel: string;
  model: string;
  createdAt: string;
  lastBuildAt: string;
  durationMs: number;
  tools: string[];
  tests: TestSummary | null;
  testsRanAt: string | null;
  buildAttempts: number;
  security: { findings: Finding[]; scannedFiles: number };
  spec: ServerSpec;
  files: string[];
  secretName: string;
  newTools?: string[];
  imported?: boolean;
  importedAt?: string;
  importedFrom?: string;
  keychainSlug?: string;
  lastError?: string;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | null;
  annotations: Record<string, unknown>;
}

export interface ReleaseCheck {
  label: string;
  ok: boolean;
}

export interface PackageData {
  connect: { claude: unknown; cursor: unknown; vscode: unknown; note: string };
  checks: ReleaseCheck[];
  tools: McpTool[] | null;
  npmTarball: string | null;
  dockerAvailable: boolean;
}

export interface InspectOutcome {
  ok: boolean;
  isError: boolean;
  text: string;
  json?: unknown;
  structuredContent?: Record<string, unknown>;
  durationMs: number;
  calledAt: string;
  untrusted?: boolean;
}

export type UseTarget = "claude" | "cursor" | "vscode";
export type UseStatus = "created" | "written" | "missing-folder" | "parse-error";

export interface ServerUseEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface UseResult {
  target: UseTarget;
  label: string;
  configPath: string | null;
  entry: ServerUseEntry;
  snippet: { mcpServers: Record<string, ServerUseEntry> };
  entryText: string;
  status: UseStatus;
  message: string;
  backupPath: string | null;
  restartNote: string;
  envKeys: string[];
  missingKeys: string[];
  secretLine: string | null;
  missingLine: string | null;
}

export interface ServerExportResult {
  slug: string;
  fileName: string;
  exportPath: string;
  bytes: number;
  fileCount: number;
}

export interface ServerImportResult {
  slug: string;
  importedFrom: string;
  meta: ServerMeta;
}

export type ServerTestToolStatus = "passed" | "failed" | "needs-key" | "needs-input";

export interface ServerTestToolResult {
  name: string;
  status: ServerTestToolStatus;
  line: string;
  reason: string;
  durationMs: number;
  inputSource: "example" | "schema" | null;
  input: Record<string, unknown> | null;
  missingKey?: string;
  missingInput?: string[];
  schemaFit?: "fits" | "mismatch" | "missing" | null;
}

export interface ServerTestResult {
  slug: string;
  status: "passed" | "failed";
  summary: string;
  total: number;
  answered: number;
  passed: number;
  failed: number;
  needsKey: number;
  needsInput: number;
  handshake: "ok" | "failed" | "timeout";
  timedOut: boolean;
  failureLine: string | null;
  tools: ServerTestToolResult[];
  command: { command: string; args: string[]; cwd: string };
  env: Record<string, string>;
  envKeys: string[];
  missingKeys: string[];
  detailsText: string;
  durationMs: number;
}

export type StepKey = "spec" | "implementation" | "tests" | "security" | "docs";
export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped";

export interface BuildStepState {
  key: StepKey;
  label: string;
  status: StepStatus;
  startedAt?: number;
  endedAt?: number;
}

export interface BuildMetrics {
  tools: number;
  testsPassed: number;
  testsTotal: number;
  securityFindings: number;
  attempts: number;
}

export type LogLevel = "info" | "accent" | "ok" | "warn" | "error" | "dim";

export interface LogEntry {
  level: LogLevel;
  text: string;
  at: number;
  durationMs: number;
}

export type ActivityKind = "phase" | "model" | "write" | "tool" | "command" | "attempt" | "result" | "info" | "error";

export interface ActivityEntry {
  seq: number;
  at: number;
  kind: ActivityKind;
  status?: "run" | "ok" | "fail";
  title: string;
  text: string;
  detail?: string;
  callId?: string;
  durationMs: number;
  untrusted?: boolean;
}

/** One line in the live build feed: either a structured activity or a log line. */
export interface FeedItem {
  seq: number;
  at: number;
  kind: ActivityKind | "log";
  level?: LogLevel;
  status?: "run" | "ok" | "fail";
  title: string;
  text: string;
  detail?: string;
  callId?: string;
  durationMs: number;
  untrusted?: boolean;
}

export interface HealToolResult {
  tool: string;
  ok: boolean;
  shapeChange: boolean;
  changedField?: string;
  kind?: "request" | "response" | "endpoint" | "auth";
  status?: number;
  code?: string;
  line: string;
  responseText: string;
  args: Record<string, unknown>;
  untrusted: boolean;
  checkedAt: string;
}

export interface PendingHealSummary {
  tool: string;
  file: string;
  beforeVersion: string;
  afterVersion: string;
  testLine: string;
  testResponseText: string;
  untrusted: boolean;
  createdAt: string;
}

export interface SavedHealFix {
  id: string;
  at: string;
  tool: string;
  file: string;
  fromVersion: string;
  toVersion: string;
  logFile: string;
  undone: boolean;
  undoneAt?: string;
}

export interface HealLastFix {
  tool: string;
  ok: boolean;
  line: string;
  testLine?: string;
  responseText?: string;
  untrusted?: boolean;
  at: string;
}

export interface HealState {
  slug: string;
  checkedAt: string | null;
  passed: boolean;
  tools: HealToolResult[];
  pending: PendingHealSummary | null;
  lastFix: HealLastFix | null;
  saved: SavedHealFix[];
}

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

export interface BuildView {
  id: string;
  slug: string | null;
  status: "running" | "ready" | "needs_review" | "failed";
  brief: string;
  providerLabel: string;
  model: string;
  steps: BuildStepState[];
  metrics: BuildMetrics;
  logs: LogEntry[];
  activity: ActivityEntry[];
  error: string | null;
  startedAt: number;
  endedAt: number | null;
  files: string[];
}

export type BuildEvent =
  | { seq: number; type: "log"; level: LogLevel; text: string; at: number; durationMs: number }
  | { seq: number; type: "step"; step: BuildStepState }
  | { seq: number; type: "metrics"; metrics: BuildMetrics }
  | { seq: number; type: "activity"; entry: ActivityEntry }
  | { seq: number; type: "done"; status: "ready" | "needs_review" | "failed"; slug: string; error?: string };

async function parseApiResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  if (!response.ok) {
    const message = data && typeof data === "object" && "error" in data ? String((data as { error?: unknown }).error) : `Request failed (${response.status})`;
    throw new Error(message);
  }
  return data as T;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
  });
  return parseApiResponse<T>(response);
}

export async function postZip<T>(path: string, body: ArrayBuffer): Promise<T> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/zip" }, body });
  return parseApiResponse<T>(response);
}

export function post<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: "POST", body: JSON.stringify(body) });
}

export function del<T>(path: string): Promise<T> {
  return api<T>(path, { method: "DELETE" });
}

export function timeAgo(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "–";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days}d ago`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "–";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}
