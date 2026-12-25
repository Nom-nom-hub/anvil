import type { z } from "zod";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { errorPayload, toToolError } from "./errors.js";
import type { ToolContext } from "./http.js";
import { redactString, redactValue } from "./redact.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolSchema = z.ZodObject<any>;

export interface ToolDefinition<S extends AnyToolSchema = AnyToolSchema, O extends AnyToolSchema = AnyToolSchema> {
  name: string;
  title: string;
  /** Prompt-like description: what the tool does, when to use it, what it returns and its limits. */
  description: string;
  /** Strict zod object schema. Unknown keys are rejected. */
  inputSchema: S;
  /** Strict zod object schema for the handler return value. Unknown keys are rejected. */
  outputSchema: O;
  /** A valid, minimal example input. Tests, docs and the inspector use it. */
  exampleInput: Record<string, unknown>;
  annotations: ToolAnnotations;
  timeoutMs: number;
  retries: number;
  handler: (args: z.infer<S>, ctx: ToolContext) => Promise<z.infer<O>>;
}

export function defineTool<S extends AnyToolSchema, O extends AnyToolSchema>(definition: ToolDefinition<S, O>): ToolDefinition<S, O> {
  return definition;
}

export interface ToolTextContent {
  type: "text";
  text: string;
}

export interface ToolCallResult {
  content: ToolTextContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

function invalidOutput(name: string, detail: string): ToolCallResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: false,
          error: { code: "INVALID_OUTPUT", message: `Output does not match the schema for ${name}. ${detail}` },
        }),
      },
    ],
  };
}

/**
 * Validates input, runs the handler, validates the returned data against the strict output
 * schema and wraps the outcome in the MCP result shape:
 * success: content text { ok: true, data: ... } and structuredContent data
 * failure: { ok: false, error: { code, message } } with isError: true
 * Every text and structured value passes through secret redaction before it leaves the server.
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
    if (!definition.outputSchema) return invalidOutput(definition.name, "The tool has no output schema.");
    const redacted = redactValue(data ?? null, ctx.knownSecrets());
    const output = definition.outputSchema.safeParse(redacted);
    if (!output.success) {
      const issues = output.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
      return invalidOutput(definition.name, issues);
    }
    const result = output.data as Record<string, unknown>;
    return {
      content: [{ type: "text", text: redactString(JSON.stringify({ ok: true, data: result }), ctx.knownSecrets()) }],
      structuredContent: result,
    };
  } catch (error) {
    const payload = errorPayload(toToolError(error));
    payload.error.message = redactString(payload.error.message, ctx.knownSecrets());
    return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
  }
}
