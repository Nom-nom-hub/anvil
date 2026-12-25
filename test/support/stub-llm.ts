import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

export interface StubLlm {
  url: string;
  requests: StubRequest[];
  close(): Promise<void>;
}

export interface StubLlmOptions {
  /** When set, chat and model-list calls that send an Authorization header must use this bearer key. */
  cloudKey?: string;
  /** When set, Anthropic calls must send this x-api-key. */
  anthropicKey?: string;
}

const MODELS = ["claude-sonnet-4-5", "claude-haiku-4-5"];

/**
 * A local HTTP stub that mimics:
 *  - Ollama local: GET /api/tags, POST /v1/chat/completions (streaming and non-streaming, tool calls)
 *  - Ollama Cloud: OpenAI-compatible POST /v1/chat/completions and GET /v1/models with a bearer key
 *  - Anthropic: POST /v1/messages with streaming text and tool_use blocks, GET /v1/models
 * It never calls an external service, so tests are deterministic and run offline.
 */
export async function startStubLlm(options: StubLlmOptions = {}): Promise<StubLlm> {
  const requests: StubRequest[] = [];

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      if (raw.trim().length > 0) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
      requests.push({ method: req.method ?? "GET", path: url.pathname, headers: req.headers, body });

      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      const sse = (events: string[]) => {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
        for (const event of events) res.write(event);
        res.end();
      };

      const authorization = req.headers.authorization ?? "";
      const apiKey = req.headers["x-api-key"];

      if (req.method === "GET" && url.pathname === "/api/tags") {
        json(200, {
          models: [
            { name: "qwen2.5-coder:7b", model: "qwen2.5-coder:7b", size: 4683087332 },
            { name: "llama3.2:3b", model: "llama3.2:3b", size: 2019393189 },
          ],
        });
        return;
      }

      if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
        const cloudOk = options.cloudKey !== undefined && authorization === `Bearer ${options.cloudKey}`;
        const anthropicOk = options.anthropicKey !== undefined && apiKey === options.anthropicKey;
        if ((options.cloudKey !== undefined || options.anthropicKey !== undefined) && !cloudOk && !anthropicOk) {
          json(401, { error: { message: `Invalid API key: ${authorization || String(apiKey ?? "none")}` } });
          return;
        }
        json(200, { object: "list", data: [...MODELS, "gpt-4.1", "gpt-oss:120b"].map((id) => ({ id, object: "model" })) });
        return;
      }

      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
        // OpenAI-compatible path. A request that carries a bearer key is treated as the cloud path.
        if (authorization && options.cloudKey !== undefined && authorization !== `Bearer ${options.cloudKey}`) {
          json(401, { error: { message: `Invalid API key provided: ${authorization}` } });
          return;
        }
        const wantsTools = Array.isArray(body.tools) && body.tools.length > 0;
        const streaming = body.stream === true;
        const toolArgs = '{"path":"src/tools/list_customers.ts","content":"export {}"}';

        if (!streaming) {
          json(200, {
            id: "chatcmpl-stub",
            object: "chat.completion",
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: wantsTools ? "tool_calls" : "stop",
                message: wantsTools
                  ? { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "write_file", arguments: toolArgs } }] }
                  : { role: "assistant", content: "OK" },
              },
            ],
          });
          return;
        }

        const events: string[] = [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "lo from Ollama" } }] })}\n\n`,
        ];
        if (wantsTools) {
          events.push(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "write_file", arguments: '{"path":"src/tools/list_customers.ts","content":"export {}"}' } }] } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
          );
        } else {
          events.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        events.push("data: [DONE]\n\n");
        sse(events);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/messages") {
        if (options.anthropicKey !== undefined && apiKey !== options.anthropicKey) {
          json(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${String(apiKey ?? "")}` } });
          return;
        }
        const wantsTools = Array.isArray(body.tools) && body.tools.length > 0;
        const events: string[] = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_stub", role: "assistant", content: [] } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello from Claude" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        ];
        if (wantsTools) {
          events.push(
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "write_file", input: {} } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"src/tools/a.ts",' } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"content":"x"}' } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" } })}\n\n`,
          );
        } else {
          events.push(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`);
        }
        events.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        sse(events);
        return;
      }

      json(404, { error: { message: `No stub route for ${req.method} ${url.pathname}` } });
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
