/** Largest brief the app and local server accept, in UTF-8 bytes. */
export const BRIEF_LIMIT_BYTES = 32_000_000;
export const BRIEF_LIMIT_LABEL = "32 MB";
export const BRIEF_TOO_LARGE_NOTE = "The brief is too large. The limit is 32 MB. Shorten it before you build.";

/** UTF-8 byte length of the brief text. */
export function briefBytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Plain one-line note shown under the brief box: live size and the stated limit. */
export function briefSizeNote(bytes: number): string {
  if (bytes <= 0) return `You can paste up to ${BRIEF_LIMIT_LABEL} of text.`;
  const mb = (bytes / 1_000_000).toFixed(1);
  if (bytes > BRIEF_LIMIT_BYTES) return `This brief is ${mb} MB of text. ${BRIEF_TOO_LARGE_NOTE}`;
  return `Brief: ${mb} MB of the ${BRIEF_LIMIT_LABEL} limit.`;
}
