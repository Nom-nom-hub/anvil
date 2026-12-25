export interface StatusStep {
  key: string;
  status: string;
}

export interface StatusFeedItem {
  kind: string;
  status?: string;
  title?: string;
}

export interface BuildStatusInput {
  status: "idle" | "running" | "ready" | "needs_review" | "failed";
  building: boolean;
  steps: StatusStep[];
  feed: StatusFeedItem[];
}

function commandLabel(item: StatusFeedItem): string {
  const title = (item.title ?? "").toLowerCase();
  if (title.includes("install")) return "Installing dependencies";
  if (title.includes("typescript") || title.includes("build")) return "Building the project";
  if (title.includes("test")) return "Running tests";
  return "Running commands";
}

/**
 * One plain sentence for the single build status line: what is happening right now.
 * Derived from the real build steps and the real command activity in the feed.
 */
export function buildStatusLine(input: BuildStatusInput): string {
  const { status, building, steps, feed } = input;
  if (status === "failed") return "Build failed";
  if (status === "ready") return "Done";
  if (status === "needs_review") return "Done — needs review";
  if (status === "idle" && !building) return "Ready to build";

  const running = steps.find((step) => step.status === "running");
  if (!running) return "Starting the build";
  switch (running.key) {
    case "spec":
      return "Generating the tool spec";
    case "implementation":
      return "Writing the project files";
    case "tests": {
      let lastCommand = -1;
      for (let index = feed.length - 1; index >= 0; index -= 1) {
        if (feed[index]?.kind === "command") {
          lastCommand = index;
          break;
        }
      }
      if (lastCommand < 0) return "Installing dependencies";
      const command = feed[lastCommand];
      const label = commandLabel(command);
      if (command.status === "run") return label;
      if (command.status === "ok") {
        if (label === "Installing dependencies") return "Building the project";
        if (label === "Building the project") return "Running tests";
        return "Checking the test results";
      }
      const later = feed.slice(lastCommand + 1).some((item) => item.kind === "model" || item.kind === "attempt");
      return later ? "Fixing the build errors" : label;
    }
    case "security":
      return "Reviewing security";
    case "docs":
      return "Writing docs and packaging";
    default:
      return "Working";
  }
}
