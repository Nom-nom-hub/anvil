import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** Raw bytes kept from each output stream for failure details (tail). */
export const MAX_RAW_BYTES = 32 * 1024;

function captureChunk(chunks: Buffer[], chunk: Buffer): void {
  chunks.push(Buffer.from(chunk));
  let total = chunks.reduce((sum, item) => sum + item.length, 0);
  while (total > MAX_RAW_BYTES && chunks.length > 1) {
    const removed = chunks.shift();
    total -= removed?.length ?? 0;
  }
  if (chunks.length === 1 && chunks[0]!.length > MAX_RAW_BYTES) chunks[0] = chunks[0]!.subarray(chunks[0]!.length - MAX_RAW_BYTES);
}

/**
 * Spawns a generated server over stdio with real pipes, captures stdout and stderr
 * and always cleans up the child process and its children.
 */
export class ServerStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  spawnError: NodeJS.ErrnoException | null = null;
  private child: ChildProcess | null = null;
  private closing: Promise<void> | null = null;
  private readonly readBuffer = new ReadBuffer({ maxBufferSize: 4 * 1024 * 1024 });
  private readonly stdoutChunks: Buffer[] = [];
  private readonly stderrChunks: Buffer[] = [];

  constructor(
    private readonly params: {
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
    },
  ) {}

  get stdoutText(): string {
    return Buffer.concat(this.stdoutChunks).toString("utf8");
  }

  get stderrText(): string {
    return Buffer.concat(this.stderrChunks).toString("utf8");
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let child: ChildProcess;
      try {
        child = spawn(this.params.command, this.params.args, {
          cwd: this.params.cwd,
          env: this.params.env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
          detached: process.platform !== "win32",
        });
      } catch (error) {
        this.spawnError = error as NodeJS.ErrnoException;
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.child = child;
      child.once("error", (error) => {
        this.spawnError = error as NodeJS.ErrnoException;
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
      child.once("spawn", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        captureChunk(this.stdoutChunks, chunk);
        try {
          this.readBuffer.append(chunk);
          this.drainMessages();
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
          void this.close();
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        captureChunk(this.stderrChunks, chunk);
      });
      child.stdin?.on("error", () => undefined);
      child.once("close", (code, signal) => {
        this.exitInfo = { code, signal };
        if (!settled) {
          settled = true;
          reject(new Error("The server stopped before it started."));
        }
        this.onclose?.();
      });
    });
  }

  private drainMessages(): void {
    while (true) {
      const message = this.readBuffer.readMessage();
      if (message === null) break;
      this.onmessage?.(message);
    }
  }

  send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(new Error("The server is not running."));
    }
    return new Promise((resolve, reject) => {
      try {
        stdin.write(serializeMessage(message), (error) => {
          if (error) reject(error);
          else resolve();
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): Promise<void> {
    if (!this.closing) this.closing = this.doClose();
    return this.closing;
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (!this.child || this.exitInfo || this.spawnError) return Promise.resolve(Boolean(this.exitInfo));
    const child = this.child;
    return new Promise((resolve) => {
      let finished = false;
      const onClose = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        child.off("close", onClose);
        resolve(Boolean(this.exitInfo));
      }, ms);
      child.once("close", onClose);
    });
  }

  private killTree(force: boolean): void {
    const child = this.child;
    const pid = child?.pid;
    if (!child || !pid || this.exitInfo) return;
    if (process.platform === "win32") {
      try {
        const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        if (result.error || result.status !== 0) child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process already left.
        }
      }
      return;
    }
    try {
      process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
    } catch {
      try {
        child.kill(force ? "SIGKILL" : "SIGTERM");
      } catch {
        // The process already left.
      }
    }
  }

  private async doClose(): Promise<void> {
    this.readBuffer.clear();
    const child = this.child;
    if (!child || this.exitInfo || this.spawnError) return;
    try {
      child.stdin?.end();
    } catch {
      // stdin may already be closed.
    }
    if (await this.waitForExit(400)) return;
    if (process.platform === "win32") {
      this.killTree(true);
      await this.waitForExit(1500);
      return;
    }
    this.killTree(false);
    if (await this.waitForExit(300)) return;
    this.killTree(true);
    await this.waitForExit(1000);
  }
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

export function maskSecrets(text: string, secrets: string[] = []): string {
  let output = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) output = output.split(secret).join("********");
  }
  return output;
}

export function oneLine(text: string, max = 320): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

/** Last meaningful lines of server output, with secrets masked and ANSI removed. */
export function tailOutput(raw: string, secrets: string[] = [], maxLines = 6, maxChars = 1600): string {
  const lines = maskSecrets(stripAnsi(raw), secrets)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return "";
  let tail = lines.slice(-maxLines).join("\n");
  if (tail.length > maxChars) tail = tail.slice(tail.length - maxChars);
  return tail.trim();
}

export function exitPhrase(transport: ServerStdioTransport | null): string {
  const info = transport?.exitInfo;
  if (!info) return "";
  if (typeof info.code === "number") return `exit code ${info.code}`;
  if (info.signal) return `signal ${info.signal}`;
  return "an unknown exit";
}

/** Plain explanation for known local causes found in the server output. */
export function knownLocalCause(text: string): string | null {
  const clean = stripAnsi(text);
  const moduleMissing = /Cannot find module ['"`]([^'"`]+)['"`]/.exec(clean);
  if (moduleMissing) return `The server needs a module that is missing: Cannot find module '${moduleMissing[1]}'.`;
  const packageMissing = /Cannot find package ['"`]([^'"`]+)['"`]/.exec(clean);
  if (packageMissing) return `The server needs a package that is missing: Cannot find package '${packageMissing[1]}'.`;
  const templateMissing = /Anvil could not find the project template file ([^\s.]+)/i.exec(clean);
  if (templateMissing) return `A project template file is missing: ${templateMissing[1]}.`;
  return null;
}

export function isConnectionClosed(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Connection closed|Not connected|MCP error -32000/i.test(message);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Turns a start, handshake or tools/list failure into owner words: what failed,
 * the real stderr tail, and the exit code when the process exited.
 */
export function plainServerFailure(
  transport: ServerStdioTransport | null,
  error: unknown,
  options: { secrets?: string[]; whileListing?: boolean } = {},
): string {
  const secrets = options.secrets ?? [];
  if (transport?.spawnError) {
    if (transport.spawnError.code === "ENOENT") return "The server could not start: the program was not found.";
    return `The server could not start: ${oneLine(maskSecrets(transport.spawnError.message, secrets))}.`;
  }
  const stderrTail = tailOutput(transport?.stderrText ?? "", secrets, 8);
  const stdoutTail = stderrTail.length > 0 ? "" : tailOutput(transport?.stdoutText ?? "", secrets, 4);
  const outputTail = stderrTail || stdoutTail;
  const cause = knownLocalCause(transport?.stderrText ?? "") ?? knownLocalCause(transport?.stdoutText ?? "");
  const exit = exitPhrase(transport);
  const exited = Boolean(transport?.exitInfo);
  const closed = isConnectionClosed(error);

  if (exited) {
    const action = options.whileListing ? "stopped before it listed its tools" : "stopped before it finished starting";
    const parts = [`The server ${action} (${exit}).`];
    if (cause) parts.push(cause);
    if (outputTail) parts.push(`Last lines from the server:\n${outputTail}`);
    else if (!closed) parts.push(oneLine(errorText(error), 1200));
    return parts.join(" ");
  }
  if (cause || outputTail || closed) {
    const parts = [options.whileListing ? "The server did not finish tools/list." : "The server did not finish the MCP handshake."];
    if (cause) parts.push(cause);
    if (outputTail) parts.push(`Last lines from the server:\n${outputTail}`);
    else if (!closed) parts.push(oneLine(errorText(error), 1200));
    return parts.join(" ");
  }
  return errorText(error);
}
