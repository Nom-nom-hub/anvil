import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ServerStdioTransport, plainServerFailure } from "./stdio-transport.js";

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
 * operation and always shuts the child down. The server's stderr and exit code are
 * captured so a crash is reported in plain words, never as a bare "Connection closed".
 */
async function withClient<T>(
  projectDir: string,
  options: McpClientOptions,
  operation: (client: Client) => Promise<T>,
  stage: "start" | "list" = "start",
): Promise<T> {
  const entry = builtEntry(projectDir);
  if (!fs.existsSync(entry)) {
    throw new Error("This server is not built yet: dist/server.js is missing.");
  }
  const timeoutMs = options.timeoutMs ?? 60_000;
  const env = { ...getDefaultEnvironment(), ...(options.env ?? {}) };
  const secrets = Object.values(options.env ?? {}).filter((value) => typeof value === "string" && value.length >= 4);
  const transport = new ServerStdioTransport({
    command: process.execPath,
    args: [entry, "--stdio"],
    cwd: projectDir,
    env,
  });
  const client = new Client({ name: "anvil-inspector", version: "0.1.0" });
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`The server did not answer within ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
  });
  try {
    await Promise.race([client.connect(transport), deadline]);
    return await Promise.race([operation(client), deadline]);
  } catch (error) {
    if (timedOut) throw error;
    throw new Error(plainServerFailure(transport, error, { secrets, whileListing: stage === "list" }));
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

export async function listMcpTools(projectDir: string, options: McpClientOptions = {}): Promise<McpToolInfo[]> {
  return withClient(
    projectDir,
    options,
    async (client) => {
      const result = await client.listTools();
      return result.tools.map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
        outputSchema: (tool.outputSchema ?? null) as Record<string, unknown> | null,
        annotations: (tool.annotations ?? {}) as Record<string, unknown>,
      }));
    },
    "list",
  );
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
