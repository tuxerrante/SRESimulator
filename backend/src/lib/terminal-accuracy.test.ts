import { afterEach, describe, expect, it, vi } from "vitest";
import { getTerminalAccuracy } from "./terminal-accuracy";

function configure(env: Record<string, string>): void {
  const defaults = {
    AI_PROVIDER: "openrouter",
    AI_MOCK_MODE: "false",
    AI_OPENROUTER_API_KEY: "test-key",
    AI_OPENROUTER_MODEL: "vendor/chat",
    AI_OPENROUTER_MODEL_COMMAND: "mistralai/mistral-5-flash",
  };
  for (const [name, value] of Object.entries({ ...defaults, ...env })) vi.stubEnv(name, value);
}

describe("getTerminalAccuracy", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("describes the model of the Terminal, not the base model", () => {
    configure({ AI_OPENROUTER_MODEL: "mistralai/mistral-small-2603" });
    expect(getTerminalAccuracy()).toEqual({ wrongPercent: 30, misleadingPercent: 3 });
  });

  it.each([
    ["a model nobody measured", { AI_OPENROUTER_MODEL_COMMAND: "vendor/new" }],
    ["mock mode", { AI_MOCK_MODE: "true" }],
    ["another provider", { AI_PROVIDER: "vertex" }],
    ["a runtime that is not ready", { AI_OPENROUTER_API_KEY: "" }],
  ])("has no numbers for %s", (_name, env) => {
    configure(env);
    expect(getTerminalAccuracy()).toBeNull();
  });
});
