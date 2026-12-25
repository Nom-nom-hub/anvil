# Anvil for Windows (v0.2.1)

Anvil is a local desktop app that builds and verifies MCP servers with your own model API.
Nothing is sent anywhere except the model provider you choose.

## What is in this zip

| File | What it is |
| --- | --- |
| `Anvil_0.2.1_x64-setup.exe` | NSIS installer for Windows 10 and Windows 11 (x64). Installs for the current user and adds a Start menu entry. |
| `Anvil_0.2.1_x64_en-US.msi` | MSI package for the same app, for managed or scripted installs. |
| `portable/Anvil.exe` + `portable/server/` | Portable copy. Keep the `server` folder next to `Anvil.exe` and run `Anvil.exe`. |

The build is unsigned. Windows SmartScreen may show "Windows protected your PC" the first time:
choose **More info**, then **Run anyway**.

## Install and run

1. Run `Anvil_0.2.1_x64-setup.exe` and follow the installer.
2. Open **Anvil** from the Start menu.
3. The window starts the local Anvil backend by itself, then shows the app.
4. Open **Model API** and connect a model:
   - **Ollama local**: install Ollama for Windows, run `ollama serve`, then press **Test connection**. It uses `http://127.0.0.1:11434` and needs no key.
   - **Ollama Cloud**: paste your API key from ollama.com, pick or type a model, then press **Test connection**. It uses `https://ollama.com/v1`.
   - **Anthropic, OpenAI, OpenRouter**: optional. Enter the base URL, key and model.
5. Open **New server**, describe the server, and press **Build production server**. The brief can be as long as you need.
6. Watch the **live feed** while the build runs. It shows when the model is thinking or waiting, the model's text, every tool call, every file write, every command with its result, and the time each step took.

To remove a server, open **Servers**, press **Delete** on its row, and confirm. Anvil removes only that server's folder from your Anvil data folder.

The app needs the WebView2 runtime. Windows 11 already has it. On Windows 10 the installer
downloads it if it is missing.

## Where your data is

- `%USERPROFILE%\Anvil\servers\<slug>`: each generated MCP server project.
- `%USERPROFILE%\Anvil\config.json`: the selected provider, base URL and model. No keys.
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
