# Anvil

Anvil is a local, Windows-first desktop-style app that builds production-grade MCP servers with your own model API.
You describe the server you want, connect a model (Ollama local, Ollama Cloud, Anthropic, OpenAI or OpenRouter), and press **Build**.
Anvil runs a model loop that writes a real TypeScript project into your Anvil folder, installs it, builds it, runs its tests, inspects it over MCP, and packages it.

No account, no cloud of ours. Keys and projects stay on your machine.

## What it does

- **New server** — describe the server in plain words (for example Stripe payments ops). Briefs over 8 MB work: the box accepts up to 32 MB of text, shows the live size and states the 32 MB limit in plain words. The old 8000-character cap and 8 MB request cap are gone. Under the sentence box, a short **Recipes** row has **Plain server** plus five real no-key starters (Notes, Calculator, Date and time, Read local files, Random picker). Picking one only fills the sentence box with an editable sentence; no files or servers are created until you press Build. Anvil writes a spec, one focused tool per file, strict zod input and output schemas, typed errors, timeouts, retries with backoff, and rate-limit handling.
- **What this build does** — a plain page reachable from the top toolbar tab of the same name. It lists each public-site claim about the app in owner words with a **Working** or **Not yet** label and one short line of what is true in this build. The list lives in `web/src/claims.ts`.
- **Build pipeline** — spec → implementation → tests → security review → docs/packaging, driven by real build events. The top of the build screen holds the brief card on the left and the status line and generated project card on the right; the **live feed** is a full-width panel at the bottom with real reading height, and on a narrow window it stays at the bottom and takes most of the height. One status line says what is happening right now ("Generating the tool spec", "Writing the project files", "Installing dependencies", "Building the project", "Running tests", "Done"). The feed follows new lines by itself; scrolling up stops following and shows a small **Jump to latest** line at the bottom of the feed, and pressing it or scrolling back to the bottom resumes following. A finished or failed build leaves the feed where it is. The feed shows every step in order as it happens: when the model is thinking or waiting on it, the model's reasoning and text, every tool call, each file write as its own compact line with its path, and every command with its exit code and output. Every feed entry shows when it started and how long it took, with no blank durations; all attempts stay in the feed when a build fails. Model requests and build waits have no time limit: while waiting, a plain timer shows `Working, 12m 40s` next to a **Stop** button, and only Stop cancels the active request and build. If the generated project does not build, its server does not start and answer `tools/list`, or its tests fail, the real error goes back to the model and the build retries (up to 3 attempts, stopping early if the same error repeats). A model request that dies on its own stops at once and shows the real reason once. Before the build is called done, every tool file and every relative import under `src/` must exist on disk; missing or drifted tool files are repaired automatically from the spec. A final failure names the missing file and the project folder in plain words. Pass/fail counts are real.
- **Servers** — lists servers that really exist under `~/Anvil/servers/<slug>` with status, tool count, test result and last build time. Open one to continue, or press **Delete** and confirm to remove that server's folder (only folders under the Anvil data folder can be deleted).
- **Export and import** — a built server has an **Export** button (on the Servers row and the Tools page) that writes one zip next to its folder (`~/Anvil/servers/<slug>-export.zip`): the server source, manifest, tools, tests and docs, with no keys, no dependencies and no build output. **Import** on the Servers list takes such a zip, installs and builds it, and adds it as a new server marked `imported`, with a fresh folder name when the old one already exists. A bad or unrelated zip shows one plain line and creates nothing. Imported servers open, list tools and work with **Use this server** like any other server.
- **Test this server** — a built server's Tools page has a **Test this server** button. It starts the built server the same way Claude Desktop or Cursor does: the real start command and env block from the client entry, over stdio, in the server's folder. It performs the MCP handshake, asks for the tool list and calls each tool with its stored `exampleInput` (or the smallest input the tool schema allows). Each answered tool line also says whether the real reply fits its declared output schema. A short summary sits at the top (for example "5 tools, 4 answered, 1 needs a key") with one line per tool, a check or cross, and one plain reason. A tool that needs a key that is not saved, or an input the owner must give, is skipped with a plain reason. If the server stops on start or fails the handshake, one plain line names what the server printed and its exit code, such as "The server stopped on start: cannot find module ws (exit code 1).", with **Copy details** showing the last lines of server output. Raw server output stays behind **Show details**, never shown by default. Saved keys go only in the env block; they are masked on screen and in the details text, and never written to the build log. A run stops after 60 seconds with one plain line, and the server process is closed before the result returns.
- **Server healing** — for a built server, **Check this server** runs the server's own test calls against the real API with the saved key and records what comes back. If a call fails in a way that looks like a schema or endpoint change (400/404/422, a renamed field, missing response fields, or a new required header), a plain line names the tool and the changed field and offers **Fix this server**. The model gets the tool source, the failing call and the real response, and returns the smallest patch. The patch is compiled and tested in a hidden staging folder against the real API. If the test passes, **Save fix** rewrites the server files, bumps the server's own version patch, rebuilds, and writes a before/after heal log under `~/Anvil/heals/<slug>/`; **Undo fix** restores it. If the fix fails, the old file stays byte for byte. Anvil never rewrites a server silently.
- **Add a tool** — on a built server's Tools page, **Add a tool** asks for one plain sentence about what the new tool should do (for example "look up a city's current weather"). The model gets the existing server's manifest, current tools, runtime helpers, file tree and the exact reply format: one fenced code block with one complete file, starting with the zod and defineTool imports. The parser accepts what real models send: a fenced block, prose before and after the file, one file or a whole patch, and a file whose first line is not an import; a hyphenated tool name such as `local-date-time` is normalized to `local_date_time`. If parsing fails, Anvil makes up to 3 more real model calls, each with the parse error fed back and the failed reply quoted. If all three retries fail, one plain line says what the model sent back and the old files stay byte for byte. Anvil compiles the server in a hidden staging folder, starts it, lists tools to confirm the new tool is there, and calls it once when it needs no key. If the tool needs a key that is not saved, one plain line says so and the tool is still kept. If the build or the tool list fails, the old files stay byte for byte and one plain line gives the reason. Nothing in the live server changes until **Save tool**: save writes the new tool, registry and patch version bump, rebuilds, and adds a before/after entry to the heal log. The new tool then shows a **new** mark next to the existing tools.
- **Prompt-injection check** — before tool output or command feedback goes back into the model, Anvil scans it with plain pattern matching and size/line limits. Instruction-like text ("ignore previous instructions", "system:", "you are now", requests to read a file or send data, or a long prompt-like block) is wrapped in a clear untrusted-data boundary that tells the model it is not instructions. The data is not stripped, and the feed shows a small **Untrusted text in result** chip on that call. No new dependency.
- **Tools** — tools read from the built server with a live MCP `tools/list`: real strict JSON input and output schemas, annotations (read-only / destructive) and descriptions. The tool detail JSON shows both schemas. Tools added with **Add a tool** after the first build carry a `new` mark.
- **Use this server** — on a built server's Tools page, one button opens a short panel with Claude Desktop, Cursor and VS Code targets. Pick a target and Anvil writes the server entry into that app's config file (`%APPDATA%\Claude\claude_desktop_config.json`, `%USERPROFILE%\.cursor\mcp.json` or `%APPDATA%\Code\User\mcp.json`), merging into `mcpServers` without touching other servers. Existing files are backed up next to themselves as `<name>.backup-<date>`; a missing file is created. The entry uses the `node` command, the real absolute path of the server's launch script and, for a keyed server, an `env` block with the saved key read from Anvil's saved key store. The real key is written only into the config file and never into logs. The copyable entry shows the variable name with a masked value, and a plain line says the real key is written into the entry. If a required key is missing, one plain line names it and the entry is still written without it. The panel shows the entry, a plain restart line and a **Copy config** button. If the app folder is missing, one plain line says so and no folder is created. If the file cannot be parsed, Anvil does not rewrite it and shows the entry to copy.
- **Try a tool** — on the Tools page, the selected tool's real schema becomes simple inputs: text, number, true/false, and a JSON box for anything else. Press **Run** to make a real MCP `tools/call`. The result shows in the build-feed style with status, call duration and the **Untrusted text in result** chip when flagged. A missing required field shows one plain line.
- **Inspector & tests** — runs a real MCP `tools/call` against the built server (stdio) and shows the real result or typed error, plus the real test suite results. **Run tests** on this screen runs the suite again.
- **Package** — real connect snippets for Claude Desktop, Cursor and VS Code, release checks computed from disk and a live `tools/list`, an **Export bundle** zip of the built project, an `npm pack` tarball, and a Docker build when Docker is on PATH.
- **Model API** — Ollama local at `http://127.0.0.1:11434` (no key, models detected from `/api/tags`), Ollama Cloud at `https://ollama.com/v1` with an API key, and Anthropic, OpenAI and OpenRouter behind the same provider interface. **Test connection** makes one real minimal call and reports ok/fail. Pick the provider and the model from dropdown lists that work with a click or the keyboard; the picked model is saved at once and is used on the next call.
- **Updates** — Anvil checks GitHub for a newer release when it starts, and from **Check for updates** on Model API. If a newer version exists, a plain bar says "Anvil <version> is ready" with the size and an **Update** button. Update downloads `Anvil-Setup.exe` to a temp folder with progress and **Cancel**, checks the file, waits for the old Anvil and backend process to exit, runs the installer silently (`/S /UPDATE`), and opens Anvil again. Your servers, settings and data in `~/Anvil` stay untouched. A failed check on startup stays quiet; nothing installs unless you press **Update**.

## Requirements

- Node.js 20.11 or newer (Windows, Linux or macOS)
- A model: Ollama running locally, or an API key for Ollama Cloud, Anthropic, OpenAI or OpenRouter
- Optional: Docker, if you want Anvil to build the generated image

## Quick start

```powershell
# Windows PowerShell
npm install
npm run dev
```

```bash
# Linux / macOS
npm install
npm run dev
```

Open <http://127.0.0.1:3000>.

`npm run dev` builds the React UI into `web/dist` and starts the backend that serves it.
The backend binds `127.0.0.1` by default. Use `HOST=0.0.0.0` to listen on other interfaces.

Production-style start:

```bash
npm run build
npm start
```

## Connect a model

1. Open **Model API**.
2. Pick a provider:
   - **Ollama local** — start Ollama on your PC first (`ollama serve`). Anvil lists your installed models from `/api/tags`. No key is needed.
   - **Ollama Cloud** — paste an API key from ollama.com. Anvil lists models from `https://ollama.com/v1/models`, or you can type one.
   - **Anthropic / OpenAI / OpenRouter** — base URL, key and model.
3. Press **Test connection** (or **Save & use**, which saves and then makes the same real minimal call).
4. The engine status at the right end of the top toolbar shows the active provider and model.

Keys are stored with `@napi-rs/keyring` (Windows Credential Manager on Windows, Keychain on macOS, Secret Service on Linux).
When no keychain is reachable (for example a headless Linux machine), Anvil falls back to `~/Anvil/secrets.json` with owner-only permissions.
Keys are never written to `config.json`, never logged, and never written into generated projects.
The key is sent only to the provider you picked.

## Build a server

1. Open **New server**, describe the server, and press **Build production server**.
2. Watch the one status line above the build log, the live feed and the metrics.
3. When it finishes, open **Servers**, **Tools**, **Inspector & tests** and **Package**.

Where things are written (override the root with `ANVIL_HOME`):

| Path | Contents |
| --- | --- |
| `~/Anvil/config.json` | Selected provider, base URL, model and last test result (no keys) |
| `~/Anvil/secrets.json` | Fallback key storage when no OS keychain is available (mode 0600) |
| `~/Anvil/servers/<slug>/` | The generated MCP server project |
| `~/Anvil/heals/<slug>/` | Latest check result, add-tool state and before/after logs of saved heal fixes and added tools |

### The generated project

- TypeScript with the official `@modelcontextprotocol/sdk`, stdio (default) and stateless streamable HTTP (`--http`)
- One focused tool per file under `src/tools/`, strict zod input schemas, prompt-style descriptions, read-only / destructive annotations
- `src/local.ts` helper for tools that work on this computer with no key: `readLocalFile` reads only inside the server's own folder
- Typed errors, timeouts, retries with backoff, rate-limit handling
- Secrets read from the OS keychain or environment (`npm run set-secret -- <NAME>` stores one in the keychain; `npm run secrets` lists which are set)
- Outputs scrubbed, so secrets never reach the model
- Tests: contract, snapshot, error handling and security (injection, SSRF, redaction)
- `README.md`, `SECURITY.md`, `docs/tools.md` (rendered from the live `tools/list`), `server.json`, `Dockerfile`, `package.json`, lockfile, `dist/`

Run the generated server yourself:

```bash
cd ~/Anvil/servers/<slug>
npm install
npm test
npm run build
node dist/server.js          # stdio
npm run start:http           # http://127.0.0.1:8787/mcp
```

## Tests and CI

```bash
npm run typecheck
npm test
```

The test suite has no real external model calls and is deterministic:

- Unit and API tests for config, secret storage, the build pipeline and the HTTP API
- Server delete tests: the folder under the Anvil data folder is removed, list entries update, and traversal, files outside the folder and symlinks are refused (`test/delete-server.test.ts`)
- Wait tests: a very slow scripted model finishes after a long silent gap, a silent model waits until the caller aborts, a request that dies shows its real reason once without retry, and a slow build shows the `Working, 12m 40s` timer and Stop cancels the real backend request and aborts the connection (`test/timeouts.test.ts`, `test/feed-follow.test.ts`)
- Ollama local and Ollama Cloud client tests against a local stub HTTP server that mimics `/api/tags`, `/api/models` and OpenAI-compatible streaming chat with tool calls
- Anthropic streaming and tool-use tests against the same stub
- Template resolver tests: the templates folder is found from the server code real path (never the working folder), the bundled layout `server/dist-server/server/build` resolves to `server/templates`, missing files give one plain message, and local file errors stay plain while model/API errors pass through (`test/templates.test.ts`)
- App frame tests: no fake title bar and no sidebar, one toolbar row with the seven tabs, the real window title per page, a maximized window, templates listed in the server resources, the update bar and the per-screen Run tests / Export bundle buttons (`test/ui-shell.test.ts`)
- Update tests: version comparison, the GitHub release check with stubbed answers (newer, current, server error, offline, missing or untrusted installer), the installer file check (MZ + PE + size), streamed download with progress, cancel and cleanup, the silent `/S` install helper, and the `/api/update/*` routes (`test/update.test.ts`)
- UI pick tests: dropdown open/move/pick logic, the provider and model pickers on Model API and New server (the second model in the list the engine returned is picked and is still selected after the screen reloads), the saved model is passed to the next model call, and the one-line build status (`test/ui-picks.test.ts`)
- Use server and Try a tool tests: config merge into `mcpServers` with other servers and top-level keys kept, backup next to the original, create missing config file, missing app folder left uncreated, broken JSON left byte for byte, real absolute launch script path, real MCP call with status/duration and untrusted flag, schema-to-input mapping and plain required-field validation, and SSR checks that the panel and try-tool form render with a server that has tools (`test/use-tool.test.ts`)
- Server heal tests: a local fake API starts fine, then renames a field; check names the tool and changed field, fix compiles and tests a staged patch, save bumps the server version patch and writes the before/after heal log, and undo restores the files byte for byte. A passing server is not touched; a failed fix leaves the original file byte for byte; missing response fields, required headers and moved endpoints are detected (`test/heal.test.ts`)
- Add a tool tests: the model gets the manifest, current tools, runtime helpers, file tree and exact reply format; a local new tool is staged, built, listed and called once; save bumps the patch version, updates the registry and meta, writes an `add-tool` heal log with before/after files, and leaves existing tools byte for byte. A prose-wrapped file for `local-date-time` is accepted, parser unit cases cover fenced blocks, prose, non-import first lines, unified patches and `*** Begin Patch`, retries are real model calls with the failed reply quoted, and three failed retries leave old files byte for byte and say what the model sent back (`test/add-tool.test.ts`). A key-needing tool says in one plain line that the key is not saved and is still kept; a compile error, unusable reply, tool-list failure or failed first call leaves the old files byte for byte and removes the stage folder
- Add-tool panel and recipe row SSR checks, including the `new` mark, the Save tool button, the plain key line, **Plain server** plus the no-key recipes, and that picking a recipe only fills the brief box (`test/add-tool-recipes.test.ts`)
- Keyed Use-this-server tests: a fake keyed server writes the real saved key into the entry `env` block for Claude Desktop, Cursor and VS Code, keeps the response and copy text masked, keeps the key out of console logs, names a missing key in one plain line and still writes the entry; also checks a key saved in Anvil's key store (`test/use-keyed.test.ts`)
- Export and import tests: a built keyed server exports one zip next to its folder with source, manifest and tools, no keys and no build output; import creates a fresh-name server marked `imported`, installs and builds it, and the imported server opens, lists tools and writes a Use-this-server entry; unrelated, invalid and incomplete zips return one plain line and create nothing (`test/server-transfer.test.ts`)
- v0.2.8 SSR checks for the masked env line, the plain real-key and missing-key lines, the Export button on a built server and the Import button and imported mark on the server list (`test/v028-ui.test.ts`)
- Test this server tests: a passing keyed server starts with the client command and env block, uses stored example inputs and schema-minimal inputs, passes each tool, masks the key in results and details even when the server prints it, and cleans up its process; a server that stops on start reports "The server stopped on start: cannot find module ws (exit code 1)."; a missing key skips its tool; a failing tool gives its plain reason and a patterned input is skipped for the owner; a hanging tool hits the run deadline and leaves no process behind; SSR checks cover the action, summary, per-tool marks, masked env line, Copy details and raw output hidden behind Show details (`test/server-test.test.ts`)
- Untrusted output tests: instruction-like text is marked and wrapped without removing data, a normal result passes through unchanged, read_file results and command feedback are wrapped before model calls, and the warning chip appears only on the flagged feed call (`test/untrusted.test.ts`)
- What this build does tests: every site claim has a Working or Not yet label and one line, all claims are marked Working (no claim stays Not yet), the page renders plain text with no table or icons, the tab is wired into the toolbar, and the other screens carry no stale Not yet wording (`test/site-claims.test.ts`)
- Long brief tests: the app and local server share the 32 MB limit, the box shows the live size and states the limit, the textarea stays uncontrolled, and the local server accepts an 8.5 MB brief whole and refuses 32 MB plus one byte with a plain message (`test/brief.test.ts`, `test/api.test.ts`)
- Output schema tests: the generated contract and snapshot tests require a strict output schema and structured content, Test this server reports fits, does not fit and missing output schema, and the full scripted build checks the schema returned by `tools/list` and matching structured content (`test/server-test.test.ts`, `test/build-e2e.test.ts`)
- A full end-to-end build test that runs the real pipeline, `npm install`, `tsc`, the generated test suite, a real MCP inspector call against a local mock API, release checks, zip export and the fix-and-retry loop. This test needs network access for `npm install` in the generated project. It uses a scripted provider, not a real model.

GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, build and tests on `ubuntu-latest` and `windows-latest`. On every push to `main`, the `release-windows` job also builds the Windows desktop app and attaches four files to the release named after the version in `package.json` (currently `v0.3.5`): `Anvil-Setup.exe` (stable name), the versioned NSIS setup exe, the versioned MSI, and `anvil-windows.zip`. Before the release is packed, the job checks that a fresh NSIS install in the default `%LOCALAPPDATA%\Anvil`, an NSIS update over an older partial install (`/S /UPDATE`), the MSI payload and the portable folder all contain the `server` folder and exactly the shipped repo `templates` tree under `server/templates` (`templates/project/vitest.config.ts` included); `scripts/bundle-server.mjs` compares the full shipped and bundled template lists on the Windows job too. The job starts the built `portable/Anvil.exe` on the runner, waits for `/api/health` to answer `ok=true` with `templates.ok=true` from `portable/server/templates` and the full template file count, checks that the window opened maximized with the title `Anvil — new server`, checks that the served app bundle renders the toolbar with no fake title bar or sidebar, then closes it. If a runner has no WebView2 runtime, that launch check prints a warning and is skipped. The release step computes a SHA-256 checksum for each of the four asset files before upload, writes one checksum line per file into the release notes and fails if any file is missing or empty or has no valid hash. It uploads the four asset files by plain absolute path and then reads the release back (assets and body): if any of the four names is missing, has size 0, or has no matching checksum line in the release notes, the job fails with exit code 1.

### Stub Ollama (development only)

`npm run stub:ollama` starts a small scripted stand-in for Ollama on port 11434 so the UI can be tried without a model.
It is a **scripted test provider, not a real model**: it returns fixed tool files for the demo brief and replies `ok` to the connection test.
Use real Ollama or a real API key for actual builds.

## Windows desktop app

Download from the [v0.3.5 release](https://github.com/Nom-nom-hub/anvil/releases/tag/v0.3.5):

- [`Anvil-Setup.exe`](https://github.com/Nom-nom-hub/anvil/releases/latest/download/Anvil-Setup.exe) — the Windows installer (stable name; same file as the versioned setup exe)
- `Anvil_0.3.5_x64-setup.exe` — the same NSIS installer under its versioned name
- `Anvil_0.3.5_x64_en-US.msi` — the MSI package
- `anvil-windows.zip` — the installer, the MSI, a portable `Anvil.exe` with its `server` folder (which now includes `templates`), and `README.md` with install steps

You do not need the zip to install Anvil.

Anvil for Windows is a small Tauri 2 shell in `src-tauri/`:

- The app has no drawn title bar and no sidebar. The real Windows title bar is the only title bar, and one compact toolbar row under it holds plain-text tabs ("New server", "Servers", "Tools", "Inspector & tests", "Package", "Model API", "What this build does") with the engine status ("Ready", "Starting…" or the error) at the right end.
- The window opens maximized at once on a dark startup screen (`web/public/shell.html`, embedded in the app) and says "Starting Anvil…". It keeps the normal Windows title bar and the app draws no title bar of its own. The shell picks a free local port, finds the bundled server folder (`resource_dir()/server`, then next to the exe, then `portable/server`, then parent folders; `node.exe`, `dist-server/server/index.js`, `web/dist/index.html` and `templates/example-tool.ts` must exist), and starts the backend (`node.exe` + `dist-server/server/index.js`, started with `ANVIL_SHELL=1`). The window goes to `http://127.0.0.1:<port>/` only after `GET /api/health` answers `ok=true` with `templates.ok=true`. `startAnvilServer()` in `src/server/lifecycle.ts` is the same code path the browser dev server uses.
- Before the backend starts, a startup self-check compares every file in `server/templates` with the full template set embedded in `Anvil.exe` and restores any missing or incomplete file from that copy. If a template still cannot be written, the screen names the missing template files and offers **Repair**, never a raw path. The shell waits up to 180 s for the health check and keeps the startup screen text updated meanwhile. If the server answers but reports missing template files (`templates.ok=false`), the shell stops it and shows the missing template names with the repair options. If the backend exits during the wait, the shell starts it again on a fresh port, up to 2 times. If it still fails (or the server folder is missing), the window shows one plain sentence, the path of the log file, and **Repair**, **Retry** and **Quit** buttons.
- Backend stdout/stderr and each startup step (chosen port, server folder, file checks, health checks) are appended to `%USERPROFILE%\Anvil\logs\backend.log`.
- On quit it sends `POST /api/shutdown`, waits for the backend to stop, and kills it only if it does not exit. The shell's pure lookup and URL logic is in `src-tauri/src/shell_core.rs` with Rust unit tests, run on the Windows CI jobs with `cargo test --manifest-path src-tauri/Cargo.toml --lib`.
- Model calls and build waits have no time limit. A slow model can take as long as it needs; while waiting, the feed header shows a running timer (`Working, 12m 40s`) and a **Stop** button, and only Stop aborts the request and child command. A request that dies on its own shows the real reason once. The only short limit left is the 60-second deadline on **Test this server**.
- Anvil checks for updates on launch and from **Check for updates** on the Model API screen. When a newer release exists, a plain bar under the toolbar shows "Anvil <version> is ready" with the size and an **Update** button. **Update** downloads `Anvil-Setup.exe` from the release into a temp folder (with progress and **Cancel**), checks that the file is a valid Windows installer of the expected size, waits for the old backend and `Anvil.exe` to exit, runs it silently with `/S /UPDATE`, and opens the installed Anvil again. Nothing installs unless you press **Update**. The installer only replaces the app files; your data in `%USERPROFILE%\Anvil` is not touched.
- The provider and model fields are plain dropdown lists built into the page, so they open and take a click or the keyboard in WebView2. The model list comes from the provider (`/api/tags` for Ollama local, `/v1/models` for the cloud providers). Picking a model saves it right away; it is still selected after a restart and the next call uses it.
- The window title is "Anvil" at startup, then the app sets the real OS title per page through the desktop shell: "Anvil — new server", "Anvil — servers", "Anvil — tools", "Anvil — inspector & tests", "Anvil — package", "Anvil — model API", "Anvil — what this build does". The minimum size is 1100 x 720.
- Project templates live in the repo `templates/` folder. `scripts/bundle-server.mjs` copies them to `server/templates`, so they sit inside `server` in the portable folder, the NSIS install and the MSI. `src/server/build/templates.ts` finds them from the real path of the server module (`server/dist-server/server/build/templates.js` → `server/templates`, or `src/server/build/templates.ts` → repo `templates`), never from the working folder or the exe folder. `GET /api/health` reports `templates: { ok, path, files, missing }`.
- If a build stops for a local reason (missing template file, or a local file error such as `ENOENT`, `EACCES` or `ENOSPC`), the feed and the error panel show one plain sentence. The file path and error code go to the log file only. Model and API errors are still shown as they are.
- Data stays in `%USERPROFILE%\Anvil`: `servers\` for generated projects and `config.json` for provider settings (no keys). Keys go to the Windows Credential Manager, with `secrets.json` in the same folder as fallback.
- The build is unsigned. The startup routes are tested in `test/lifecycle.test.ts`; the Windows build runs in CI because the Tauri bundle targets `windows-latest`.

Build the Windows app locally on Windows:

```powershell
npm ci
npm run build
npm run bundle:server   # draws the icon set, copies backend, UI, templates and node.exe into src-tauri/server
npm run tauri build     # NSIS, MSI and Anvil.exe in src-tauri/target/release/bundle
```

## Project layout

```
src-tauri/         Tauri 2 Windows shell (Rust): starts the backend, shows the UI, stops the backend
src/server/        backend: providers, build pipeline, MCP client, secrets, HTTP API
src/server/providers/  Ollama local/cloud + Anthropic/OpenAI/OpenRouter, one provider interface
src/server/build/  spec, prompts, agent loop, scaffold, verify, security scan, docs, pipeline, templates
templates/         files scaffolded into every generated MCP server
web/               React 19 + Vite UI (built to web/dist)
scripts/           stub-ollama.ts (dev only), bundle-server.mjs (Windows sidecar staging)
test/              vitest tests, stub LLM server and scripted builder
```

## License

MIT. See [LICENSE](LICENSE).
