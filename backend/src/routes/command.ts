import { Router, type Request, type Response } from "express";
import { getAiReadiness, shouldDegradeOnQuotaExhausted } from "../lib/ai-config";
import { generateMockCommandOutput } from "../lib/mock-ai";
import {
  getCommandScopeViolation,
  getRuntimePlatformProfile,
  isCommandTypeAllowedForPlatform,
} from "../lib/platform-profiles";
import { generateAiText, AiQuotaExhaustedError, AiThrottledError } from "../lib/ai-runtime";
import {
  buildAiBudgetEndMessage,
  chargeAiBudget,
  rejectWithAiBudgetRefusal,
  reserveOptionalAiRequest,
} from "../lib/ai-budget";
import {
  buildScenarioContext,
  appliedChanges,
  buildSimNow,
  buildCommandSystemPrompt,
  commandNote,
  scenarioFacts,
  type CommandHistoryEntry,
} from "../lib/prompts/command";
import { resolveAngleBracketPlaceholders } from "../lib/prompts/scenario-resources";
import {
  failedMachineNamesOf,
  describeOpenShiftState,
  modeledMachineInventory,
  renderOpenShiftDiagnostic,
  renderOpenShiftMutation,
  type RenderOptions,
} from "../lib/openshift-state-render";
import { isPlayerScenario } from "../lib/scenario-validation";
import { leaksSolution, LONG_LEAK_WORDS } from "../lib/solution-guard";
import { captureBackendRouteError } from "../lib/telemetry/capture";
import { parsePositiveIntEnv } from "../lib/env";
import { getAiViewerKey, getRequestSession } from "../lib/rate-limit";
import { validateSessionScenario } from "../lib/session-scenario";
import { SESSION_EXPIRED_MESSAGE, buildSessionLimitMessage } from "../lib/session-limits";
import {
  markSessionLimitReached,
  reserveSessionAiTurn,
  touchSession,
  type ReservedAiTurn,
} from "../lib/session-turns";
import { withAbortTimeout } from "../lib/timeout";
import type { PlayerScenario, Scenario } from "../../../shared/types/game";
import type {
  CompatibleCommandType,
  PlatformId,
} from "../../../shared/types/platform";
import { COMMAND_TOO_LONG_ERROR, MAX_COMMAND_CHARS, MAX_HISTORY_ENTRIES } from "../../../shared/terminalHistory";
import { stripTerminalCommandEcho } from "../../../shared/stripTerminalCommandEcho";
import { clampFutureTimestamps, correctRecentYears } from "../lib/sim-clock";
import { orderYamlFields } from "../lib/yaml-key-order";
import { parseOutsideChanges, reportedRenderOptions, type ReportedTerminal } from "../lib/reported-terminal";

export const commandRouter = Router();
const VALID_COMMAND_TYPES = ["oc", "kubectl", "kql", "geneva"] as const;

interface CommandRequestBody extends ReportedTerminal {
  sessionToken: string;
  command: string;
  type: CompatibleCommandType;
  scenario: PlayerScenario | null;
  commandHistory?: unknown;
  /** Changes the mentor said others made outside the Terminal; see parseOutsideChanges. */
  outsideChanges?: unknown;
  /** False only when nothing may have changed the cluster in the whole session, in the Terminal or outside it. */
  clusterChanged?: unknown;
}

type LooseHistoryEntry = {
  command?: unknown;
  output?: unknown;
  type?: unknown;
};

// Completion-token ceiling for simulated command output. This is a cap, not a
// target: normal commands (describe/get/events) emit far less, so lowering it
// does not speed up the common case — the latency win comes from reasoning_effort
// =low plus a fast command deployment. Unbounded output (oc logs, -o yaml, broad
// KQL) can legitimately need this much, and callAzureOpenAi returns partial text
// on finish_reason=length with exitCode 0, so a tighter cap would silently
// truncate. Keep it generous and bound latency via timeout instead. Override via
// AI_MAX_COMMAND_TOKENS.
const DEFAULT_MAX_COMMAND_TOKENS = 8192;
const DEFAULT_COMMAND_TIMEOUT_MS = 12000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getMaxCommandTokens(): number {
  return parsePositiveIntEnv(process.env.AI_MAX_COMMAND_TOKENS, DEFAULT_MAX_COMMAND_TOKENS);
}

function getCommandTimeoutMs(): number {
  return parsePositiveIntEnv(process.env.AI_COMMAND_TIMEOUT_MS, DEFAULT_COMMAND_TIMEOUT_MS);
}

class CommandGenerationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Command generation timed out after ${timeoutMs}ms`);
    this.name = "CommandGenerationTimeoutError";
  }
}

/** The model declining to play the terminal, in its own voice: no real tool prints this. */
const REFUSAL =
  /\bI(?:['’]m not (?:going|able) to| can['’]?t| cannot| won['’]t)(?: \w+){0,2} (?:produce|simulate|generate|reproduce|continue|carry on)\b/;

/**
 * The API server refusing the player, who is the cluster's administrator: the
 * model made it up. A quota, an SCC or a webhook refuses an object, not a user,
 * and a workload's own identity, as in `oc exec` or a log, may well be refused.
 */
const PLAYER_DENIED =
  /^(?:error: |Error from server \(Forbidden\): )[^\n]*\bUser "(?!system:(?:serviceaccount|node):)[^"\n]*" cannot /i;
/** The player acting as somebody else, who may well be refused. */
const OTHER_IDENTITY = /\s--(?:as|as-group|token|kubeconfig)\b|\bKUBECONFIG=/;

/** The answer the prompt asks for when a command prints nothing, whatever the model wrote before it. */
const NO_OUTPUT = /(?:^|\n)\(no output\)\s*$/;

/** The model's text without the fence and the echoed command it may put around the output. */
function bareOutput(text: string, command: string): string {
  const unfenced = text.replace(/^```(?:\w*)\s*\n?/i, "").replace(/\n?```\s*$/i, "").trim();
  return stripTerminalCommandEcho(unfenced, command);
}

/** The provider answered, but with nothing a terminal could show. */
class CommandMissingOutputError extends Error {
  constructor() {
    super("Command generation returned no usable output");
    this.name = "CommandMissingOutputError";
  }
}

function buildMockCommandResponse(
  command: string,
  type: CompatibleCommandType,
  { platform, scenario, renderOptions }: {
    platform: PlatformId;
    scenario: Scenario | null;
    /** The session's replayed state, so the answer cannot show a deleted Machine. */
    renderOptions: RenderOptions;
  },
) {
  const machineNames = scenario?.platformContext?.machineNames;
  const output = stripTerminalCommandEcho(
    generateMockCommandOutput(command, type, {
      platform,
      clusterVersion: scenario?.clusterContext.version,
      region: scenario?.clusterContext.region,
      machineNames,
      failedMachineNames: machineNames && failedMachineNamesOf(scenario),
      machines:
        platform === "openshift"
          ? (modeledMachineInventory(scenario, renderOptions) ?? undefined)
          : undefined,
    }),
    command,
  );
  return {
    output,
    exitCode: /^Error from server \(/m.test(output) ? 1 : 0,
    mode: "mock",
  };
}

/**
 * A command that never ran. "refused" is the client's word for it, so it costs
 * nothing and changed nothing. Never mock output here: its names contradict
 * everything the terminal printed before.
 */
function buildRefusedResponse(output: string, degradedReason: string) {
  return { output, exitCode: 1, mode: "refused", degradedReason };
}

export function resolveCommandHistoryPlaceholders(
  commandHistory: unknown,
  scenario: Scenario | null,
): CommandHistoryEntry[] | undefined {
  if (!Array.isArray(commandHistory)) return undefined;

  return commandHistory.slice(-MAX_HISTORY_ENTRIES).map((entry) => {
    if (entry == null || typeof entry !== "object") {
      return entry as CommandHistoryEntry;
    }

    const candidate = entry as LooseHistoryEntry;
    if (typeof candidate.command !== "string") {
      return entry as CommandHistoryEntry;
    }

    return {
      ...candidate,
      command: resolveAngleBracketPlaceholders(candidate.command.slice(0, MAX_COMMAND_CHARS), scenario),
    } as CommandHistoryEntry;
  });
}

commandRouter.post("/", async (req: Request, res: Response) => {
  // Settled in the outer `finally`: kept only once the model returned text.
  let aiTurn: ReservedAiTurn | null = null;
  // The game ends with its score, as at the session's turn cap.
  const endSpentGame = (spent: Parameters<typeof buildAiBudgetEndMessage>[0]) => {
    console.warn("[command] AI budget exhausted; ending the session");
    markSessionLimitReached(res);
    res.json({
      ...buildRefusedResponse(buildAiBudgetEndMessage(spent), "quota_exhausted"),
      sessionLimitReached: true,
    });
  };
  try {
    if (!isRecord(req.body)) {
      res.status(400).json({ error: "Invalid request body" });
      return;
    }

    const body = req.body as unknown as CommandRequestBody;
    const { command, type, commandHistory } = body;
    const rawScenario = body.scenario;
    if (rawScenario != null && !isPlayerScenario(rawScenario)) {
      res.status(400).json({ error: "Invalid scenario payload" });
      return;
    }
    if (typeof body.sessionToken !== "string" || body.sessionToken.trim() === "") {
      res.status(400).json({ error: "Session token is required" });
      return;
    }
    if (typeof command !== "string" || command.trim() === "") {
      res.status(400).json({ error: "Command is required" });
      return;
    }
    if (command.length > MAX_COMMAND_CHARS) {
      res.status(400).json({ error: COMMAND_TOO_LONG_ERROR });
      return;
    }
    if (!VALID_COMMAND_TYPES.includes(type)) {
      res.status(400).json({
        error: "Invalid command type. Must be oc, kubectl, kql, or geneva.",
      });
      return;
    }

    const session = await getRequestSession(req, body.sessionToken);
    if (!session || session.used) {
      res.status(403).json({ error: SESSION_EXPIRED_MESSAGE });
      return;
    }
    const scenarioResult = validateSessionScenario(session, rawScenario);
    if (!scenarioResult.ok) {
      res.status(409).json({ error: scenarioResult.error });
      return;
    }
    const scenario = scenarioResult.scenario;
    const profile = getRuntimePlatformProfile(session.platform);

    if (!isCommandTypeAllowedForPlatform(session.platform, type)) {
      res.status(409).json({
        error: `Command type ${type} does not match platform ${session.platform}`,
      });
      return;
    }
    const scopeViolation = getCommandScopeViolation(
      session.platform,
      type,
      command,
    );
    if (scopeViolation) {
      res.status(409).json({
        error: `${scopeViolation} does not match platform ${session.platform}`,
      });
      return;
    }

    const commandResolved = resolveAngleBracketPlaceholders(command, scenario);
    const commandHistoryResolved = resolveCommandHistoryPlaceholders(commandHistory, scenario);

    // Key OpenShift diagnostics come from scenario state, not the model, so
    // etcd pods, members and nodes agree across commands. No AI turn is spent.
    const renderOptions = reportedRenderOptions(body, commandHistoryResolved, scenario, Date.now());
    const rendered =
      session.platform === "openshift" && type === "oc"
        ? (renderOpenShiftMutation(commandResolved, scenario, renderOptions) ??
          renderOpenShiftDiagnostic(commandResolved, scenario, renderOptions))
        : null;
    if (rendered) {
      await touchSession(session);
      res.json({ ...rendered, mode: "scenario-state" });
      return;
    }

    const readiness = getAiReadiness();
    if (readiness.mockMode) {
      await touchSession(session);
      res.json(
        buildMockCommandResponse(commandResolved, type, {
          platform: session.platform,
          scenario,
          renderOptions,
        }),
      );
      return;
    }
    if (!readiness.ready) {
      res.status(503).json({
        error: "AI runtime configuration is invalid",
        details: readiness.reasons,
      });
      return;
    }

    // Charged here, after mock mode and the readiness check have returned:
    // middleware would have charged the shared day for requests that never
    // reach a provider.
    //
    // The session's own turn cap comes first: a session past its cap ends
    // here with a fixed closing answer, without touching the shared budget.
    const turn = await reserveSessionAiTurn(session);
    if (!turn.allowed && turn.reason === "not-live") {
      // Consumed or expired since the read above: the same answer as any
      // invalid session, and no provider call.
      res.status(403).json({ error: SESSION_EXPIRED_MESSAGE });
      return;
    }
    if (!turn.allowed) {
      console.warn(`[command] session AI turn cap (${turn.cap}) reached; ending the session`);
      markSessionLimitReached(res);
      res.json({
        output: buildSessionLimitMessage(session.difficulty, turn.cap),
        exitCode: 1,
        mode: "session_limit",
        sessionLimitReached: true,
        aiTurnCap: turn.cap,
      });
      return;
    }
    aiTurn = turn;
    const viewerKey = getAiViewerKey(req, session);
    const budget = await chargeAiBudget(res, { viewerKey });
    if (budget === "answered") {
      return;
    }
    if (budget === "unavailable" || (budget !== "ok" && !shouldDegradeOnQuotaExhausted())) {
      rejectWithAiBudgetRefusal(res, budget);
      return;
    }
    if (budget !== "ok") {
      endSpentGame(budget);
      return;
    }

    const replayedState =
      session.platform === "openshift" ? describeOpenShiftState(scenario, renderOptions) : null;
    const scenarioContext =
      buildScenarioContext(scenario) +
      (replayedState
        ? `\n\nCluster state as the deterministic tables show it, with the player's machine deletions applied. Keep names, phases, counts and deletion timestamps consistent with it. A change made through another command or by other people, listed with the command, overrides it:\n${replayedState}`
        : "");
    const simNow = buildSimNow(scenario?.incidentTicket?.reportedTime);
    const systemPrompt = buildCommandSystemPrompt(
      type,
      scenarioContext,
      simNow,
      commandHistoryResolved,
      profile,
    );

    const state =
      body.clusterChanged === false
        ? scenarioFacts(scenario)
        : appliedChanges(commandHistoryResolved, parseOutsideChanges(body.outsideChanges));
    const request = `${state}Print the output of this ${type === "kql" ? "KQL query" : type === "geneva" ? "dashboard request" : "shell command"}:\n\n${commandResolved}\n\n${commandNote(commandResolved, session.platform)}Start with the first character the tool prints: no comment, note or reasoning before, inside or after its output.`;
    const generate = (content: string, signal: AbortSignal) =>
      generateAiText({
        maxTokens: getMaxCommandTokens(),
        system: systemPrompt,
        messages: [{ role: "user", content }],
        route: "command",
        budgetViewerKey: viewerKey,
        signal,
      });
    let denied: string | null = null;
    let output = await withAbortTimeout(
      async (signal) => {
        const first = bareOutput(await generate(request, signal), commandResolved);
        if (!PLAYER_DENIED.test(first) || OTHER_IDENTITY.test(commandResolved)) return first;
        denied = first;
        if (!(await reserveOptionalAiRequest({ viewerKey }))) return first;
        console.warn("[command] output denied the administrator; asked once more");
        const second = await generate(
          `${request}\n\nThe player is logged in as administrator and may run this command: print what it returns, not a Forbidden error, unless the scenario itself denies this player.`,
          signal,
        ).catch(() => "");
        const answer = bareOutput(second, commandResolved);
        return answer.trim() === "" || REFUSAL.test(answer) ? first : answer;
      },
      getCommandTimeoutMs(),
      (timeoutMs) => new CommandGenerationTimeoutError(timeoutMs),
      { suppressAbortErrorAfterTimeout: true },
    ).catch((error: unknown) => {
      if (denied !== null && error instanceof CommandGenerationTimeoutError) return denied;
      throw error;
    });

    output = correctRecentYears(clampFutureTimestamps(output, Date.now()), Date.now());
    output = orderYamlFields(output, commandResolved);
    if (NO_OUTPUT.test(output)) output = "(no output)";

    // Checked here rather than per provider: some adapters (Vertex) return an
    // empty string after trimming instead of throwing, and an empty fence or
    // a bare echo of the command cleans down to nothing too. A refusal is worse:
    // in the history it brings more refusals. None of that is an answer, so it takes the refundable missing-output fallback below.
    if (output.trim() === "" || REFUSAL.test(output)) {
      throw new CommandMissingOutputError();
    }
    aiTurn.markAnswered();
    if (leaksSolution(output, scenario, [], LONG_LEAK_WORDS)) {
      console.warn("[command] output repeated the hidden scenario description; withheld it");
      res.json(
        buildRefusedResponse(
          "The simulator could not answer this command and it did not run. Try a different one.",
          "withheld",
        ),
      );
      return;
    }

    res.json({ output, exitCode: 0 });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Command simulation failed";

    if (
      error instanceof CommandGenerationTimeoutError ||
      error instanceof CommandMissingOutputError ||
      message.includes("without output text") ||
      message.includes("did not include text content")
    ) {
      captureBackendRouteError(req, error);
      if (error instanceof CommandGenerationTimeoutError) {
        console.warn(
          `[command] timed out after ${getCommandTimeoutMs()}ms; the player can run the command again`,
        );
      }
      res.json(
        buildRefusedResponse(
          "The simulator gave no answer and the command did not run. Run it again.",
          error instanceof CommandGenerationTimeoutError ? "timeout" : "missing_output",
        ),
      );
      return;
    }

    // A spent budget is not transient, so a retry cannot help.
    if (error instanceof AiQuotaExhaustedError) {
      captureBackendRouteError(req, error);
      if (shouldDegradeOnQuotaExhausted()) endSpentGame(error.scope);
      else rejectWithAiBudgetRefusal(res, error.scope);
      return;
    }

    if (error instanceof AiThrottledError) {
      res.status(429).json({ error: error.message });
      return;
    }

    captureBackendRouteError(req, error);
    res.status(500).json({ error: "Command simulation failed" });
  } finally {
    // Every path that ends without model text -- a budget refusal, a
    // throttle, a quota error, a timeout, missing output, an unexpected
    // failure -- hands the turn back here.
    await aiTurn?.settle();
  }
});
