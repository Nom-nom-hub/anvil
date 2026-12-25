import type { z } from "zod";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { errorPayload, toToolError } from "./errors.js";
import type { ToolContext } from "./http.js";
import { redactString } from "./redact.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolSchema = z.ZodObject<any>;

export interface ToolDefinition<S extends AnyToolSchema = AnyToolSchema> {
  name: string;
  title: string;
  /** Prompt-like description: what the tool does, when to use it, what it returns and its limits. */
  description: string;
  /** Strict zod object schema. Unknown keys are rejected. */
  inputSchema: S;
  /** A valid, minimal example input. Tests, docs and the inspector use it. */
  exampleInput: Record<string, unknown>;
  annotations: ToolAnnotations;
  timeoutMs: number;
  retries: number;
  handler: (args: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
}

export function defineTool<S extends AnyToolSchema>(definition: ToolDefinition<S>): ToolDefinition<S> {
  return definition;
}

export interface ToolTextContent {
  type: "text";
  text: string;
}

export interface ToolCallResult {
  content: ToolTextContent[];
  isError?: boolean;
  [key: string]: unknown;
}

/**
 * Validates input, runs the handler and wraps the outcome in the MCP result shape:
 * success: { ok: true, data: ... }
 * failure: { ok: false, error: { code, message } } with isError: true
 * Every text passes through secret redaction before it leaves the server.
 */
export async function executeTool(definition: ToolDefinition, rawArgs: unknown, ctx: ToolContext): Promise<ToolCallResult> {
  const parsed = definition.inputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            error: { code: "INVALID_INPUT", message: `Input does not match the schema for ${definition.name}. ${issues}` },
          }),
        },
      ],
    };
  }

  try {
    const data = await definition.handler(parsed.data, ctx);
    return { content: [{ type: "text", text: redactString(JSON.stringify({ ok: true, data: data ?? null }), ctx.knownSecrets()) }] };
  } catch (error) {
    const payload = errorPayload(toToolError(error));
    payload.error.message = redactString(payload.error.message, ctx.knownSecrets());
    return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
  }
}
