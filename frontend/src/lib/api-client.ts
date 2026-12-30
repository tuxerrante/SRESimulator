export const CONNECTION_LOST_MESSAGE =
  "Connection lost. Check your network and try again.";

/** An answer that is no use (an error status, or no JSON), as opposed to no answer. */
export class HttpStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function serverErrorFromRaw(status: number, raw: string): Error {
  return new HttpStatusError(`Server error (${status}): ${raw.slice(0, 120)}`, status);
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Response body is empty");
  }
  const parsed = JSON.parse(trimmed);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  throw new Error("Response was not a JSON object");
}

export async function fetchJsonObject(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  fallbackErrorMessage: string,
): Promise<Record<string, unknown>> {
  let response: Response;
  let raw: string;
  try {
    response = await fetch(input, init);
    raw = await response.text();
  } catch (error) {
    // The browser's own text ("Failed to fetch") means nothing to a player.
    if (error instanceof TypeError) throw new Error(CONNECTION_LOST_MESSAGE, { cause: error });
    throw error;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObject(raw);
  } catch (error) {
    if (response.ok) {
      const reason = error instanceof Error ? error.message : "Invalid JSON response";
      throw new HttpStatusError(`${fallbackErrorMessage}: ${reason}`, response.status);
    }
    throw serverErrorFromRaw(response.status, raw);
  }
  if (!response.ok) {
    throw new HttpStatusError(
      typeof parsed.error === "string" ? parsed.error : fallbackErrorMessage,
      response.status,
    );
  }
  return parsed;
}
