const RECENT_TITLES_KEY = "sre-recent-scenario-titles";
/** Matches the backend's cap on `recentTitles` (parseRecentTitles). */
const MAX_RECENT_TITLES = 5;

/**
 * Titles of the player's last scenarios, newest first. Sent with a scenario
 * request so the generator can avoid repeating them.
 */
export function loadRecentScenarioTitles(): string[] {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(RECENT_TITLES_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((title): title is string => typeof title === "string" && title.trim() !== "")
      .slice(0, MAX_RECENT_TITLES);
  } catch {
    return [];
  }
}

export function rememberScenarioTitle(title: string): void {
  const trimmed = title.trim();
  if (!trimmed) return;
  const titles = [trimmed, ...loadRecentScenarioTitles().filter((t) => t !== trimmed)].slice(
    0,
    MAX_RECENT_TITLES,
  );
  try {
    globalThis.localStorage?.setItem(RECENT_TITLES_KEY, JSON.stringify(titles));
  } catch {
    // Ignore restricted storage environments.
  }
}
