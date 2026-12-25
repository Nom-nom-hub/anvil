#!/usr/bin/env node
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createContext, type ToolContext } from "./http.js";
import { tools } from "./registry.js";
import { executeTool, type ToolDefinition } from "./tool.js";

export const SERVER_NAME = "__PACKAGE_NAME__";
export const SERVER_VERSION = "__VERSION__";

/** Builds a fresh MCP server with every tool registered. Used by both transports. */
export function createMcpServer(ctx: ToolContext = createContext()): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  for (const tool of tools as readonly ToolDefinition[]) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: tool.annotations,
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (args: any) => executeTool(tool, args, ctx),
    );
  }
  return server;
}

async function runStdio(): Promise<void> {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  console.error(`[__SLUG__] MCP server ready on stdio`);
}

async function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > 1_000_000) return { ok: false, tooLarge: true };
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function runHttp(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? "127.0.0.1";
  const httpToken = process.env.MCP_HTTP_TOKEN;
  const maxBodyBytes = 1_000_000;

  const httpServer = createHttpServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (url.pathname === "/healthz") {
        sendJson(res, 200, { ok: true, name: SERVER_NAME, version: SERVER_VERSION });
        return;
      }
      if (url.pathname !== "/mcp") {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (httpToken && req.headers.authorization !== `Bearer ${httpToken}`) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      // Stateless streamable HTTP: one server and transport per request.
      const server = createMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);

      if (req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body.ok) {
          if (body.tooLarge) sendJson(res, 413, { jsonrpc: "2.0", error: { code: -32600, message: "Request body too large" }, id: null });
          else sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
          return;
        }
        await transport.handleRequest(req, res, body.value);
        return;
      }
      await transport.handleRequest(req, res);
    })().catch((error: unknown) => {
      console.error(`[__SLUG__] HTTP request failed:`, error instanceof Error ? error.message : "unknown error");
      if (!res.headersSent) sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      else res.end();
    });
  });

  httpServer.requestTimeout = 60_000;
  httpServer.headersTimeout = 65_000;
  httpServer.listen(port, host, () => {
    console.error(`[__SLUG__] MCP streamable HTTP listening on http://${host}:${port}/mcp`);
  });
}

const useHttp = process.argv.includes("--http") || process.env.MCP_TRANSPORT === "http";

(useHttp ? runHttp() : runStdio()).catch((error: unknown) => {
  console.error(`[__SLUG__] fatal:`, error instanceof Error ? error.message : "unknown error");
  process.exit(1);
});
