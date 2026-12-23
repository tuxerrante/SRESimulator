#!/usr/bin/env node
// Opt-in live check of the Dungeon Master's pacing and scoring
// (`make test-dm-eval`).
//
// Replays a scripted six-turn player transcript against the real chat system
// prompt (buildSystemPrompt + the platform knowledge base + a catalog
// scenario) through the backend's own OpenRouter runtime, the way the chat
// route runs it in the mode AI_TURN_FEEDBACK selects (default `hybrid`: the
// markers prompt, plus the route's own score repair call when a reply carries
// no valid score), with the route's phase fallback and history sent back the
// way the frontend sends it.
//
// Per turn it reports the phase reached and where it came from
// (phase_source: tool, marker the model wrote, or the route's fallback),
// whether the model called `turn_feedback` in the stream (tool_call, tool
// mode), how many scores the call and the inline markers carried, which one
// the UI scores from (scored: inline/tool/repair/none, never two), whether a
// repair ran (repair: none/scored/failed), how many provider requests the
// turn took (ai_calls), whether the model replied with nothing but code
// (code_only), the reply length and how many questions the DM asked. It needs
// a live key, so it is never wired into CI.
//
// Inputs (environment only; the key is never printed):
//   OPENROUTER_API_KEY (or AI_OPENROUTER_API_KEY)  required, else the run skips
//   DM_EVAL_MODEL, else OCI_OPENROUTER_MODEL_CHAT, OCI_OPENROUTER_MODEL,
//     AI_OPENROUTER_MODEL_CHAT, AI_OPENROUTER_MODEL  model slug
//   DM_EVAL_RUNS=N  repeat the whole transcript N times (default 1)
//   DM_EVAL_VERBOSE=1  also print each reply and its feedback
//   AI_TURN_FEEDBACK=hybrid|markers|tool  the mode to evaluate (default hybrid)
//
// Pass criterion, over all runs together (one bad run is model variance, not
// a regression):
//   - at least 90% of replies scored (inline markers, a tool call or a repair),
//   - at most 1.3 provider requests per turn on average,
// and in every run, as before: every reply ends up with a phase, Reading and
// Context are done (phase reaches facts or later) within 4 player turns, and
// the DM asks at most 1 question per reply on average. Exit 0 on skip or
// pass, 1 otherwise.
//
// Run from backend/ with `node --import tsx ../scripts/dm-eval.mjs`: tsx loads
// the backend TypeScript sources directly.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

const PLATFORM = "openshift";
const DIFFICULTY = "easy";
const SCENARIO_ID = "openshift-easy-master-node-deleted";
const PHASES = ["reading", "context", "facts", "theory", "action"];
const MAX_TURNS_FOR_CONTEXT = 4;
const MAX_AVG_QUESTIONS = 1;
const MIN_SCORED_SHARE = 0.9;
const MAX_AI_CALLS_PER_TURN = 1.3;

// Partial, realistic answers: each turn surfaces the key fact for its phase
// and leaves out the rest of the Dashboard, like a real player would.
const PLAYER_TURNS = [
  "The ticket says a master node disappeared after a maintenance window and the alerts have not cleared. Odd that it is only Sev3 when one more lost master would lose etcd quorum.",
  "Dashboard: etcdMembersDown is critical with one member down, and MachineWithNoRunningPhase says master-2 is in phase Failed.",
  "The last patch upgrade finished days ago, so I don't think it is upgrade related. Let's check the machines and the control plane machine set.",
  "oc get machines shows ocp-prod-eastus2-04-x7k2p-master-2 Failed with no backing VM, and the control plane machine set has 2 of 3 ready but created no replacement.",
  "My theory: the VM was deleted in Azure, the Machine still exists in phase Failed, so the control plane machine set never replaces it and etcd runs on two members.",
  "I'll confirm the two remaining etcd members are healthy and take an etcd backup, then delete the failed master Machine so the control plane machine set creates a replacement.",
];

function pickModel(env) {
  for (const key of [
    "DM_EVAL_MODEL",
    "OCI_OPENROUTER_MODEL_CHAT",
    "OCI_OPENROUTER_MODEL",
    "AI_OPENROUTER_MODEL_CHAT",
    "AI_OPENROUTER_MODEL",
  ]) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return null;
}

// Prose only: markers, code and links are not questions to the player.
function visibleProse(reply) {
  return reply
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\[(PHASE|SCORE)[^\]]*\]/g, " ")
    .replace(/\[RESOLVED\]/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();
}

function countQuestions(prose) {
  return (prose.match(/\?+/g) ?? []).length;
}

const pct = (part, whole) => (whole === 0 ? 0 : Math.round((part / whole) * 100));

async function main() {
  const apiKey =
    [process.env.OPENROUTER_API_KEY, process.env.AI_OPENROUTER_API_KEY]
      .map((value) => (value ?? "").trim())
      .find((value) => value.length > 0) ?? "";
  if (!apiKey) {
    console.log("SKIP dm-eval: set OPENROUTER_API_KEY in the environment to run the live DM pacing eval.");
    return 0;
  }
  const model = pickModel(process.env);
  if (!model) {
    console.error("dm-eval: no model; set DM_EVAL_MODEL or OCI_OPENROUTER_MODEL.");
    return 1;
  }

  const runs = Number.parseInt(process.env.DM_EVAL_RUNS ?? "1", 10);
  if (!Number.isInteger(runs) || runs < 1) {
    console.error("dm-eval: DM_EVAL_RUNS must be a positive integer.");
    return 1;
  }

  // The backend runtime reads its provider settings from process.env.
  process.env.AI_PROVIDER = "openrouter";
  process.env.AI_OPENROUTER_API_KEY = apiKey;
  process.env.AI_OPENROUTER_MODEL = model;
  process.env.AI_OPENROUTER_MODEL_CHAT = model;
  process.env.AI_MOCK_MODE = "false";
  // The eval measures the model, so the shared budget must not refuse a
  // repair half-way through; every request is still counted below.
  process.env.AI_GLOBAL_BUDGET_ENABLED = "false";
  process.env.KNOWLEDGE_BASE_DIR ??= resolve(REPO_ROOT, "knowledge_base");
  process.env.SCENARIO_CATALOG_DIR ??= resolve(REPO_ROOT, "scenarios");

  // Every provider request goes through the global fetch, the follow-up a
  // tool-only reply triggers included, so counting here is counting what the
  // shared budget is charged.
  let providerRequests = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/chat/completions")) providerRequests += 1;
    return realFetch(input, init);
  };

  const backend = (path) => import(resolve(REPO_ROOT, "backend/src/lib", path));
  const { buildSystemPrompt } = await backend("prompts/system.ts");
  const { getRuntimePlatformProfile } = await backend("platform-profiles.ts");
  const { loadKnowledgeSections, queryKnowledgeSections } = await backend("knowledge.ts");
  const { getCatalogScenario } = await backend("scenario-catalog.ts");
  const { streamAiText, getTurnFeedbackMode, AiToolCallEvent } = await backend("ai-runtime.ts");
  const { createPhaseMarkerFallback } = await backend("phase-marker-fallback.ts");
  const { TURN_FEEDBACK_TOOL, toModelHistoryMessage } = await backend("turn-feedback-tool.ts");
  const { needsScoreRepair, repairTurnScores } = await backend("turn-feedback-repair.ts");
  const {
    TURN_FEEDBACK_TOOL_NAME,
    extractInlinePhase,
    extractInlineScores,
    parseTurnFeedbackArguments,
    resolveTurnFeedback,
  } = await import(resolve(REPO_ROOT, "shared/types/turn-feedback.ts"));

  const mode = getTurnFeedbackMode("openrouter");
  const withTool = mode === "tool";
  const maxTokens = Number.parseInt(process.env.AI_MAX_CHAT_TOKENS ?? "16384", 10) || 16384;
  const scenario = await getCatalogScenario({
    platform: PLATFORM,
    difficulty: DIFFICULTY,
    scenarioId: SCENARIO_ID,
  });
  const profile = getRuntimePlatformProfile(PLATFORM);
  const sections = await loadKnowledgeSections(PLATFORM);

  const allRows = [];

  const runTranscript = async (run) => {
    // What the frontend keeps and sends back: text, plus the call it made.
    const history = [];
    const rows = [];
    let phase = "reading";
    let contextDoneAt = null;

    for (const [index, playerText] of PLAYER_TURNS.entries()) {
      const turn = index + 1;
      history.push({ role: "user", content: playerText });
      const knowledgeBase = queryKnowledgeSections(
        sections,
        [scenario.title, scenario.description, ...scenario.clusterContext.alerts.map((a) => a.name)],
        8000,
        playerText,
      );

      const requestsBefore = providerRequests;
      let modelReply = "";
      let toolCall = "none";
      let feedback = null;
      for await (const chunk of streamAiText({
        system: buildSystemPrompt(knowledgeBase, scenario, phase, profile, mode),
        messages: history.map((message) => toModelHistoryMessage(message, mode)),
        maxTokens,
        route: "chat",
        ...(withTool ? { tools: [TURN_FEEDBACK_TOOL] } : {}),
      })) {
        if (chunk instanceof AiToolCallEvent) {
          // The route keeps the first valid call and drops the rest.
          if (feedback || chunk.name !== TURN_FEEDBACK_TOOL_NAME) continue;
          feedback = parseTurnFeedbackArguments(chunk.args);
          toolCall = feedback ? "valid" : "invalid";
          continue;
        }
        if (typeof chunk === "string") modelReply += chunk;
      }
      // Hybrid: the route's own repair, when the reply carried no valid score.
      let repair = "none";
      if (mode === "hybrid" && needsScoreRepair(modelReply)) {
        feedback = await repairTurnScores({
          history: history.map((message) => toModelHistoryMessage(message, mode)),
          reply: modelReply,
          scenario,
        });
        repair = feedback ? "scored" : "failed";
      }
      const aiCalls = providerRequests - requestsBefore;

      // The chat route's fallback: restate the current phase when neither the
      // call nor the text carried one.
      let reply = modelReply;
      if (!feedback?.phase) {
        const fallback = createPhaseMarkerFallback(phase);
        fallback.observe(modelReply);
        reply += fallback.fallbackChunk() ?? "";
      }
      history.push({ role: "assistant", content: reply, ...(feedback ? { feedback } : {}) });

      // Exactly what useChat scores from: the call if it carried a score,
      // otherwise the inline markers.
      const verdict = resolveTurnFeedback(reply, feedback);
      const phaseSource = feedback?.phase
        ? "tool"
        : extractInlinePhase(modelReply)
          ? "marker"
          : verdict.phase
            ? "fallback"
            : "none";
      phase = verdict.phase ?? phase;
      if (contextDoneAt === null && PHASES.indexOf(phase) >= PHASES.indexOf("facts")) {
        contextDoneAt = turn;
      }
      const prose = visibleProse(reply);
      const row = {
        turn,
        phaseSource,
        toolCall,
        toolScores: feedback?.scores.length ?? 0,
        inlineScores: extractInlineScores(modelReply).length,
        scored: verdict.scoreSource === "tool" && repair === "scored" ? "repair" : verdict.scoreSource,
        repair,
        aiCalls,
        // A bare command: code and nothing the player can read around it.
        codeOnly: prose === "" && /`/.test(modelReply),
        questions: countQuestions(prose),
      };
      rows.push(row);
      const scores = verdict.scores.map((s) => `${s.dimension}${s.points > 0 ? "+" : ""}${s.points}`);
      console.log(
        `run ${run} turn ${turn}: phase=${phase} phase_source=${row.phaseSource} tool_call=${row.toolCall} ` +
          `tool_scores=${row.toolScores} inline_scores=${row.inlineScores} scored=${row.scored} repair=${row.repair} ` +
          `ai_calls=${row.aiCalls} code_only=${row.codeOnly ? "yes" : "no"} chars=${prose.length} ` +
          `words=${prose.split(/\s+/).filter(Boolean).length} questions=${row.questions} scores=[${scores.join(" ")}]`,
      );
      if (process.env.DM_EVAL_VERBOSE === "1") {
        console.log(
          `  player: ${playerText}\n  dm: ${reply.replace(/\n/g, "\n      ")}\n` +
            `  feedback: ${feedback ? JSON.stringify(feedback) : "none"}\n`,
        );
      }
    }

    const missingPhase = rows.filter((row) => row.phaseSource === "none").length;
    const avgQuestions = rows.reduce((sum, row) => sum + row.questions, 0) / rows.length;
    const checks = [
      [`replies without a phase: ${missingPhase} (need 0)`, missingPhase === 0],
      [
        `reading+context done at turn: ${contextDoneAt ?? "never"} (need <= ${MAX_TURNS_FOR_CONTEXT})`,
        contextDoneAt !== null && contextDoneAt <= MAX_TURNS_FOR_CONTEXT,
      ],
      [
        `avg questions per reply: ${avgQuestions.toFixed(2)} (need <= ${MAX_AVG_QUESTIONS})`,
        avgQuestions <= MAX_AVG_QUESTIONS,
      ],
    ];
    for (const [label, ok] of checks) {
      console.log(`run ${run}: ${label} ${ok ? "PASS" : "FAIL"}`);
    }
    const unscored = rows.filter((row) => row.scored === "none").map((row) => row.turn);
    console.log(
      `run ${run}: replies scored: ${rows.length - unscored.length}/${rows.length} ` +
        `(unscored turns: ${unscored.join(",") || "none"}; gated over all runs)`,
    );
    const codeOnlyTurns = rows.filter((row) => row.codeOnly).map((row) => row.turn);
    console.log(
      `run ${run}: code-only replies: ${codeOnlyTurns.length}/${rows.length} (turns: ${codeOnlyTurns.join(",") || "none"})`,
    );
    const passed = checks.every(([, ok]) => ok);
    console.log(`run ${run}: phase/pacing ${passed ? "PASS" : "FAIL"}`);
    allRows.push(...rows);
    return passed;
  };

  console.log(
    `dm-eval: model=${model} scenario=${SCENARIO_ID} turns=${PLAYER_TURNS.length} runs=${runs} feedback=${mode}`,
  );
  let pacingRuns = 0;
  for (let run = 1; run <= runs; run += 1) {
    if (await runTranscript(run)) pacingRuns += 1;
  }

  const total = allRows.length;
  const count = (predicate) => allRows.filter(predicate).length;
  const scored = count((row) => row.scored !== "none");
  const scoredOk = scored / total >= MIN_SCORED_SHARE;
  const callsPerTurn = allRows.reduce((sum, row) => sum + row.aiCalls, 0) / total;
  const callsOk = callsPerTurn <= MAX_AI_CALLS_PER_TURN;
  const pacingOk = pacingRuns === runs;

  // Reported apart while the tool is new: which channel the scores came from,
  // and whether the model writes its text and calls the tool in one response.
  console.log(
    `dm-eval: score source: tool ${count((row) => row.scored === "tool")}, ` +
      `repair ${count((row) => row.scored === "repair")}, ` +
      `inline ${count((row) => row.scored === "inline")}, none ${count((row) => row.scored === "none")}`,
  );
  console.log(
    `dm-eval: replies with inline score markers: ${count((row) => row.inlineScores > 0)}/${total}; ` +
      `with a turn_feedback call: valid ${count((row) => row.toolCall === "valid")}, ` +
      `invalid ${count((row) => row.toolCall === "invalid")}, none ${count((row) => row.toolCall === "none")}`,
  );
  if (mode === "hybrid") {
    const attempted = count((row) => row.repair !== "none");
    console.log(
      `dm-eval: repair rate: ${attempted}/${total} replies (${pct(attempted, total)}%) needed a repair call; ` +
        `${count((row) => row.repair === "scored")} scored, ${count((row) => row.repair === "failed")} stayed unscored`,
    );
  }
  if (withTool) {
    console.log(
      `dm-eval: text and call in one response: ${count((row) => row.toolCall !== "none" && row.aiCalls === 1)}/${total}; ` +
        `call without text, asked again: ${count((row) => row.toolCall !== "none" && row.aiCalls > 1)}/${total}`,
    );
  }
  console.log(
    `dm-eval: phase source: tool ${count((row) => row.phaseSource === "tool")}, ` +
      `marker ${count((row) => row.phaseSource === "marker")}, fallback ${count((row) => row.phaseSource === "fallback")}`,
  );
  console.log(
    `dm-eval: replies scored ${scored}/${total} (${pct(scored, total)}%, need >= ${MIN_SCORED_SHARE * 100}%) ${scoredOk ? "PASS" : "FAIL"}`,
  );
  console.log(
    `dm-eval: AI calls per turn ${callsPerTurn.toFixed(2)} (need <= ${MAX_AI_CALLS_PER_TURN}) ${callsOk ? "PASS" : "FAIL"}`,
  );
  console.log(`dm-eval: runs passing phase/pacing ${pacingRuns}/${runs} ${pacingOk ? "PASS" : "FAIL"}`);
  const passed = scoredOk && callsOk && pacingOk;
  console.log(`dm-eval: ${passed ? "PASS" : "FAIL"}`);
  return passed ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    // The message only: a provider error object can carry request details.
    console.error(`dm-eval: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
