#!/usr/bin/env node
// Opt-in live check of the Dungeon Master's pacing (`make test-dm-eval`).
//
// Replays a scripted six-turn player transcript against the real chat system
// prompt (buildSystemPrompt + the platform knowledge base + a catalog
// scenario) through the backend's own OpenRouter runtime, then reports per
// turn the phase reached, whether the reply the UI receives carried a
// [PHASE:...] marker (phase_marker, after the chat route's fallback) and
// whether the model wrote one itself (model_marker), how many [SCORE:...]
// markers it carried, whether the model replied with nothing but code
// (code_only), the reply length and how many questions the DM asked.
// It needs a live key, so it is never wired into CI.
//
// Inputs (environment only; the key is never printed):
//   OPENROUTER_API_KEY (or AI_OPENROUTER_API_KEY)  required, else the run skips
//   DM_EVAL_MODEL, else OCI_OPENROUTER_MODEL_CHAT, OCI_OPENROUTER_MODEL,
//     AI_OPENROUTER_MODEL_CHAT, AI_OPENROUTER_MODEL  model slug
//   DM_EVAL_RUNS=N  repeat the whole transcript N times (default 1)
//   DM_EVAL_VERBOSE=1  also print each reply
//
// A run passes when every reply the UI receives carries a [PHASE:...] marker,
// all but at most one reply carry a [SCORE:...] marker, Reading and
// Context are both done (phase reaches facts or later) within 4 player turns,
// and the DM asks at most 1 question per reply on average. model_marker and
// code_only are reported, not gated. Exit 0 on skip or when every run passes, 1 otherwise.
//
// Run from backend/ with `node --import tsx ../scripts/dm-eval.mjs`: tsx loads
// the backend TypeScript sources directly.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

const PLATFORM = "aro-classic";
const DIFFICULTY = "easy";
const SCENARIO_ID = "aro-classic-easy-master-node-deleted";
const PHASES = ["reading", "context", "facts", "theory", "action"];
const MAX_TURNS_FOR_CONTEXT = 4;
const MAX_AVG_QUESTIONS = 1;
// Scoring is the game's real-time feedback, and the prompt asks for a score
// marker on every reply. One miss is tolerated as model variance; code_only
// shows whether it was a bare command reply.
const MAX_UNSCORED_REPLIES = 1;
const SCORE_DIMENSIONS = ["efficiency", "safety", "documentation", "accuracy"];

// Partial, realistic answers: each turn surfaces the key fact for its phase
// and leaves out the rest of the Dashboard, like a real player would.
const PLAYER_TURNS = [
  "The ticket says a master node disappeared after maintenance and some operators are degraded. Odd that it is only Sev3 when the control plane lost redundancy.",
  "Dashboard: 8 nodes, and ControlPlaneMachineMissing is critical, so one master machine has no backing VM.",
  "The upgrade to 4.19.11 finished days ago, so I don't think it is upgrade related. Let's check the machines.",
  "oc get machines shows master-eastus2-2 with no node and no backing VM. Looks like the VM was deleted during maintenance.",
  "My theory: the master VM was removed and the Machine API never reconciled a replacement, so etcd runs on two members.",
  "I'll back up the machine object, then delete the failed master machine so the control plane machine set recreates it.",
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

// Same rule as frontend/src/lib/chat-markers.ts extractPhase: the first marker wins.
function replyPhase(reply) {
  const phase = reply.match(/\[PHASE:(\w+)\]/)?.[1];
  return PHASES.includes(phase) ? phase : null;
}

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
  process.env.KNOWLEDGE_BASE_DIR ??= resolve(REPO_ROOT, "knowledge_base");
  process.env.SCENARIO_CATALOG_DIR ??= resolve(REPO_ROOT, "scenarios");

  const backend = (path) => import(resolve(REPO_ROOT, "backend/src/lib", path));
  const { buildSystemPrompt } = await backend("prompts/system.ts");
  const { getRuntimePlatformProfile } = await backend("platform-profiles.ts");
  const { loadKnowledgeSections, queryKnowledgeSections } = await backend("knowledge.ts");
  const { getCatalogScenario } = await backend("scenario-catalog.ts");
  const { generateAiText } = await backend("ai-runtime.ts");
  const { createPhaseMarkerFallback } = await backend("phase-marker-fallback.ts");

  const maxTokens = Number.parseInt(process.env.AI_MAX_CHAT_TOKENS ?? "16384", 10) || 16384;
  const scenario = await getCatalogScenario({
    platform: PLATFORM,
    difficulty: DIFFICULTY,
    scenarioId: SCENARIO_ID,
  });
  const profile = getRuntimePlatformProfile(PLATFORM);
  const sections = await loadKnowledgeSections(PLATFORM);

  const runTranscript = async (run) => {
    const messages = [];
    const rows = [];
    let phase = "reading";
    let contextDoneAt = null;

    for (const [index, playerText] of PLAYER_TURNS.entries()) {
      const turn = index + 1;
      messages.push({ role: "user", content: playerText });
      const knowledgeBase = queryKnowledgeSections(
        sections,
        [scenario.title, scenario.description, ...scenario.clusterContext.alerts.map((a) => a.name), playerText],
        8000,
      );
      const modelReply = await generateAiText({
        system: buildSystemPrompt(knowledgeBase, scenario, phase, profile),
        messages,
        maxTokens,
        route: "chat",
      });
      // What the chat route streams and the frontend sends back as history:
      // the model's text plus the phase fallback when the model left it out.
      const fallback = createPhaseMarkerFallback(phase);
      fallback.observe(modelReply);
      const reply = modelReply + (fallback.fallbackChunk() ?? "");
      messages.push({ role: "assistant", content: reply });

      const modelMarker = replyPhase(modelReply) !== null;
      const markerPhase = replyPhase(reply);
      phase = markerPhase ?? phase;
      if (contextDoneAt === null && PHASES.indexOf(phase) >= PHASES.indexOf("facts")) {
        contextDoneAt = turn;
      }
      const prose = visibleProse(reply);
      // Same filter as frontend/src/lib/chat-markers.ts extractScoreMarkers:
      // the UI drops markers whose dimension is not one of these.
      const scores = [...reply.matchAll(/\[SCORE:(\w+):([+-]\d+):[^\]]+\]/g)]
        .filter((m) => SCORE_DIMENSIONS.includes(m[1]))
        .map((m) => `${m[1]}${m[2]}`);
      const row = {
        turn,
        phaseMarker: markerPhase !== null,
        modelMarker,
        // A bare command: code and nothing the player can read around it.
        codeOnly: prose === "" && /`/.test(modelReply),
        scoreCount: scores.length,
        questions: countQuestions(prose),
      };
      rows.push(row);
      console.log(
        `run ${run} turn ${turn}: phase=${phase} phase_marker=${row.phaseMarker ? "yes" : "no"} ` +
          `model_marker=${row.modelMarker ? "yes" : "no"} code_only=${row.codeOnly ? "yes" : "no"} ` +
          `score_markers=${row.scoreCount} chars=${prose.length} words=${prose.split(/\s+/).filter(Boolean).length} ` +
          `questions=${row.questions} scores=[${scores.join(" ")}]`,
      );
      if (process.env.DM_EVAL_VERBOSE === "1") {
        console.log(`  player: ${playerText}\n  dm: ${reply.replace(/\n/g, "\n      ")}\n`);
      }
    }

    const missingPhase = rows.filter((row) => !row.phaseMarker).length;
    const unscoredTurns = rows.filter((row) => row.scoreCount === 0).map((row) => row.turn);
    const avgQuestions = rows.reduce((sum, row) => sum + row.questions, 0) / rows.length;
    const checks = [
      [`replies without a phase marker: ${missingPhase} (need 0)`, missingPhase === 0],
      [
        `replies with a score marker: ${rows.length - unscoredTurns.length}/${rows.length} ` +
          `(need >= ${rows.length - MAX_UNSCORED_REPLIES}; missed turns: ${unscoredTurns.join(",") || "none"})`,
        unscoredTurns.length <= MAX_UNSCORED_REPLIES,
      ],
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
    // Raw model compliance, reported but not gated: the route's fallback
    // covers a missing phase marker, and a code-only reply already shows up as
    // an unscored turn when it drops the score.
    console.log(
      `run ${run}: replies whose model output had a phase marker: ${rows.filter((row) => row.modelMarker).length}/${rows.length}`,
    );
    const codeOnlyTurns = rows.filter((row) => row.codeOnly).map((row) => row.turn);
    console.log(
      `run ${run}: code-only replies: ${codeOnlyTurns.length}/${rows.length} (turns: ${codeOnlyTurns.join(",") || "none"})`,
    );
    const passed = checks.every(([, ok]) => ok);
    console.log(`run ${run}: ${passed ? "PASS" : "FAIL"}`);
    return passed;
  };

  console.log(`dm-eval: model=${model} scenario=${SCENARIO_ID} turns=${PLAYER_TURNS.length} runs=${runs}`);
  let passedRuns = 0;
  for (let run = 1; run <= runs; run += 1) {
    if (await runTranscript(run)) passedRuns += 1;
  }
  console.log(
    `dm-eval: ${passedRuns}/${runs} runs passed (${Math.round((passedRuns / runs) * 100)}%) ${passedRuns === runs ? "PASS" : "FAIL"}`,
  );
  return passedRuns === runs ? 0 : 1;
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
