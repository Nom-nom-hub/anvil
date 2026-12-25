import { z } from "zod";
import { defineTool } from "../tool.js";

const inputSchema = z.strictObject({
  email: z.string().min(3).max(254).optional().describe("Only return customers with this exact email address."),
  limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of customers to return (1-100). Defaults to 20."),
});

const outputSchema = z.strictObject({
  customers: z.array(
    z.strictObject({
      id: z.string(),
      email: z.string().nullable(),
      name: z.string().nullable(),
      status: z.enum(["active", "delinquent"]),
    }),
  ),
  count: z.number().int().min(0),
});

export default defineTool({
  name: "list_customers",
  title: "List customers",
  description:
    "List customers from Stripe, newest first. Use this when the user wants to find a customer by email or browse recent customers before reading invoices. Returns a trimmed list with id, email, name and status for each customer; raw card data is never returned. Results are limited to the requested count.",
  inputSchema,
  outputSchema,
  exampleInput: { email: "ada@example.com", limit: 2 },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  timeoutMs: 10000,
  retries: 2,
  async handler(args, ctx) {
    const response = await ctx.request<{ data?: Array<{ id?: string; email?: string | null; name?: string | null; delinquent?: boolean }> }>({
      method: "GET",
      path: "/v1/customers",
      query: { email: args.email, limit: args.limit },
      secret: "STRIPE_API_KEY",
    });
    const customers = (response.data ?? []).map((customer) => ({
      id: customer.id ?? "",
      email: customer.email ?? null,
      name: customer.name ?? null,
      status: customer.delinquent ? ("delinquent" as const) : ("active" as const),
    }));
    return { customers, count: customers.length };
  },
});
