import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  output: string;
  timedOut: boolean;
}

export interface RunOptions {
  cwd: string;
  /** No default limit: a build command runs until it exits or the caller aborts it. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Builds the environment for a child command. CI markers are removed on purpose:
 * the generated project's tests must run as a local run, so vitest is allowed to
 * write new snapshot files on the first run (it refuses to do that when CI is set).
 */
function childEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, NO_COLOR: "1", FORCE_COLOR: "0" };
  for (const key of [
    "CI",
    "CONTINUOUS_INTEGRATION",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "BUILDKITE",
    "CIRCLECI",
    "TRAVIS",
    "JENKINS_URL",
    "TEAMCITY_VERSION",
    "TF_BUILD",
    "BITBUCKET_COMMIT",
    "CODEBUILD_BUILD_ARN",
    "APPVEYOR",
    "DRONE",
  ]) {
    delete env[key];
  }
  return env;
}

/**
 * Runs a command in a project folder, streams its output line by line and stops it when
 * the caller aborts or when an explicit timeout is set. With neither, it runs until the
 * command exits. npm and node are invoked through the shell on Windows because .cmd shims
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
        env: childEnv(options.env),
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

    const killChild = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already gone.
      }
      if (isWindows && child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      }
    };
    const onAbort = (): void => killChild();
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const timer =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, options.timeoutMs)
        : undefined;
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (error) => {
      cleanup();
      resolve({ code: 1, output: `${output}\n${error.message}`, timedOut });
    });
    child.on("close", (code) => {
      cleanup();
      if (pending.trim().length > 0) options.onLine?.(stripAnsi(pending).trim());
      resolve({ code: timedOut ? 124 : (code ?? 1), output: stripAnsi(output), timedOut });
    });
  });
}
