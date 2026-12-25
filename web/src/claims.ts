export type ClaimLabel = "Working" | "Not yet";

export interface Claim {
  title: string;
  label: ClaimLabel;
  /** One short line of what is true in this build today. */
  line: string;
}

export interface ClaimGroup {
  title: string;
  claims: Claim[];
}

/**
 * Each public-site claim about what Anvil does, in owner words, checked against
 * the app code. Update this list when a Not yet claim starts working.
 */
export const CLAIM_GROUPS: ClaimGroup[] = [
  {
    title: "Building a server",
    claims: [
      {
        title: "Windows desktop app",
        label: "Working",
        line: "Runs as a Windows 10/11 (x64) desktop app, starts its own local backend and keeps data in %USERPROFILE%\\Anvil.",
      },
      {
        title: "Build from a plain-words brief",
        label: "Working",
        line: "Describe what the server connects to, its tools and its auth in plain words.",
      },
      {
        title: "Briefs of any length",
        label: "Working",
        line: "Briefs over 8 MB work: the New server box accepts up to 32 MB of text, shows the live size, and states the 32 MB limit next to the box.",
      },
      {
        title: "Model writes the tool files",
        label: "Working",
        line: "The model writes a spec first, then one focused TypeScript tool per file; Anvil writes the fixed project files around them.",
      },
      {
        title: "Real checks, real counts",
        label: "Working",
        line: "Anvil runs npm install, tsc and the generated vitest suite, a static security scan on by default, and a real MCP tools/list. Counts come from those runs.",
      },
      {
        title: "Up to 3 build attempts",
        label: "Working",
        line: "A failed install, compile or test sends the real error back to the model and retries, up to 3 verification attempts in total; every attempt stays in the feed.",
      },
      {
        title: "Saved folder and next steps",
        label: "Working",
        line: "The project is saved at %USERPROFILE%\\Anvil\\servers\\<slug> and opens under Servers, Tools, Inspector & tests and Package.",
      },
      {
        title: "Production preset",
        label: "Working",
        line: "There is no preset picker: every build uses TypeScript, Streamable HTTP + stdio and keychain-backed secrets, with Security review pass on by default.",
      },
    ],
  },
  {
    title: "Generated server (the production preset)",
    claims: [
      {
        title: "Strict JSON schemas on inputs and outputs",
        label: "Working",
        line: "Every generated tool declares strict zod input and output schemas that reject unknown keys, tools/list returns both, and Test this server checks whether the real reply fits the output schema.",
      },
      {
        title: "Tool annotations",
        label: "Working",
        line: "Generated tool files declare read-only, destructive, idempotent and open-world hints; Tools shows the hints a tool sets.",
      },
      {
        title: "Typed errors, retries and rate limits",
        label: "Working",
        line: "Generated requests use typed error codes, timeouts, retries with backoff and Retry-After rate-limit waits.",
      },
      {
        title: "Secrets in the OS keychain",
        label: "Working",
        line: "Anvil stores model keys in Windows Credential Manager or secrets.json; generated servers read secrets from the environment or OS keychain. Keys are not put in prompts, logs or project files.",
      },
      {
        title: "Injection and SSRF tests, secret redaction",
        label: "Working",
        line: "Generated tests cover SSRF, path and query injection, forbidden shell and network access, and secret redaction; tool results and errors are scrubbed.",
      },
      {
        title: "Official MCP SDK, stdio and streamable HTTP",
        label: "Working",
        line: "Generated servers use @modelcontextprotocol/sdk and run over stdio or stateless streamable HTTP at /mcp.",
      },
      {
        title: "Run the generated server yourself",
        label: "Working",
        line: "The project includes npm install, npm test, npm run build, node dist/server.js and npm run start:http.",
      },
    ],
  },
  {
    title: "Live feed",
    claims: [
      {
        title: "Live feed while the build runs",
        label: "Working",
        line: "Model calls, file writes, commands and check results appear as the build runs in a full-width panel at the bottom of the build screen.",
      },
      {
        title: "Waiting, thinking and writing",
        label: "Working",
        line: "While a model call runs, the feed shows waiting, thinking or writing, streams reasoning and text, follows new lines, and offers Jump to latest when scrolled up.",
      },
      {
        title: "Every file write with its path",
        label: "Working",
        line: "Every file write has its own feed line with its path: starter files, spec, registry, docs and model writes.",
      },
      {
        title: "Every command with exit code and output",
        label: "Working",
        line: "Each build command shows its exit code, duration and output tail; its output lines also stream into the feed.",
      },
      {
        title: "Time for each entry",
        label: "Working",
        line: "Every feed entry shows when it started and how long it took, including writes, tool calls, attempts and phases.",
      },
      {
        title: "Every attempt and fix round",
        label: "Working",
        line: "Failed attempts, the error detail and each fix round stay in the feed, with the files the model rewrote.",
      },
      {
        title: "Feed tags",
        label: "Working",
        line: "Entries use the plain tags STEP, MODEL, WRITE, TOOL, CMD, TRY, OUT, DONE and FAIL.",
      },
      {
        title: "Long waits for slow models",
        label: "Working",
        line: "A model call and build wait have no time limit. A running timer shows Working, 12m 40s and only the Stop button cancels; Test this server keeps its 60 second limit.",
      },
    ],
  },
  {
    title: "Models and keys",
    claims: [
      {
        title: "Ollama local first",
        label: "Working",
        line: "First provider: no key, no account, base URL http://127.0.0.1:11434, and models listed from /api/tags.",
      },
      {
        title: "Ollama Cloud",
        label: "Working",
        line: "Uses an API key at https://ollama.com/v1, lists models from ollama.com, and lets you type a model name.",
      },
      {
        title: "Anthropic, OpenAI and OpenRouter",
        label: "Working",
        line: "Anthropic uses the Messages API at https://api.anthropic.com; OpenAI and OpenRouter use Chat Completions with tool calling at https://api.openai.com/v1 and https://openrouter.ai/api/v1.",
      },
      {
        title: "Provider and model choice",
        label: "Working",
        line: "All five providers use the same interface. Pick one provider and model before a build; one choice is saved and used until you change it.",
      },
      {
        title: "Test connection",
        label: "Working",
        line: "Makes one real minimal chat call (at most 16 tokens) and reports ok or fail; Save & use saves and then tests.",
      },
      {
        title: "Keys and privacy",
        label: "Working",
        line: "Keys go to Windows Credential Manager, or secrets.json (mode 0600) without a keychain. They stay out of config.json, prompts, logs and generated projects, go only to the picked provider, and Anvil has no account or cloud of its own.",
      },
    ],
  },
  {
    title: "Windows install and release files",
    claims: [
      {
        title: "Installer behavior",
        label: "Working",
        line: "Installs for the current user, adds a Start menu entry, and the finish page has a Run Anvil box checked by default.",
      },
      {
        title: "Four release files",
        label: "Working",
        line: "Each release has Anvil-Setup.exe (stable name), the versioned setup exe, the versioned MSI and anvil-windows.zip.",
      },
      {
        title: "WebView2 runtime",
        label: "Working",
        line: "Windows 11 already has WebView2; the Windows 10 installer downloads the bootstrapper if it is missing.",
      },
      {
        title: "Bundled Node runtime",
        label: "Working",
        line: "The desktop app bundles node.exe with its backend and starts it on a free local port; no separate Node install is needed.",
      },
      {
        title: "Docker is optional",
        label: "Working",
        line: "Docker is only used when you press Build image on Package; without Docker the Dockerfile is still in the project.",
      },
      {
        title: "Data, uninstall and delete",
        label: "Working",
        line: "Settings and servers live in %USERPROFILE%\\Anvil and uninstalling keeps them. Delete asks to confirm and removes only that server's folder.",
      },
      {
        title: "config.json",
        label: "Working",
        line: "Stores the selected provider, base URL, model and last test result. No keys.",
      },
      {
        title: "Unsigned build",
        label: "Working",
        line: "The Windows build is not code-signed, so SmartScreen may show a warning; choose More info, then Run anyway.",
      },
      {
        title: "Checksums for each file",
        label: "Working",
        line: "Release notes show a SHA-256 for each of the four Windows files. The release job fails if a file is missing, empty or has no checksum line.",
      },
    ],
  },
];

export const CLAIMS: Claim[] = CLAIM_GROUPS.flatMap((group) => group.claims);
