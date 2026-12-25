# Anvil for Windows (v0.3.5)

Anvil is a local desktop app that builds and verifies MCP servers with your own model API.
Nothing is sent anywhere except the model provider you choose.

## Download

You do not need this zip to install Anvil. The release has the installers as separate files:

| File | What it is |
| --- | --- |
| `Anvil-Setup.exe` | The Windows installer under a stable name. Same file as `Anvil_0.3.5_x64-setup.exe`. |
| `Anvil_0.3.5_x64-setup.exe` | NSIS installer for Windows 10 and Windows 11 (x64). Installs for the current user and adds a Start menu entry. |
| `Anvil_0.3.5_x64_en-US.msi` | MSI package for the same app, for managed or scripted installs. |
| `anvil-windows.zip` | The NSIS installer, the MSI, a portable copy and this README. |

The portable copy is `portable/Anvil.exe` plus `portable/server/`. Keep the `server` folder next to
`Anvil.exe` and run `Anvil.exe`. The `server` folder includes `templates`, which Anvil needs to
create a new server project.

The build is unsigned. Windows SmartScreen may show "Windows protected your PC" the first time:
choose **More info**, then **Run anyway**.

## Install and run

1. Run `Anvil-Setup.exe` (or `Anvil_0.3.5_x64-setup.exe`) and follow the installer.
2. Open **Anvil** from the Start menu.
3. The window opens maximized, with the normal Windows title bar and no sidebar. A dark
   "Starting Anvil…" screen appears at once. The window then opens the app with one toolbar row
   at the top (plain-text tabs and the engine status). It only opens the app after the local
   server has answered and reported that its project template files are present. On a slow first
   start this can take a while; the screen shows how long it has waited.
4. Before the server starts, Anvil checks every project template file under `server/templates`
   against the full set built into `Anvil.exe` and restores any missing or incomplete file. If a
   template still cannot be written, the window names the missing file(s) and offers **Repair**,
   never a raw path. If the server cannot start for another reason, the window says what happened
   in one sentence, shows the path of the log file (`%USERPROFILE%\Anvil\logs\backend.log`), and
   offers **Repair**, **Retry** and **Quit**. Press **Repair** for missing template files, press
   **Retry** after fixing another cause, or open the log file and check the last lines.
5. Open **Model API** and connect a model:
   - **Ollama local**: install Ollama for Windows, run `ollama serve`, then press **Test connection**. It uses `http://127.0.0.1:11434` and needs no key.
   - **Ollama Cloud**: paste your API key from ollama.com, pick or type a model, then press **Test connection**. It uses `https://ollama.com/v1`.
   - **Anthropic, OpenAI, OpenRouter**: optional. Enter the base URL, key and model.
6. Open **New server**, describe the server, and press **Build production server**. Briefs over 8 MB work; the box accepts up to 32 MB of text, shows the live size and states the 32 MB limit in plain words.
7. Watch the **live feed** while the build runs. It is a full-width panel at the bottom of the build screen with real reading height; on a narrow window it stays at the bottom and takes most of the height. It follows new lines by itself, shows **Jump to latest** when you scroll up, and resumes following when you press it or scroll back to the bottom. A finished or failed build keeps the feed where it is. The feed shows when the model is thinking or waiting, the model's text, every tool call, each file write as its own compact line with its path, and every command with its exit code and output. Every feed entry shows when it started and how long it took, with no blank durations. Slow models have no time limit: while waiting, the header shows `Working, 12m 40s` and a **Stop** button; only Stop cancels.
8. Open **What this build does** in the top toolbar to see each public-site claim with a **Working** or **Not yet** label and one line of what is true today.

To remove a server, open **Servers**, press **Delete** on its row, and confirm. Anvil removes only that server's folder from your Anvil data folder.

The app needs the WebView2 runtime. Windows 11 already has it. On Windows 10 the installer
downloads it if it is missing.

## In-app updates

On launch, and when you press **Check for updates** on the Model API screen, Anvil asks GitHub for the latest release. If a newer version exists, a small bar under the toolbar says "Anvil <version> is ready" with the size and an **Update** button. Press **Update** to download the installer (you see a progress bar and can press **Cancel**). Anvil checks the file, waits for the old backend and `Anvil.exe` to exit, runs the new installer silently with `/S /UPDATE`, closes, and opens the new version by itself. Your servers, models and keys stay in `%USERPROFILE%\Anvil` and in Windows Credential Manager. Anvil never installs an update unless you press **Update**.

## What changed in v0.3.5

- The tool-file prompt now states the exact scaffold helper signatures and shapes, including `readLocalFile(relativePath: string, maxChars = 8000): { path: string; content: string; truncated: boolean }` with the rule to use `.content` and a worked example line for reading a data file. The fix and Add a tool prompts state the same helper rule.
- Before verification, Anvil scans every generated tool file for known `readLocalFile` helper misuse and repairs a missing `.content` directly without a model call. It also runs a set-wide check over all generated tool files so remaining helper misuse is caught and fixed before the first verification.
- The fix step can read files first, gets the read contents shown back in the same fix step, and then edits in up to two model calls. A read-only reply no longer uses up a fix attempt. An empty fix gets one immediate retry with the file contents and exact error; the same-error stop applies only after a real file change failed.
- Includes all v0.3.4 changes: the full-width live feed with follow and Jump to latest, no model or build time limit, and the broader Add a tool parser.

## What changed in v0.3.4

- The live build feed moved from the narrow right panel to a full-width panel at the bottom of the build screen. The top area keeps the brief and generated project cards and takes the rest of the height; on a narrow window the feed stays at the bottom and takes most of the height. The dark look, colours and toolbar are unchanged.
- The feed follows new lines by itself. Scrolling up stops following and shows a small **Jump to latest** line at the bottom of the feed. Pressing it or scrolling back to the bottom resumes following. A finished or failed build leaves the feed where it is.
- Removed every timeout and cutoff on model requests and build waits. While waiting, a plain timer shows `Working, 12m 40s` and a **Stop** button; only Stop cancels the active model request or child command. A request that dies on its own shows the real reason once. The 60-second limit stays only on **Test this server**.
- **Add a tool** now accepts a fenced code block, prose before and after the file, one file or a whole patch, and a file whose first line is not an import. The request states the exact format, hyphenated tool names are normalized to snake_case, and parse failures retry up to three more real model calls with the failed reply quoted. If all three retries fail, one plain line says what the model sent back; the old files stay untouched until **Save tool**.
- Includes all v0.3.3 changes: embedded templates with restore and Repair, exact tool paths with repair and hard import gates, and real stdio startup and tools/list errors.

## What changed in v0.3.3

- Fixed missing server template files on Windows installs and updates. Every template file is now embedded in `Anvil.exe`; a startup self-check restores any missing or incomplete file under `server/templates` from that copy. If a template still cannot be found, the app names what is missing and shows a **Repair** button, never a raw path mid-build. Updates wait for the old backend and app to exit before running the installer with `/S /UPDATE`. CI now compares the shipped template list with the installed list for a fresh install in `%LOCALAPPDATA%\Anvil` and for an update over an older partial install.
- Fixed missing tool files during a build. Each tool is saved as its own file with the exact name `src/registry.ts` imports. If the model drifts to another name or folder, or never writes a file, the build repairs it from the spec without spending a retry. Every relative import under `src/` is a hard gate before a build is called done. The next attempt gets the exact compiler file and line, and if the same error repeats the build stops plainly and names the missing file and project folder.
- Fixed bare `Connection closed` errors. When a server stops on start, fails the handshake or crashes during `tools/list`, **Test this server** and the build report show the real stderr last lines and the exit code. A generated server must start and answer `tools/list` during the build, before the build is called done.
- Includes everything from v0.3.2: strict output schemas, 32 MB briefs and the Working claims. No other new features; the pages, toolbar and dark look stay as they are.

## What changed in v0.3.2

- Every generated tool declares a strict zod output schema. The build writes it, `tools/list` returns it, the server returns matching `structuredContent`, and **Test this server** says whether each real reply fits its output schema.
- Briefs over 8 MB work: the **New server** box accepts up to 32 MB of text, shows the live size and states the 32 MB limit next to the box.
- The **What this build does** page marks both claims **Working**. No claim stays **Not yet**.
- No other new server features. The existing pages, toolbar and dark look stay as they are.

## What changed in v0.3.1

- Every file write is its own feed line with its path. Starter files, the spec, registry, docs and model writes each get one compact WRITE line; the grouped Scaffold and Write docs lines are gone.
- Every feed entry shows when it started and how long it took, with no blank durations.
- Release notes show a SHA-256 checksum for each of the four Windows files. The release job computes each checksum from its release asset and fails if a file is missing, empty or has no checksum line in the release notes.
- The **What this build does** page marks those three claims **Working**. Output schemas and briefs over 8 MB stay **Not yet**.
- No server features change. The existing pages, toolbar and dark look stay as they are.

## What changed in v0.3.0

- New **What this build does** tab in the top toolbar. It lists each public-site claim about the app in plain words, with a **Working** or **Not yet** label and one short line of what is true in this build.
- Five claims were marked **Not yet** at that release: JSON schemas on outputs (inputs only), briefs of any length (the local server refuses a request body over 8 MB), every file write path in the feed (starter files were grouped as one Scaffold entry), a duration on every feed entry, and a checksum for every release file (release notes showed the zip SHA-256 only). v0.3.1 closes the last three.
- No server features change. The existing pages and the dark look stay as they are; the new page is plain read-only text.

## What changed in v0.2.9

- **Test this server** on a built server's Tools page. Press **Test this server** and Anvil starts the built server the same way Claude Desktop or Cursor does: the real start command and env block from the client entry, over stdio, in the server's folder. It performs the MCP handshake, asks for the tool list, and calls each tool with its stored example input (or the smallest input its schema allows).
- A short summary sits at the top, such as "5 tools, 4 answered, 1 needs a key". Under it, each tool has one line with a check or cross and one plain reason. A tool that needs a key that is not saved, or an input you must give, is skipped with a plain reason.
- If the server stops on start or fails the handshake, one plain line names what the server printed (for example "The server stopped on start: cannot find module ws.") and **Copy details** copies the full details. Raw server output stays behind **Show details**, never shown by default.
- Saved keys go only in the env block. They are masked on screen and in the details text, and never written to the build log.
- A run stops after 60 seconds with one plain line. The server process is closed before the result returns.
- The toolbar, dark look, one-line build status and page layout are unchanged.

## What changed in v0.2.8

- **Use this server works for keyed servers too.** The entry written to Claude Desktop, Cursor or VS Code now has an `env` block with the server's saved keys, read from Anvil's saved key store. The real key is written only into that app's config file and never into logs. The copyable entry shows the variable name with a masked value, and a plain line says the real key is written into the entry.
- If a required key is not saved yet, one plain line names the missing key and Anvil still writes the entry without it.
- **Export** on a built server (on its Servers row and on the Tools page) writes one zip next to its folder: `<slug>-export.zip` in your Anvil `servers` folder. It holds the server source, manifest, tools, tests and docs, with no keys, no dependencies and no build output.
- **Import** on the Servers list takes such a zip. Anvil installs and builds it, then adds it as a new server marked `imported`. If a server with that name already exists, the new folder gets a fresh name such as `<slug>-2`. A bad or unrelated zip shows one plain line and creates nothing. Imported servers open, list tools and work with **Use this server** like any other server.
- The toolbar, dark look, one-line build status and page layout are unchanged. The test suite adds SSR checks for the masked env line and the export and import buttons.

## What changed in v0.2.7

- **Add a tool** on a built server's Tools page. Press **Add a tool**, write one plain sentence about what the new tool should do (for example "look up a city's current weather") and press **Write the tool**. The model gets the existing server's manifest, current tools, runtime helpers and file tree. It writes one new tool file and adds it to the tool registry without touching the other tools. Anvil compiles the server in a hidden staging folder, starts it, lists tools to confirm the new tool is there, and calls it once when it needs no key.
- If the tool needs a key that is not saved, one plain line says so and the tool is still kept. **Save tool** writes the new tool, the registry change and a patch version bump, rebuilds, and adds a before/after entry to the heal log under `%USERPROFILE%\Anvil\heals\<slug>`. The new tool then shows a **new** mark next to the tools that were already there.
- If the build, the tool list or the first call fails, the old files stay byte for byte and one plain line gives the reason. Nothing in the live server changes before **Save tool**.
- **Starter recipes** under the sentence box on **New server**: **Plain server** plus five real no-key recipes (Notes, Calculator, Date and time, Read local files, Random picker). Picking one fills the sentence box with a real, editable sentence. It does not create files or a server until you press **Build production server**.
- The toolbar, dark look, one-line build status and page layout are unchanged. The test suite adds SSR checks for the Add a tool panel and the recipe row.

## What changed in v0.2.6

- **Use this server** on a built server's Tools page. Press the button to open a short panel with three targets: Claude Desktop, Cursor and VS Code. Pick a target and Anvil finds the app's config file, creates it if it is missing, and merges the server entry into `mcpServers` without touching other servers. An existing file is backed up next to itself as `<name>.backup-<date>` before writing. The entry uses the `node` command and the real absolute path of the server's launch script (`dist\server.js` inside the server folder).
- The panel shows the exact entry as copyable text, a plain line that the app must be restarted, and a **Copy config** button. If the target app's folder is missing, one plain line says so and Anvil never creates a wrong folder. If the config file cannot be parsed, Anvil does not rewrite it: it says so and shows the entry to copy.
- The target config files are `%APPDATA%\Claude\claude_desktop_config.json` for Claude Desktop, `%USERPROFILE%\.cursor\mcp.json` for Cursor, and `%APPDATA%\Code\User\mcp.json` for VS Code.
- **Try a tool** on the Tools page. The selected tool's real schema becomes simple inputs: text, number, true/false, and a JSON box for anything else. Press **Run** to call the built server over MCP stdio. The real result shows in the build-feed style with status, call duration and the **Untrusted text in result** chip when flagged. A missing required field shows one plain line, not a raw error.
- The toolbar, dark look, one-line build status and page layout are unchanged.

## What changed in v0.2.5

- Built servers can heal themselves when the outside API changes shape. On **Servers**, press **Check this server** on a built server. Anvil runs the server's own test calls against the real API with the saved key and records what comes back. If a call fails in a way that looks like a schema or endpoint change (400/404/422, a renamed field, missing response fields, or a new required header), a plain line names the tool and the changed field and shows **Fix this server**.
- **Fix this server** sends the tool source, the failing call and the real response to the model and asks for the smallest patch. The patch is compiled and tested in a hidden staging folder against the real API before anything is saved. If the test passes, **Save fix** rewrites the server files, bumps the server's own version patch and logs the before and after of every changed file under `%USERPROFILE%\Anvil\heals\<slug>` so **Undo fix** can restore it. If the fix fails, the old file stays byte for byte. Anvil never rewrites a server silently.
- Tool output that goes back into the model is scanned for instruction-like text ("ignore previous instructions", "system:", "you are now", requests to read a file or send data, and long prompt-like blocks). Suspicious output is wrapped in a clear untrusted-data boundary without removing any data, and the feed shows a small **Untrusted text in result** chip on that call. No data is stripped and no new dependency is added.
- The toolbar, dark look, one-line build status and page layout are unchanged.

## What changed in v0.2.4

- The app can update itself from inside the app (see above).
- Fixed: the model dropdown on Model API did not open. The provider and model pickers are now plain dropdown lists that open with a click or the keyboard. Picking a model saves it at once, so it stays selected after a restart and the next call uses it. New server also has a model dropdown.
- The New server screen no longer shows the "What 'production' adds" list. Generated servers still get strict schemas, annotations, typed errors, retries, keychain secrets and the security tests.
- The build screen shows one live status line ("Generating the tool spec", "Writing the project files", "Installing dependencies", "Running tests", "Done") instead of the numbered 1-5 list. The build log stays below it and scrolls.
- **Run tests** is only on Inspector & tests. **Export bundle** is only on Package.

## What changed in v0.2.3

- The installed app now ships `templates` inside its `server` folder (portable copy, NSIS install and MSI). The server finds its template files from its own code path, never from the working folder or the exe folder. This fixes the "ENOENT ... templates\project\vitest.config.ts" build failure in v0.2.2.
- `/api/health` reports `templates: { ok, path, files, missing }`. The app and the Windows check both require `templates.ok=true` before the app opens.
- The fake in-app title bar and the website-style left sidebar are gone. The real Windows title bar is the only one, one compact toolbar row holds the six plain-text tabs and the engine status, and the window opens maximized. The real title follows the page ("Anvil — new server", "Anvil — servers", and so on).
- If a build fails for a local reason, the feed and the error panel show one plain sentence, for example "Anvil could not start the project template. A file it needs is missing from the install. Reinstall Anvil." The file path stays in the log file (`%USERPROFILE%\Anvil\logs\backend.log`). Model and API errors are still shown as they are.
- The release has the installers as separate files (`Anvil-Setup.exe`, `Anvil_0.2.3_x64-setup.exe`, `Anvil_0.2.3_x64_en-US.msi`), so you do not need to unpack the zip.

## Where your data is

- `%USERPROFILE%\Anvil\servers\<slug>`: each generated MCP server project.
- `%USERPROFILE%\Anvil\heals\<slug>`: the last check result, add-tool state and the before/after log of every saved heal fix and added tool.
- `%USERPROFILE%\Anvil\config.json`: the selected provider, base URL and model. No keys.
- `%USERPROFILE%\Anvil\logs\backend.log`: startup steps and the backend's own output. Send this
  file if you report a start-up problem.
- Keys go to Windows Credential Manager. If the keychain is not reachable, Anvil falls back to
  `%USERPROFILE%\Anvil\secrets.json` with owner-only permissions.

## Uninstall

Use **Settings > Apps > Anvil > Uninstall**, or run `Uninstall Anvil.exe` from the install folder.
Your servers in `%USERPROFILE%\Anvil` are kept. Delete that folder yourself if you no longer need them.

## Verify the download (optional)

The release notes list a SHA-256 checksum for each of the four Windows files. Check a downloaded file with:

```powershell
Get-FileHash .\Anvil-Setup.exe -Algorithm SHA256
Get-FileHash .\Anvil_0.3.5_x64-setup.exe -Algorithm SHA256
Get-FileHash .\Anvil_0.3.5_x64_en-US.msi -Algorithm SHA256
Get-FileHash .\anvil-windows.zip -Algorithm SHA256
```
