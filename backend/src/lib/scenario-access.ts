import type { GithubViewer } from "../../../shared/auth/viewer";
import type { Difficulty } from "../../../shared/types/game";

// One of the claim keys is the network address alone, so the player may be
// refused for a game someone else played.
export const ANONYMOUS_DAILY_LIMIT_MESSAGE =
  "This browser or network already played today's guest game. " +
  "Sign in with GitHub to keep playing, or come back in 24 hours.";

interface EvaluateScenarioAccessInput {
  difficulty: Difficulty;
  viewer: GithubViewer | null;
  hasValidTurnstileToken: boolean;
  hasAnonymousProof: boolean;
  hasActiveAnonymousClaim: boolean;
}

type ScenarioAccessDecision =
  | {
      allowed: true;
      sessionIdentityKind: "github" | "anonymous";
    }
  | {
      allowed: false;
      code:
        | "github_required"
        | "anonymous_verification_required"
        | "anonymous_daily_limit_reached";
      message: string;
    };

export function evaluateScenarioAccess(
  input: EvaluateScenarioAccessInput
): ScenarioAccessDecision {
  if (input.viewer?.kind === "github") {
    return {
      allowed: true,
      sessionIdentityKind: "github",
    };
  }

  if (input.difficulty !== "easy") {
    return {
      allowed: false,
      code: "github_required",
      message: "GitHub login is required for medium and hard scenarios.",
    };
  }

  if (!input.hasValidTurnstileToken || !input.hasAnonymousProof) {
    return {
      allowed: false,
      code: "anonymous_verification_required",
      message: "Anonymous Easy mode requires captcha-backed verification.",
    };
  }

  if (input.hasActiveAnonymousClaim) {
    return {
      allowed: false,
      code: "anonymous_daily_limit_reached",
      message: ANONYMOUS_DAILY_LIMIT_MESSAGE,
    };
  }

  return {
    allowed: true,
    sessionIdentityKind: "anonymous",
  };
}
