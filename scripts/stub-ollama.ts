/**
 * Local stand-in for Ollama, for UI demos and manual checks on machines without Ollama.
 *
 * It speaks the same HTTP surface Anvil uses:
 *   GET  /api/tags
 *   POST /v1/chat/completions   (streaming SSE with tool calls, and non-streaming)
 *
 * Replies come from the deterministic scripted builder in test/support. The generated
 * project is real and is really built and tested, but NO AI model is involved here.
 * Never use this stub as a substitute for a real model when you evaluate build quality.
 *
 * Usage: npm run stub:ollama        (listens on http://127.0.0.1:11434)
 */
import { createServer } from "node:http";
import type { ChatMessage, ChatRequest } from "../src/server/providers/types.js";
import { createScriptedBuilder } from "../test/support/scripted-builder.js";

const port = Number(process.env.STUB_OLLAMA_PORT ?? 11434);
const MODEL = "anvil-stub-builder";
const provider = createScriptedBuilder();

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    let body: Record<string, unknown> = {};
    if (chunks.length > 0) {
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (req.method === "GET" && url.pathname === "/api/tags") {
      json(200, { models: [{ name: MODEL, model: MODEL, size: 0 }] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      json(200, { object: "list", data: [{ id: MODEL, object: "model" }] });
      return;
    }
    if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
      const rawTools = body.tools as Array<{ function?: { name?: string; description?: string; parameters?: Record<string, unknown> } }> | undefined;
      const request: ChatRequest = {
        model: String(body.model ?? MODEL),
        messages: (Array.isArray(body.messages) ? body.messages : []) as ChatMessage[],
        tools: rawTools?.map((tool) => ({
          name: tool.function?.name ?? "tool",
          description: tool.function?.description ?? "",
          parameters: tool.function?.parameters ?? { type: "object", properties: {} },
        })),
      };
      const response = await provider.chat(request);
      console.log(`[stub-ollama] chat #${provider.calls.length}: ${response.toolCalls.length} tool call(s), ${response.content.length} chars of text`);

      if (body.stream !== true) {
        json(200, {
          id: "chatcmpl-stub",
          object: "chat.completion",
          model: request.model,
          choices: [
            {
              index: 0,
              finish_reason: response.finishReason,
              message: {
                role: "assistant",
                content: response.content.length > 0 ? response.content : null,
                ...(response.toolCalls.length > 0
                  ? {
                      tool_calls: response.toolCalls.map((call, index) => ({
                        id: call.id,
                        type: "function",
                        index,
                        function: { name: call.name, arguments: call.arguments },
                      })),
                    }
                  : {}),
              },
            },
          ],
        });
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
      for (const piece of response.content.match(/[\s\S]{1,24}/g) ?? []) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
      }
      response.toolCalls.forEach((call, index) => {
        const middle = Math.max(1, Math.floor(call.arguments.length / 2));
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments.slice(0, middle) } }] } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: call.arguments.slice(middle) } }] } }],
          })}\n\n`,
        );
      });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: response.finishReason }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    json(404, { error: `No stub route for ${req.method} ${url.pathname}` });
  })();
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[stub-ollama] listening on http://127.0.0.1:${port} as model "${MODEL}" (scripted test provider, no real model)`);
});
