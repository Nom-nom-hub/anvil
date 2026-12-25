import { ToolError } from "../src/errors.js";
import type { HttpRequestOptions, ToolContext } from "../src/http.js";

export interface MockContextOptions {
  /** Canned response for every request. Return an Error to simulate a failure. */
  respond?: (request: HttpRequestOptions) => unknown;
  /** Secret names that are missing. "all" makes every requested secret missing. */
  missingSecrets?: "all" | string[];
  /** Secret values that the context reports as known, so output scrubbing can be tested. */
  knownSecrets?: string[];
}

export interface MockToolContext extends ToolContext {
  calls: HttpRequestOptions[];
}

const DEFAULT_RESPONSE = {
  id: "obj_1",
  object: "list",
  items: [{ id: "item_1", name: "Sample item", status: "active" }],
  has_more: false,
};

/** Deterministic in-memory ToolContext. No network, no secrets, no filesystem. */
export function createMockContext(options: MockContextOptions = {}): MockToolContext {
  const calls: HttpRequestOptions[] = [];
  const missing = options.missingSecrets === "all" ? undefined : (options.missingSecrets ?? []);
  const isMissing = (name: string) => options.missingSecrets === "all" || (missing?.includes(name) ?? false);

  return {
    baseUrl: "https://api.example.test",
    calls,
    hasSecret: (name: string) => !isMissing(name),
    knownSecrets: () => options.knownSecrets ?? [],
    async request<T>(request: HttpRequestOptions): Promise<T> {
      calls.push(request);
      if (request.secret && isMissing(request.secret)) {
        throw new ToolError(
          "AUTH_MISSING",
          `Secret ${request.secret} is not set. Store it in the OS keychain with "npm run set-secret -- ${request.secret}" or set the ${request.secret} environment variable.`,
        );
      }
      const canned = options.respond ? options.respond(request) : DEFAULT_RESPONSE;
      if (canned instanceof Error) throw canned;
      return canned as T;
    },
  };
}
