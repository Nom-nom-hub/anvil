import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  output: string;
  timedOut: boolean;
}

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  onLine?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Runs a command in a project folder, streams its output line by line and enforces a
 * timeout. npm and node are invoked through the shell on Windows because .cmd shims
 * cannot be spawned directly.
 */
export function runCommand(command: string, args: string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    const isWindows = process.platform === "win32";
    const quote = (value: string) => (isWindows && /[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
    let child;
    try {
      child = spawn(command, isWindows ? args.map(quote) : args, {
        cwd: options.cwd,
        // CI is removed on purpose: vitest must be allowed to write new snapshot files on the first run.
        env: { ...process.env, ...options.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "" },
        shell: isWindows,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ code: 1, output: error instanceof Error ? error.message : String(error), timedOut: false });
      return;
    }

    let output = "";
    let timedOut = false;
    let pending = "";

    const flush = (chunk: string) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const raw of lines) {
        const line = stripAnsi(raw).replace(/\s+$/, "");
        if (line.length > 0) options.onLine?.(line);
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
      flush(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      output += chunk;
      flush(chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already gone.
      }
      if (isWindows && child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      }
    }, options.timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, output: `${output}\n${error.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (pending.trim().length > 0) options.onLine?.(stripAnsi(pending).trim());
      resolve({ code: timedOut ? 124 : (code ?? 1), output: stripAnsi(output), timedOut });
    });
  });
}
