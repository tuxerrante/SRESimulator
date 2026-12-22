import type { Viewer } from "@shared/auth/viewer";
import type { Difficulty } from "@shared/types/game";
import type { PlatformId } from "@shared/types/platform";

export interface BuildScenarioRequestBodyInput {
  platform: PlatformId;
  difficulty: Difficulty;
  viewer: Viewer;
  fingerprintHash: string | null;
  turnstileToken: string | null;
  recentTitles?: string[];
}

export function buildScenarioRequestBody(input: BuildScenarioRequestBodyInput): Record<string, unknown> {
  const recent = input.recentTitles?.length ? { recentTitles: input.recentTitles } : {};
  if (input.viewer?.kind === "github") {
    return {
      platform: input.platform,
      difficulty: input.difficulty,
      ...recent,
    };
  }

  return {
    platform: input.platform,
    difficulty: input.difficulty,
    ...recent,
    fingerprintHash: input.fingerprintHash,
    turnstileToken: input.turnstileToken,
  };
}
