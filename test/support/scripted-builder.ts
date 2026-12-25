import type { ServerSpec, SpecInput, SpecTool } from "../../src/server/build/spec.js";
import { FakeProvider, assistantText, assistantToolCalls } from "../../src/server/providers/fake.js";
import type { ChatRequest, ChatResponse } from "../../src/server/providers/types.js";

export const STRIPE_SPEC: ServerSpec = {
  slug: "stripe-ops",
  displayName: "Stripe ops",
  description: "Connect to the Stripe API so an assistant can list customers, read invoices and create payment links.",
  packageName: "@anvil/stripe-ops",
  api: { name: "Stripe", baseUrl: "https://api.stripe.com", docsUrl: "https://docs.stripe.com/api" },
  auth: { secretName: "STRIPE_API_KEY", header: "authorization", scheme: "Bearer" },
  tools: [
    {
      name: "list_customers",
      title: "List customers",
      kind: "read",
      description:
        "List customers from Stripe, newest first. Use this when the user wants to find a customer by email or browse recent customers before reading invoices. Returns id, email, name and status for each customer; raw card data is never returned. Results are limited to the requested count.",
      timeoutMs: 10_000,
      retries: 2,
      inputs: [
        { name: "email", type: "string", required: false, description: "Only return customers with this exact email address." },
        { name: "limit", type: "integer", required: false, description: "Maximum number of customers to return (1-100). Defaults to 20." },
      ],
    },
    {
      name: "get_invoice",
      title: "Get invoice",
      kind: "read",
      description:
        "Fetch one invoice with its line items and payment status. Use this when the user names an invoice id or wants to check whether an invoice was paid. Returns the invoice id, status, total and amount due. Read-only; missing invoices return NOT_FOUND.",
      timeoutMs: 10_000,
      retries: 2,
      inputs: [{ name: "invoice_id", type: "string", required: true, description: "Stripe invoice id such as in_2b91." }],
    },
    {
      name: "create_payment_link",
      title: "Create payment link",
      kind: "write",
      description:
        "Create a hosted Stripe payment link for one price and quantity. Use this only when the user explicitly asks for a payment link to send to a customer. Returns the link id and its hosted url. This writes to the Stripe account; it is not idempotent.",
      timeoutMs: 10_000,
      retries: 0,
      inputs: [
        { name: "price_id", type: "string", required: true, description: "Stripe price id such as price_123." },
        { name: "quantity", type: "integer", required: true, description: "Quantity the customer can buy (1-100)." },
      ],
    },
    {
      name: "delete_customer",
      title: "Delete customer",
      kind: "destructive",
      description:
        "Delete a customer from Stripe. Use this only when the user clearly asks to remove a customer and confirms the action. Requires confirm=true. Returns the deleted customer id. This cannot be undone.",
      timeoutMs: 10_000,
      retries: 0,
      inputs: [
        { name: "customer_id", type: "string", required: true, description: "Stripe customer id such as cus_8f2a." },
        { name: "confirm", type: "boolean", required: true, description: "Must be true. The server rejects the call otherwise." },
      ],
    },
  ],
};

function exampleValue(input: SpecInput): unknown {
  if (input.name === "confirm") return true;
  if (input.type === "boolean") return true;
  if (input.type === "integer" || input.type === "number") return input.name === "limit" ? 2 : 1;
  if (input.name === "email") return "ada@example.com";
  return `sample_${input.name}`;
}

/**
 * Produces a correct TypeScript tool file for a spec tool. Used by the scripted test
 * provider so the real build/test pipeline can run without a model.
 */
export function toolSource(spec: ServerSpec, tool: SpecTool, options: { broken?: boolean; missingImport?: boolean; crashOnLoad?: boolean } = {}): string {
  const schemaFields = tool.inputs
    .map((input) => {
      if (input.name === "confirm") return `  confirm: z.literal(true).describe(${JSON.stringify(input.description ?? "Must be true.")}),`;
      let base: string;
      if (input.type === "boolean") base = "z.boolean()";
      else if (input.type === "integer" || input.type === "number") base = input.name === "limit" ? "z.number().int().min(1).max(100).default(20)" : "z.number().int().min(1)";
      else base = input.name === "email" ? "z.string().min(3).max(254)" : "z.string().min(1).max(200)";
      if (input.name !== "limit" && !input.required) base += ".optional()";
      return `  ${input.name}: ${base}.describe(${JSON.stringify(input.description ?? input.name)}),`;
    })
    .join("\n");

  const example = Object.fromEntries(tool.inputs.map((input) => [input.name, exampleValue(input)]));
  const annotations =
    tool.kind === "read"
      ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
      : tool.kind === "write"
        ? { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
        : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const secret = JSON.stringify(spec.auth.secretName);

  let request: string;
  if (tool.kind === "read") {
    const query = tool.inputs.map((input) => `${input.name}: args.${input.name}`).join(", ");
    request = `    const response = await ctx.request<{ data?: unknown[] }>({
      method: "GET",
      path: "/v1/${tool.name}",
      query: { ${query} },
      secret: ${secret},
    });`;
  } else if (tool.kind === "write") {
    const body = tool.inputs.map((input) => `${input.name}: args.${input.name}`).join(", ");
    request = `    const response = await ctx.request<{ data?: unknown[] }>({
      method: "POST",
      path: "/v1/${tool.name}",
      body: { ${body} },
      secret: ${secret},
    });`;
  } else {
    const idInput = tool.inputs.find((input) => input.name !== "confirm")?.name ?? "id";
    request = `    const response = await ctx.request<{ data?: unknown[] }>({
      method: "DELETE",
      path: \`/v1/${tool.name}/\${encodeURIComponent(String(args.${idInput}))}\`,
      body: { confirm: args.confirm },
      secret: ${secret},
    });`;
  }

  const brokenLine = options.broken ? `\n    const brokenValue: number = "this breaks the TypeScript build";` : "";
  const missingImport = options.missingImport ? `import "../missing.js";\n` : "";
  const crashOnLoad = options.crashOnLoad ? `\nthrow new Error("startup crash test");\n` : "";
  return `${missingImport}import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({
${schemaFields}
});

const outputSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      id: z.string(),
      email: z.string().nullable(),
      name: z.string().nullable(),
      status: z.string(),
    }),
  ),
  count: z.number().int().min(0),
});

export default defineTool({
  name: ${JSON.stringify(tool.name)},
  title: ${JSON.stringify(tool.title)},
  description: ${JSON.stringify(tool.description)},
  inputSchema,
  outputSchema,
  exampleInput: ${JSON.stringify(example)},
  annotations: ${JSON.stringify(annotations)},
  timeoutMs: ${tool.timeoutMs},
  retries: ${tool.retries},
  async handler(args, ctx) {${brokenLine}
${request}
    const rawItems = Array.isArray(response?.data) ? response.data : [];
    const items = rawItems.map((item) => {
      const record = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      return {
        id: typeof record.id === "string" ? record.id : "",
        email: typeof record.email === "string" ? record.email : null,
        name: typeof record.name === "string" ? record.name : null,
        status: typeof record.status === "string" ? record.status : "unknown",
      };
    });
    return { items, count: items.length };
  },
});
${crashOnLoad}`;
}

/** A local file tool that reads package.json, used to exercise the helper-misuse paths. */
function helperToolSource(tool: SpecTool, mode: "direct" | "indirect" | "correct"): string {
  const helperFn =
    mode === "indirect"
      ? `
function packageText(raw: string): string {
  return raw;
}`
      : "";
  const valueExpr =
    mode === "direct"
      ? "packageFile.length"
      : mode === "indirect"
        ? "packageText(packageFile).length"
        : "packageFile.content.length";
  return `import { z } from "zod";
import { defineTool } from "../tool.js";
import { readLocalFile } from "../local.js";
${helperFn}

const inputSchema = z.strictObject({});

const outputSchema = z.strictObject({
  length: z.number().int().min(0),
});

export default defineTool({
  name: ${JSON.stringify(tool.name)},
  title: ${JSON.stringify(tool.title)},
  description: ${JSON.stringify(tool.description)},
  inputSchema,
  outputSchema,
  exampleInput: {},
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  timeoutMs: ${tool.timeoutMs},
  retries: ${tool.retries},
  async handler() {
    const packageFile = readLocalFile("package.json", 8000);
    return { length: ${valueExpr} };
  },
});
`;
}

export interface ScriptedBuilderOptions {
  /** The first write of src/tools/list_customers.ts contains a TypeScript error, to exercise the fix loop. */
  brokenFirstWrite?: boolean;
  /** Every write and every fix attempt contains a TypeScript error, so the build stops after the repeat. */
  alwaysBroken?: boolean;
  /** The model writes each tool under a hyphenated name instead of the exact registry filename. */
  misnamedToolFiles?: boolean;
  /** The model never writes any tool file; the build must write valid files from the spec itself. */
  missingToolFiles?: boolean;
  /** The first build writes a tool that throws at module load, so the server crashes on startup. */
  startupCrashFirst?: boolean;
  /** Every write and fix keeps importing ../missing.js, so the same TS2307 repeats. */
  alwaysBrokenImport?: boolean;
  /** First write misuses readLocalFile directly in list_customers and indirectly in get_invoice; fix reads src/local.ts before writing. */
  helperMisuseFirstWrite?: boolean;
  /** Verification fails once, then the fix step sends empty replies twice (no file change after the retry). */
  emptyFix?: boolean;
}

/** Fake provider that plays the Anvil spec + implementation + fix prompts deterministically. */
export function createScriptedBuilder(options: ScriptedBuilderOptions = {}): FakeProvider {
  let toolWrites = 0;
  let fixHandlerError = false;
  let helperFixReadRequested = false;
  let helperFixWritten = false;

  const handler = (request: ChatRequest): ChatResponse => {
    const system = request.messages.find((message) => message.role === "system")?.content ?? "";
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";

    if (system.includes("spec architect")) {
      return assistantText(`Here is the spec.\n\n\`\`\`json\n${JSON.stringify(STRIPE_SPEC, null, 2)}\n\`\`\`\n`);
    }

    if (system.includes("failed verification")) {
      if (options.emptyFix === true) {
        return assistantText("I could not change a file for this error.");
      }
      if (options.helperMisuseFirstWrite === true && !helperFixWritten) {
        const hasLocalRead = request.messages.some(
          (message) => message.role === "tool" && message.name === "read_file" && message.content.includes("export function readLocalFile"),
        );
        if (!hasLocalRead && !helperFixReadRequested) {
          helperFixReadRequested = true;
          return assistantToolCalls([{ id: "call_fix_read_local", name: "read_file", args: { path: "src/local.ts" } }], "I need to check the local helper shape first.");
        }
        helperFixWritten = true;
        const helperTool = STRIPE_SPEC.tools.find((item) => item.name === "get_invoice") ?? STRIPE_SPEC.tools[0]!;
        return assistantToolCalls([
          { id: "call_fix_write_get_invoice", name: "write_file", args: { path: "src/tools/get_invoice.ts", content: helperToolSource(helperTool, "correct") } },
        ]);
      }
      const mentioned = lastUser.match(/(?:dist|src)\/tools\/([a-z0-9_]+)\.(?:ts|js)/g) ?? [];
      const names = mentioned.map((item) => item.replace(/^(?:dist|src)\/tools\//, "").replace(/\.(?:ts|js)$/, ""));
      const wanted = options.alwaysBrokenImport || lastUser.includes("startup crash test") ? "list_customers" : (names[0] ?? "list_customers");
      const tool = STRIPE_SPEC.tools.find((item) => item.name === wanted) ?? STRIPE_SPEC.tools[0]!;
      const rel = `src/tools/${tool.name}.ts`;
      const brokenImport = options.alwaysBrokenImport === true;
      const broken = options.alwaysBroken === true;
      const fixContent = toolSource(STRIPE_SPEC, tool, { broken, missingImport: brokenImport });
      // The always-broken modes must make a real file change so the same-error stop
      // is reached after a changed file fails verification again.
      const content = broken || brokenImport ? `${fixContent}\n// fix attempt\n` : fixContent;
      return assistantToolCalls([{ id: "call_fix_1", name: "write_file", args: { path: rel, content } }]);
    }

    if (system.includes("You write ONE TypeScript file for one MCP tool")) {
      if (options.missingToolFiles) return assistantText("I did not write a file.");
      const match = lastUser.match(/FILE: src\/tools\/([a-z0-9_]+)\.ts/);
      const tool = STRIPE_SPEC.tools.find((item) => item.name === match?.[1]) ?? STRIPE_SPEC.tools[0]!;
      const rel = options.misnamedToolFiles ? `src/tools/${tool.name.replace(/_/g, "-")}.ts` : `src/tools/${tool.name}.ts`;
      const broken = options.alwaysBroken === true || (options.brokenFirstWrite === true && tool.name === "list_customers" && !fixHandlerError && toolWrites === 0);
      if (broken) fixHandlerError = true;
      const crashOnLoad = options.startupCrashFirst === true && toolWrites === 0;
      toolWrites += 1;
      const content =
        options.helperMisuseFirstWrite === true && tool.name === "list_customers"
          ? helperToolSource(tool, "direct")
          : options.helperMisuseFirstWrite === true && tool.name === "get_invoice"
            ? helperToolSource(tool, "indirect")
            : toolSource(STRIPE_SPEC, tool, { broken, crashOnLoad, missingImport: options.alwaysBrokenImport === true });
      return assistantToolCalls([
        {
          id: `call_write_${toolWrites}`,
          name: "write_file",
          args: { path: rel, content },
        },
      ]);
    }

    return assistantText("ok");
  };

  return new FakeProvider(handler, { id: "ollama-local", models: ["fake-builder"] });
}
