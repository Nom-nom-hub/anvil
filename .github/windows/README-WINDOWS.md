# Anvil for Windows (v0.2.3)

Anvil is a local desktop app that builds and verifies MCP servers with your own model API.
Nothing is sent anywhere except the model provider you choose.

## Download

You do not need this zip to install Anvil. The release has the installers as separate files:

| File | What it is |
| --- | --- |
| `Anvil-Setup.exe` | The Windows installer under a stable name. Same file as `Anvil_0.2.3_x64-setup.exe`. |
| `Anvil_0.2.3_x64-setup.exe` | NSIS installer for Windows 10 and Windows 11 (x64). Installs for the current user and adds a Start menu entry. |
| `Anvil_0.2.3_x64_en-US.msi` | MSI package for the same app, for managed or scripted installs. |
| `anvil-windows.zip` | The NSIS installer, the MSI, a portable copy and this README. |

The portable copy is `portable/Anvil.exe` plus `portable/server/`. Keep the `server` folder next to
`Anvil.exe` and run `Anvil.exe`. The `server` folder includes `templates`, which Anvil needs to
create a new server project.

The build is unsigned. Windows SmartScreen may show "Windows protected your PC" the first time:
choose **More info**, then **Run anyway**.

## Install and run

1. Run `Anvil-Setup.exe` (or `Anvil_0.2.3_x64-setup.exe`) and follow the installer.
2. Open **Anvil** from the Start menu.
3. The window opens maximized, with the normal Windows title bar and no sidebar. A dark
   "Starting Anvil…" screen appears at once. The window then opens the app with one toolbar row
   at the top (plain-text tabs and the engine status). It only opens the app after the local
   server has answered and reported that its project template files are present. On a slow first
   start this can take a while; the screen shows how long it has waited.
4. If the server cannot start, the window says what happened in one sentence, shows the path of
   the log file (`%USERPROFILE%\Anvil\logs\backend.log`), and offers **Retry** and **Quit**.
   Press **Retry** after fixing the cause, or open the log file and check the last lines.
5. Open **Model API** and connect a model:
   - **Ollama local**: install Ollama for Windows, run `ollama serve`, then press **Test connection**. It uses `http://127.0.0.1:11434` and needs no key.
   - **Ollama Cloud**: paste your API key from ollama.com, pick or type a model, then press **Test connection**. It uses `https://ollama.com/v1`.
   - **Anthropic, OpenAI, OpenRouter**: optional. Enter the base URL, key and model.
6. Open **New server**, describe the server, and press **Build production server**. The brief can be as long as you need.
7. Watch the **live feed** while the build runs. It shows when the model is thinking or waiting, the model's text, every tool call, every file write, every command with its result, and the time each step took.

To remove a server, open **Servers**, press **Delete** on its row, and confirm. Anvil removes only that server's folder from your Anvil data folder.

The app needs the WebView2 runtime. Windows 11 already has it. On Windows 10 the installer
downloads it if it is missing.

## What changed in v0.2.3

- The installed app now ships `templates` inside its `server` folder (portable copy, NSIS install and MSI). The server finds its template files from its own code path, never from the working folder or the exe folder. This fixes the "ENOENT ... templates\project\vitest.config.ts" build failure in v0.2.2.
- `/api/health` reports `templates: { ok, path, files, missing }`. The app and the Windows check both require `templates.ok=true` before the app opens.
- The fake in-app title bar and the website-style left sidebar are gone. The real Windows title bar is the only one, one compact toolbar row holds the six plain-text tabs and the engine status, and the window opens maximized. The real title follows the page ("Anvil — new server", "Anvil — servers", and so on).
- If a build fails for a local reason, the feed and the error panel show one plain sentence, for example "Anvil could not start the project template. A file it needs is missing from the install. Reinstall Anvil." The file path stays in the log file (`%USERPROFILE%\Anvil\logs\backend.log`). Model and API errors are still shown as they are.
- The release has the installers as separate files (`Anvil-Setup.exe`, `Anvil_0.2.3_x64-setup.exe`, `Anvil_0.2.3_x64_en-US.msi`), so you do not need to unpack the zip.

## Where your data is

- `%USERPROFILE%\Anvil\servers\<slug>`: each generated MCP server project.
- `%USERPROFILE%\Anvil\config.json`: the selected provider, base URL and model. No keys.
- `%USERPROFILE%\Anvil\logs\backend.log`: startup steps and the backend's own output. Send this
  file if you report a start-up problem.
- Keys go to Windows Credential Manager. If the keychain is not reachable, Anvil falls back to
  `%USERPROFILE%\Anvil\secrets.json` with owner-only permissions.

## Uninstall

Use **Settings > Apps > Anvil > Uninstall**, or run `Uninstall Anvil.exe` from the install folder.
Your servers in `%USERPROFILE%\Anvil` are kept. Delete that folder yourself if you no longer need them.

## Verify the download (optional)

The SHA-256 of `anvil-windows.zip` is printed in the release notes:

```powershell
Get-FileHash .\anvil-windows.zip -Algorithm SHA256
```
