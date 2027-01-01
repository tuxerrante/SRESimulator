/** Bounds on the terminal entries sent with a request: the client applies them and the backend enforces them. */
export const MAX_HISTORY_ENTRIES = 24;
/** Of these, the newest changes that worked stay in the list and in the prompts, however old. */
export const MAX_KEPT_CHANGES = 6;
/** Far above any command of the game: the backend parses commands several times, so a crafted one must not be huge. */
export const MAX_COMMAND_CHARS = 4000;
export const COMMAND_TOO_LONG_ERROR = `Commands are limited to ${MAX_COMMAND_CHARS.toLocaleString("en-US")} characters.`;
/** For the chat coach, who only needs the gist of an output. */
export const MAX_ENTRY_OUTPUT_CHARS = 800;
/** For the command simulator, which must repeat every name and number it printed before. */
export const MAX_COMMAND_ENTRY_OUTPUT_CHARS = 4000;
/** The newest rows of a `get -w` sent along with its output. */
export const MAX_WATCH_ROWS = 5;
export const TRUNCATED = "...(truncated)";

/**
 * Keeps the start and the end, because `describe` prints its conditions and
 * events last. The result fits the limit, so cutting it again changes nothing.
 */
export function truncateOutput(output: string, maxChars = MAX_ENTRY_OUTPUT_CHARS): string {
  if (output.length <= maxChars) return output;
  const cut = `\n${TRUNCATED}\n`;
  const kept = Math.floor((maxChars - cut.length) / 2);
  return output.slice(0, kept) + cut + output.slice(-kept);
}
