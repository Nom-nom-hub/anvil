/** Distance from the bottom that still counts as "at the bottom" of the live feed. */
export const FEED_FOLLOW_THRESHOLD_PX = 28;

export function isAtFeedBottom(scrollHeight: number, scrollTop: number, clientHeight: number, threshold = FEED_FOLLOW_THRESHOLD_PX): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/** Plain running timer text after the word "Working, ": 12m 40s, 1h 2m 3s, 5s. */
export function formatWorkingTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}
