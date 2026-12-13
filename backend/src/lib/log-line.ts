/**
 * One log record per line.
 *
 * The container runtime splits stdout on newlines, and the log shipper on the
 * OCI box forwards each piece as its own record and redacts it on its own. A
 * value printed across several lines (an inspected object, a stack, a
 * provider's response body) therefore escapes any rule keyed on the line that
 * names the field. logLine serializes its fields with JSON.stringify, which
 * escapes newlines, so a record stays on one line whatever the values hold.
 *
 * Fields are picked for the log, never passed through: names, codes, counts,
 * timings. Player input, AI output, scenario text and an AI provider's response
 * body do not belong in a field.
 */
export type LogField =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly LogField[]
  | { readonly [key: string]: LogField };

export type LogFields = Record<string, LogField>;

export function logLine(
  level: "log" | "warn" | "error",
  event: string,
  fields?: LogFields,
): void {
  const body = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
  console[level](`${singleLine(event, Number.POSITIVE_INFINITY)}${body}`);
}

const MAX_MESSAGE_CHARS = 200;

/** Whitespace and control characters collapsed to single spaces, then capped. */
export function singleLine(text: string, maxChars = MAX_MESSAGE_CHARS): string {
  // eslint-disable-next-line no-control-regex -- control characters are the point
  return text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxChars);
}

/** The error's class name and code: safe for any error. */
export function errorIdentity(error: unknown): LogFields {
  if (!(error instanceof Error)) return { errorName: typeof error };
  const code = (error as { code?: unknown }).code;
  return {
    errorName: error.name,
    ...(typeof code === "string" || typeof code === "number" ? { errorCode: String(code) } : {}),
  };
}

/**
 * errorIdentity plus a capped one-line message, for infrastructure errors only:
 * Postgres, Redis, the filesystem, process startup. Not for an error that can
 * wrap an AI provider's response, whose message may quote the player's input;
 * those get errorIdentity alone.
 */
export function infraErrorFields(error: unknown): LogFields {
  const message = error instanceof Error ? error.message : String(error);
  return { ...errorIdentity(error), errorMessage: singleLine(message) };
}

// `at fn (file:line:col)` or `at file:line:col`. A message line that merely
// starts with "at " has no location and is not a frame.
const STACK_FRAME = /^at (?:.+ \()?[^()\s]+:\d+:\d+\)?$/;

/**
 * The stack's frames without its header, which repeats the message. For
 * debugging where Sentry cannot report; carries code locations only.
 */
export function stackFrames(error: unknown, maxFrames = 8): string[] | undefined {
  if (!(error instanceof Error) || typeof error.stack !== "string") return undefined;
  const header = `${error.name}: ${error.message}`;
  const frames = error.stack.startsWith(header) ? error.stack.slice(header.length) : error.stack;
  return frames
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => STACK_FRAME.test(line))
    .slice(0, maxFrames);
}
