import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FEED_FOLLOW_THRESHOLD_PX, formatWorkingTime, isAtFeedBottom } from "../web/src/feed-follow.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const buildScreen = read("web/src/screens/BuildScreen.tsx");
const css = read("web/src/styles.css") + "\n" + read("web/src/ui.css");

describe("live feed follow and Jump to latest", () => {
  it("treats only the bottom of the feed (within a small threshold) as following", () => {
    expect(FEED_FOLLOW_THRESHOLD_PX).toBeGreaterThan(0);
    expect(isAtFeedBottom(1000, 500, 500)).toBe(true);
    expect(isAtFeedBottom(1000, 490, 500)).toBe(true);
    expect(isAtFeedBottom(1000, 300, 500)).toBe(false);
    expect(isAtFeedBottom(1000, 0, 500)).toBe(false);
  });

  it("formats the plain running timer", () => {
    expect(formatWorkingTime(0)).toBe("0s");
    expect(formatWorkingTime(5_900)).toBe("5s");
    expect(formatWorkingTime(760_000)).toBe("12m 40s");
    expect(formatWorkingTime(3_723_000)).toBe("1h 2m 3s");
  });

  it("auto-scrolls on new feed lines only while following, stops on scroll up, and resumes on Jump or scroll to bottom", () => {
    expect(buildScreen).toContain("if (followingRef.current) scrollToLatest();");
    expect(buildScreen).toContain("}, [feed]);");
    expect(buildScreen).toContain("onScroll={handleFeedScroll}");
    expect(buildScreen).toContain("isAtFeedBottom(element.scrollHeight, element.scrollTop, element.clientHeight)");
    expect(buildScreen).toContain('className="jump-latest"');
    expect(buildScreen).toContain("Jump to latest");
    expect(buildScreen).toContain("const jumpToLatest = (): void => {");
    expect(buildScreen).toContain("followingRef.current = true;");
    expect(buildScreen).toContain("setFollowing(true);");
    expect(buildScreen).toContain("scrollToLatest();");
    // The scroll effect depends on the feed, not on build status: a finished or failed build leaves the feed where it is.
    expect(buildScreen).not.toMatch(/useEffect\(\(\) => \{\s*if \(followingRef\.current\) scrollToLatest\(\);\s*\}, \[[^\]]*(building|status|endedAt)/);
  });

  it("puts the full-width feed panel at the bottom below the top area, with narrow layout keeping the feed at the bottom and largest", () => {
    expect(buildScreen.indexOf('className="build-top"')).toBeGreaterThan(-1);
    expect(buildScreen.indexOf('className="build-feed-panel"')).toBeGreaterThan(buildScreen.indexOf('className="build-top"'));
    expect(buildScreen).not.toContain('className="grid"');
    expect(css).toMatch(/#scr-build\.build-screen\{[^}]*display:flex[^}]*flex-direction:column/);
    expect(css).toMatch(/\.build-top\{[^}]*flex:1 1 auto[^}]*overflow:auto/);
    expect(css).toMatch(/\.build-feed-panel\{[^}]*flex:0 0 clamp\(320px,40vh,460px\)/);
    expect(css).toMatch(/#scr-build \.term-b\.feed\{[^}]*flex:1;height:auto/);
    expect(css).not.toContain(".term-b.feed{height:288px");
    expect(css).toContain("@media (max-width:980px)");
    expect(css).toContain(".build-top{grid-template-columns:1fr;flex:1 1 34%;min-height:0}");
    expect(css).toContain(".build-feed-panel{flex:1 1 66%;min-height:0}");
    expect(css).toContain(".jump-latest{position:absolute;left:50%;bottom:10px");
  });
});
