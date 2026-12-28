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
  chargeAiBudget,
  markAiBudgetDegraded,
  rejectWithAiBudgetRefusal,
} from "../lib/ai-budget";
import {
  buildScenarioContext,
  buildSimNow,
  buildCommandSystemPrompt,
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
  type StateMutation,
} from "../lib/openshift-state-render";
import { isScenario } from "../lib/scenario-validation";
import { leaksSolution } from "../lib/solution-guard";
import { captureBackendRouteError } from "../lib/telemetry/capture";
import { parsePositiveIntEnv } from "../lib/env";
import { getAiViewerKey, getRequestSession } from "../lib/rate-limit";
import { validateSessionScenario } from "../lib/session-scenario";
import { buildSessionLimitMessage } from "../lib/session-limits";
import {
  markSessionLimitReached,
  reserveSessionAiTurn,
  touchSession,
  type ReservedAiTurn,
} from "../lib/session-turns";
import { withAbortTimeout } from "../lib/timeout";
import type { Scenario } from "../../../shared/types/game";
import type {
  CompatibleCommandType,
  PlatformId,
} from "../../../shared/types/platform";
import { stripTerminalCommandEcho } from "../../../shared/stripTerminalCommandEcho";
import { clampFutureTimestamps } from "../lib/sim-clock";
import { MAX_MUTATION_COMMAND_CHARS, MAX_REPORTED_MUTATIONS } from "../../../shared/clusterStateMutation";

export const commandRouter = Router();
const VALID_COMMAND_TYPES = ["oc", "kubectl", "kql", "geneva"] as const;

interface CommandRequestBody {
  sessionToken: string;
  command: string;
  type: CompatibleCommandType;
  scenario: Scenario | null;
  commandHistory?: unknown;
  /** The client saw this session run a state-changing command. */
  stateMutated?: unknown;
  /** Every state-changing command of the session, with its client timestamp and whether the renderer answered it. */
  mutations?: unknown;
  /** The client clock when it sent this request, to align `mutations` timestamps. */
  clientTime?: unknown;
}

/** The reported mutations on the server clock, or undefined when the client sent none or a bad list. */
function parseReportedMutations(
  mutations: unknown,
  clientTime: unknown,
  nowMs: number,
  resolve: (command: string) => string,
): StateMutation[] | undefined {
  if (!Array.isArray(mutations) || mutations.length > MAX_REPORTED_MUTATIONS) return undefined;
  const skew = typeof clientTime === "number" && Number.isFinite(clientTime) ? nowMs - clientTime : 0;
  const parsed: StateMutation[] = [];
  for (const entry of mutations) {
    if (!isRecord(entry)) return undefined;
    const { command, at, rendered } = entry;
    if (
      typeof rendered !== "boolean" ||
      typeof command !== "string" ||
      typeof at !== "number" ||
      !Number.isFinite(at)
    ) {
      return undefined;
    }
    // An oversized command is not parsed: it stands as a change the renderer
    // does not model, so the deletions before it still replay.
    const oversized = command.length > MAX_MUTATION_COMMAND_CHARS;
    parsed.push({
      command: oversized ? "" : resolve(command),
      at: Math.min(nowMs, at + skew),
      rendered: rendered && !oversized,
    });
  }
  return parsed;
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

/** The provider answered, but with nothing a terminal could show. */
class CommandMissingOutputError extends Error {
  constructor() {
    super("Command generation returned empty output");
    this.name = "CommandMissingOutputError";
  }
}

/** The answer repeated the hidden scenario description; the text stays out of the message. */
class CommandSolutionLeakError extends Error {
  constructor() {
    super("Command output repeated the hidden scenario description");
    this.name = "CommandSolutionLeakError";
  }
}

function buildMockCommandResponse(
  command: string,
  type: CompatibleCommandType,
  options?: {
    degradedReason?: string;
    platform?: PlatformId;
    scenario?: Scenario | null;
    /** The session's replayed state, so the answer cannot show a deleted Machine. */
    renderOptions?: RenderOptions;
  },
) {
  const degradedReason = options?.degradedReason;
  const scenario = options?.scenario;
  const machineNames = scenario?.platformContext?.machineNames;
  const session = options?.platform
    ? {
        platform: options.platform,
        clusterVersion: scenario?.clusterContext.version,
        region: scenario?.clusterContext.region,
        machineNames,
        failedMachineNames: machineNames && failedMachineNamesOf(scenario),
        machines:
          options?.platform === "openshift" && options.renderOptions
            ? (modeledMachineInventory(scenario ?? null, options.renderOptions) ?? undefined)
            : undefined,
      }
    : undefined;
  let output = stripTerminalCommandEcho(
    generateMockCommandOutput(command, type, session),
    command,
  );
  if (degradedReason) {
    output += `\nError: ${degradedReason}`;
  }
  return {
    output,
    exitCode: degradedReason || /^Error from server \(/m.test(output) ? 1 : 0,
    mode: degradedReason ? "degraded" : "mock",
    degradedReason,
  };
}

export function resolveCommandHistoryPlaceholders(
  commandHistory: unknown,
  scenario: Scenario | null,
): CommandHistoryEntry[] | undefined {
  if (!Array.isArray(commandHistory)) return undefined;

  return commandHistory.map((entry) => {
    if (entry == null || typeof entry !== "object") {
      return entry as CommandHistoryEntry;
    }

    const candidate = entry as LooseHistoryEntry;
    if (typeof candidate.command !== "string") {
      return entry as CommandHistoryEntry;
    }

    return {
      ...candidate,
      command: resolveAngleBracketPlaceholders(candidate.command, scenario),
    } as CommandHistoryEntry;
  });
}

commandRouter.post("/", async (req: Request, res: Response) => {
  let requestScenario: Scenario | null = null;
  let requestPlatform: PlatformId | null = null;
  let requestType: CompatibleCommandType | null = null;
  let requestRenderOptions: RenderOptions | undefined;
  // Settled in the outer `finally`: kept only once the model returned text.
  let aiTurn: ReservedAiTurn | null = null;
  try {
    if (!isRecord(req.body)) {
      res.status(400).json({ error: "Invalid request body" });
      return;
    }

    const body = req.body as unknown as CommandRequestBody;
    const { command, type, commandHistory, stateMutated } = body;
    const rawScenario = body.scenario;
    if (rawScenario != null && !isScenario(rawScenario)) {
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
    if (!VALID_COMMAND_TYPES.includes(type)) {
      res.status(400).json({
        error: "Invalid command type. Must be oc, kubectl, kql, or geneva.",
      });
      return;
    }
    requestType = type;

    const session = await getRequestSession(req, body.sessionToken);
    if (!session || session.used) {
      res.status(403).json({ error: "Invalid or expired session token" });
      return;
    }
    requestPlatform = session.platform;
    const scenarioResult = validateSessionScenario(session, rawScenario);
    if (!scenarioResult.ok) {
      res.status(409).json({ error: scenarioResult.error });
      return;
    }
    const scenario = scenarioResult.scenario;
    requestScenario = scenario;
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
    const nowMs = Date.now();
    const renderOptions = {
      history: commandHistoryResolved,
      stateMutated: stateMutated === true,
      // The client keeps the command as typed, with any <placeholder>.
      mutations: parseReportedMutations(body.mutations, body.clientTime, nowMs, (reported) =>
        resolveAngleBracketPlaceholders(reported, scenario),
      ),
      nowMs,
    };
    requestRenderOptions = renderOptions;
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
    // reach a provider. A spent budget can only come back 429, so raising the
    // error the provider would have raised keeps one degraded path, not two.
    //
    // The session's own turn cap comes first: a session past its cap ends
    // here with a fixed closing answer, without touching the shared budget.
    const turn = await reserveSessionAiTurn(session);
    if (!turn.allowed && turn.reason === "not-live") {
      // Consumed or expired since the read above: the same answer as any
      // invalid session, and no provider call.
      res.status(403).json({ error: "Invalid or expired session token" });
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
    if (budget === "exhausted") {
      if (!shouldDegradeOnQuotaExhausted()) {
        // Refusing rather than degrading, so the throw below would reach the
        // generic `AiThrottledError` handler and answer `{ error }` alone --
        // dropping `Retry-After`, `code`, `scope` and `resetAt`, and leaving
        // a spent shared day indistinguishable from the per-identity 429 that
        // clears in a minute. Answered here because only this site knows the
        // refusal came from the budget rather than from a provider.
        //
        // And only the header knows which refusal this is: a window store
        // that could not be read comes back `exhausted` too, and answering it
        // "come back tomorrow" would outlast the blip by most of a day.
        rejectWithAiBudgetRefusal(res);
        return;
      }
      // The existing catch applies `AI_DEGRADE_ON_QUOTA_EXHAUSTED`, so this
      // route answers a spent shared budget exactly as it answers a spent
      // provider quota -- one degraded path, not two.
      throw new AiQuotaExhaustedError(
        "daily",
        "The shared AI request budget for today is spent.",
      );
    }

    const replayedState =
      session.platform === "openshift" ? describeOpenShiftState(scenario, renderOptions) : null;
    const scenarioContext =
      buildScenarioContext(scenario) +
      (replayedState
        ? `\n\nCluster state as the deterministic tables show it, with the player's machine deletions applied. Keep names, phases, counts and deletion timestamps consistent with it. A change the player made through another command, listed in the command history, overrides it:\n${replayedState}`
        : "");
    const simNow = buildSimNow(scenario?.incidentTicket?.reportedTime);
    const systemPrompt = buildCommandSystemPrompt(
      type,
      scenarioContext,
      simNow,
      commandHistoryResolved,
      profile,
    );

    const responseText = await withAbortTimeout(
      (signal) =>
        generateAiText({
          maxTokens: getMaxCommandTokens(),
          system: systemPrompt,
          messages: [
            {
              role: "user",
              content: `Simulate the output for this ${type} command:\n\n${commandResolved}`,
            },
          ],
          route: "command",
          budgetViewerKey: viewerKey,
          signal,
        }),
      getCommandTimeoutMs(),
      (timeoutMs) => new CommandGenerationTimeoutError(timeoutMs),
      { suppressAbortErrorAfterTimeout: true },
    );

    let output = responseText;
    output = output.replace(/^```(?:\w*)\s*\n?/i, "").replace(/\n?```\s*$/i, "").trim();
    output = stripTerminalCommandEcho(output, commandResolved);
    output = clampFutureTimestamps(output, Date.now());

    // Checked here rather than per provider: some adapters (Vertex) return an
    // empty string after trimming instead of throwing, and an empty fence or
    // a bare echo of the command cleans down to nothing too. None of that is
    // an answer, so it takes the refundable missing-output fallback below.
    if (output.trim() === "") {
      throw new CommandMissingOutputError();
    }
    aiTurn.markAnswered();
    // After markAnswered: the model did answer, so asking for the solution
    // costs a turn like any other command.
    if (leaksSolution(output, scenario)) {
      throw new CommandSolutionLeakError();
    }

    res.json({ output, exitCode: 0 });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Command simulation failed";

    // Shared by every degraded path: the request body is re-read because the
    // failure can predate the point where the validated locals were assigned.
    const requestBody = isRecord(req.body) ? req.body : {};
    const fallbackType = typeof requestBody.type === "string" &&
        VALID_COMMAND_TYPES.includes(requestBody.type as (typeof VALID_COMMAND_TYPES)[number])
      ? (requestBody.type as (typeof VALID_COMMAND_TYPES)[number])
      : requestType ??
        (requestPlatform
          ? getRuntimePlatformProfile(requestPlatform).primaryCli
          : "oc");

    const buildFallbackFromRequest = (degradedReason: string) => {
      const fallbackCommandRaw = typeof requestBody.command === "string" ? requestBody.command : "";
      const fallbackScenario = requestScenario ?? (isScenario(requestBody.scenario)
        ? requestBody.scenario
        : null);
      const fallbackCommand = resolveAngleBracketPlaceholders(
        fallbackCommandRaw,
        fallbackScenario,
      );
      return buildMockCommandResponse(fallbackCommand, fallbackType, {
        degradedReason,
        platform: requestPlatform ?? undefined,
        scenario: requestScenario,
        renderOptions: requestRenderOptions,
      });
    };

    if (error instanceof CommandSolutionLeakError) {
      console.warn(`[command] ${message}; returning simulated output`);
      res.json(buildFallbackFromRequest("withheld"));
      return;
    }

    if (
      error instanceof CommandGenerationTimeoutError ||
      error instanceof CommandMissingOutputError ||
      message.includes("without output text") ||
      message.includes("did not include text content")
    ) {
      captureBackendRouteError(req, error);
      if (error instanceof CommandGenerationTimeoutError) {
        console.warn(
          `[command] timed out after ${getCommandTimeoutMs()}ms; returning mock fallback for ${fallbackType} command`,
        );
      }
      res.json(
        buildFallbackFromRequest(
          error instanceof CommandGenerationTimeoutError
            ? "timeout"
            : "missing_output",
        ),
      );
      return;
    }

    // A spent budget is not transient: the caller retrying cannot fix it, and a
    // 429 here reads as an outage for the rest of the day. Simulated output at
    // HTTP 200 keeps the session playable, labelled so the UI can say why.
    if (error instanceof AiQuotaExhaustedError && shouldDegradeOnQuotaExhausted()) {
      captureBackendRouteError(req, error);
      console.warn(
        `[command] AI budget exhausted (${error.scope}); returning simulated output`,
      );
      // Inert when the provider raised the quota error rather than the shared
      // budget: the header is `ok` on that path and only a spent day or viewer
      // share (`daily-exhausted`, `viewer-exhausted`) is overwritten.
      markAiBudgetDegraded(res);
      res.json(buildFallbackFromRequest("quota_exhausted"));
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
    // throttle, a quota error, a timeout or missing output answered with the
    // simulated fallback, an unexpected failure -- hands the turn back here.
    await aiTurn?.settle();
  }
});
