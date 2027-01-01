export const APP_VERSION = "v0.11.8";

export const REPO_URL = "https://github.com/tuxerrante/SRESimulator";

export function getReleaseUrl(version: string): string {
  return `${REPO_URL}/releases/tag/${encodeURIComponent(version)}`;
}

export const APP_RELEASE_URL = getReleaseUrl(APP_VERSION);
