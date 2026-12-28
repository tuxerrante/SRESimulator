#!/usr/bin/env node
// Moves OpenShift patch versions to the newest patches of the same minor, and
// reports the rest for a person. docs/platform-versions.md has the rules.
//
//   --windows          the sample upgrades in shared/platform-versions.ts, and
//                      the support dates of the windows
//   --scenarios <dir>  the catalog in <dir>/<platform>/<difficulty>/*.json
//                      (repeatable)
//   --report <file>    also write the Markdown report there
//   --check            change no version; exit 1 if one is out of date
//   --data <dir>       read the upstream files from <dir>, not the network
//
// Exit codes: 0 done, 1 changes needed (--check), 2 error, nothing changed.
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const MODULE_FILE = fileURLToPath(new URL("../shared/platform-versions.ts", import.meta.url));
const RAW = "https://raw.githubusercontent.com";
const LIFECYCLE_URL = `${RAW}/endoflife-date/endoflife.date/master/products/`;
const CHANNEL_URL = `${RAW}/openshift/cincinnati-graph-data/master/channels/`;
// AKS publishes no patch list, so only its support dates are read.
const LIFECYCLES = {
  openshift: "red-hat-openshift.md",
  "aro-hcp": "red-hat-openshift.md",
  aks: "azure-kubernetes-service.md",
};

async function fetchText(url, dataDir) {
  if (dataDir) return readFile(path.join(dataDir, path.basename(url)), "utf8");
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response.text();
}

const minorOf = (version) => version.split(".").slice(0, 2).join(".");
const compareVersions = (a, b) => a.localeCompare(b, "en", { numeric: true });

function assertDate(value, label) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "") || Number.isNaN(Date.parse(value))) {
    throw new Error(`${label}: expected a YYYY-MM-DD date, got ${value}`);
  }
  return value;
}

/** Minors with their dates, from the releases list of an endoflife.date page. */
function parseLifecycle(text, platform) {
  const list = /^releases:\s*\n([\s\S]*?)^---$/m.exec(text)?.[1] ?? "";
  return list.split(/^ {2}- /m).slice(1).map((entry) => {
    const field = (name) => new RegExp(`^\\s*${name}: *"?([^"\\s]*)`, "m").exec(entry)?.[1];
    const minor = field("releaseCycle");
    if (!/^\d+\.\d+$/.test(minor ?? "")) throw new Error(`${platform}: bad releaseCycle ${minor}`);
    const label = `${platform} ${minor}`;
    const ends = [assertDate(field("eol"), label)];
    // Extended support counts for OpenShift only: ARO HCP has none, AKS LTS is paid.
    if (platform === "openshift" && field("eoes")) ends.push(assertDate(field("eoes"), label));
    return { minor, released: assertDate(field("releaseDate"), label), end: ends.sort().at(-1) };
  });
}

/** Released patches of `minor` in its stable channel, oldest first. */
function parseChannel(text, minor) {
  const [head, list] = text.split(/^versions:\s*$/m);
  if (list === undefined || !head.split("\n").includes(`name: stable-${minor}`)) {
    throw new Error(`stable-${minor}: unexpected file`);
  }
  const patches = new Set();
  for (const line of list.split("\n")) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const match = /^\s*- (\d+\.\d+\.\d+)([-+]\S+)?\s*(#.*)?$/.exec(line);
    if (!match) throw new Error(`stable-${minor}: unexpected line ${line}`);
    if (!match[2] && minorOf(match[1]) === minor) patches.add(match[1]);
  }
  if (patches.size === 0) throw new Error(`stable-${minor}: no ${minor} patch`);
  return [...patches].sort(compareVersions);
}

/** Computes the new file contents and the report; writes nothing. */
export async function refresh({ windows, scenarios = [], data, today, moduleFile = MODULE_FILE }) {
  const writes = [];
  const changes = [];
  const review = [];
  const channels = {};

  /** `text` with the newest of `versions` moved to the newest patch of its minor, and so on back. */
  async function bump(label, text, versions) {
    const moves = new Map();
    for (const minor of new Set(versions.map(minorOf))) {
      channels[minor] ??= parseChannel(await fetchText(`${CHANNEL_URL}stable-${minor}.yaml`, data), minor);
      const old = [...new Set(versions.filter((v) => minorOf(v) === minor))].sort(compareVersions);
      const next = channels[minor].slice(-old.length);
      // Too few patches upstream, or one would go back: leave this minor alone.
      if (next.length < old.length || old.some((v, i) => compareVersions(next[i], v) < 0)) continue;
      old.forEach((version, i) => version !== next[i] && moves.set(version, next[i]));
    }
    if (moves.size > 0) changes.push(`${label}: ${[...moves].map((m) => m.join(" to ")).join(", ")}`);
    // One pass, so a version that is both an old and a new value moves once.
    return text.replace(/(?<![\d.])\d+\.\d+\.\d+(?!\d|\.\d)/g, (v) => moves.get(v) ?? v);
  }

  if (windows) {
    const original = await readFile(moduleFile, "utf8");
    const reviewBy = assertDate(/^ {2}reviewBy: "(.*)",$/m.exec(original)?.[1], "reviewBy");
    const notice = new Date(Date.parse(today) + 30 * 86_400_000).toISOString().slice(0, 10);
    if (reviewBy <= notice) review.push(`The windows are due for review by ${reviewBy}.`);
    let text = original;
    for (const [platform, file] of Object.entries(LIFECYCLES)) {
      const block = new RegExp(`^  "?${platform}"?: defineWindow\\([^}]*\\}`, "m").exec(original)?.[0] ?? "";
      const minors = [...(/minors: \[(.*)\]/.exec(block)?.[1] ?? "").matchAll(/"(.*?)"/g)].map((m) => m[1]);
      const sample = /sampleUpgrade: \{ from: "(\d+\.\d+\.\d+)", to: "(\d+\.\d+\.\d+)" \}/.exec(block);
      if (minors.length === 0 || !sample) throw new Error(`cannot read the ${platform} window`);
      const cycles = parseLifecycle(await fetchText(LIFECYCLE_URL + file, data), platform);
      for (const minor of minors) {
        const end = cycles.find((cycle) => cycle.minor === minor)?.end;
        if (!end) throw new Error(`${platform} ${minor} is missing from ${file}`);
        // The workflow fails on "Urgent".
        if (end <= notice) review.push(`**Urgent** ${platform} ${minor}: end of life ${end}.`);
        else if (end <= reviewBy) review.push(`${platform} ${minor}: end of life ${end}, before the review.`);
      }
      for (const { minor, released, end } of cycles) {
        if (compareVersions(minor, minors.at(-1)) > 0 && released <= today && end > today) {
          review.push(`${platform} ${minor}: released ${released}, not in the window.`);
        }
      }
      if (platform === "aks") continue;
      const bumped = await bump(`${platform} sample upgrade`, block, sample.slice(1));
      text = text.replace(block, () => bumped);
    }
    if (text !== original) writes.push([moduleFile, text]);
  }

  for (const dir of scenarios) {
    const files = (await readdir(dir, { recursive: true }))
      .filter((name) => /^(openshift|aro-hcp)\/(easy|medium|hard)\/[^/]+\.json$/.test(name));
    if (files.length === 0) throw new Error(`no OpenShift or ARO HCP scenario under ${dir}`);
    for (const name of files.sort()) {
      const original = await readFile(path.join(dir, name), "utf8");
      const { version, upgradeHistory = [] } = JSON.parse(original).clusterContext;
      const versions = [version, ...upgradeHistory.flatMap(({ from, to }) => [from, to])];
      if (versions.some((v) => !/^\d+\.\d+\.\d+$/.test(v))) throw new Error(`${name}: bad version`);
      const text = await bump(`\`${name}\``, original, versions);
      if (text !== original) writes.push([path.join(dir, name), text]);
    }
  }

  const lines = ["# Platform version refresh", "", "## Changes", ""];
  lines.push(...(changes.length > 0 ? changes.map((line) => `- ${line}`) : ["No version change needed."]));
  if (review.length > 0) lines.push("", "## Needs a person", "", ...review.map((line) => `- [ ] ${line}`));
  return { writes, report: `${lines.join("\n")}\n` };
}

async function main() {
  const { values } = parseArgs({
    options: {
      windows: { type: "boolean" },
      scenarios: { type: "string", multiple: true },
      report: { type: "string" },
      check: { type: "boolean" },
      data: { type: "string" },
    },
  });
  if (!values.windows && !values.scenarios) throw new Error("pass --windows, --scenarios <dir> or both");
  const today = new Date().toISOString().slice(0, 10);
  const { writes, report } = await refresh({ ...values, today });
  // The report goes first: a bad --report path must not leave changed files.
  if (values.report) await writeFile(values.report, report);
  if (!values.check) for (const [file, text] of writes) await writeFile(file, text);
  process.stdout.write(report);
  return values.check && writes.length > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main().catch((error) => {
    console.error(`refresh-platform-versions: ${error.message}`);
    return 2;
  });
}
