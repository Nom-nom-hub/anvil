import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  annotations: Record<string, unknown>;
}

export interface McpCallOutcome {
  ok: boolean;
  isError: boolean;
  text: string;
  json: unknown;
  structuredContent?: Record<string, unknown>;
  durationMs: number;
}

export interface McpClientOptions {
  timeoutMs?: number;
  /** Extra environment variables for the spawned server. Used by tests to point it at a stub API. */
  env?: Record<string, string>;
}

export function builtEntry(projectDir: string): string {
  return path.join(projectDir, "dist", "server.js");
}

/**
 * Spawns the generated server over stdio with the official MCP client, runs one
 * operation and always shuts the child down. Nothing here is simulated.
 */
async function withClient<T>(projectDir: string, options: McpClientOptions, operation: (client: Client) => Promise<T>): Promise<T> {
  const entry = builtEntry(projectDir);
  if (!fs.existsSync(entry)) {
    throw new Error("This server is not built yet: dist/server.js is missing.");
  }
  const timeoutMs = options.timeoutMs ?? 60_000;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, "--stdio"],
    cwd: projectDir,
    env: { ...getDefaultEnvironment(), ...(options.env ?? {}) },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {
    // The generated server logs one readiness line to stderr. Keep it out of Anvil's output.
  });
  const client = new Client({ name: "anvil-inspector", version: "0.1.0" });
  let timer: NodeJS.Timeout | undefined;
  try {
    await client.connect(transport);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`The server did not answer within ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs);
    });
    return await Promise.race([operation(client), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
}

export async function listMcpTools(projectDir: string, options: McpClientOptions = {}): Promise<McpToolInfo[]> {
  return withClient(projectDir, options, async (client) => {
    const result = await client.listTools();
    return result.tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
      outputSchema: (tool.outputSchema ?? null) as Record<string, unknown> | null,
      annotations: (tool.annotations ?? {}) as Record<string, unknown>,
    }));
  });
}

export async function callMcpTool(projectDir: string, name: string, args: unknown, options: McpClientOptions = {}): Promise<McpCallOutcome> {
  return withClient(projectDir, options, async (client) => {
    const started = Date.now();
    const raw = await client.callTool({ name, arguments: (args ?? {}) as Record<string, unknown> });
    const items = Array.isArray(raw.content) ? raw.content : [];
    const text = items
      .map((item) =>
        item && typeof item === "object" && "text" in item ? String((item as { text?: unknown }).text ?? "") : JSON.stringify(item),
      )
      .join("\n");
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const structuredContent =
      raw.structuredContent && typeof raw.structuredContent === "object" && !Array.isArray(raw.structuredContent)
        ? (raw.structuredContent as Record<string, unknown>)
        : undefined;
    return { ok: !raw.isError, isError: Boolean(raw.isError), text, json, ...(structuredContent ? { structuredContent } : {}), durationMs: Date.now() - started };
  });
}
