#!/usr/bin/env node
// Keeps the platform versions the game shows inside their support windows.
// Renovate moves pins; these are support windows, so the rules live here.
//
//   --windows          refresh shared/platform-versions.ts
//   --scenarios <dir>  repin the catalog in <dir>/<platform>/<difficulty>/*.json
//                      (repeatable; <dir> may be outside this repository)
//   --report <file>    write the Markdown report there as well as to stdout
//   --check            write no version change; exit 1 if one is needed
//   --data <dir>       read the upstream files from <dir>, not from the network
//   --root <dir>       repository root (default: this script's repository)
//   --today <date>     YYYY-MM-DD, for tests
//
// Exit codes: 0 done, 1 changes needed (--check), 2 error. On any upstream or
// local surprise nothing is written. docs/platform-versions.md has the rules
// and what a person still has to check.
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const MODULE_FILE = "shared/platform-versions.ts";
const PLATFORMS = ["openshift", "aro-hcp", "aks"];
const DIFFICULTIES = ["easy", "medium", "hard"];
const REVIEW_DAYS = 90;
// With nothing else to change, the dates move only this close to the review,
// so a quiet week opens no pull request.
const RENEW_WITHIN_DAYS = 30;

const RAW = "https://raw.githubusercontent.com";
const LIFECYCLE_FILES = {
  openshift: "red-hat-openshift.md",
  aks: "azure-kubernetes-service.md",
};
const channelFile = (minor) => `stable-${minor}.yaml`;
const kubernetesFile = (minor) => `openshift-kubernetes-${minor}.Dockerfile`;

function sourceUrl(name) {
  const kubernetes = /^openshift-kubernetes-(.+)\.Dockerfile$/.exec(name);
  if (kubernetes) {
    return `${RAW}/openshift/kubernetes/release-${kubernetes[1]}/openshift-hack/images/hyperkube/Dockerfile.rhel`;
  }
  return name.startsWith("stable-")
    ? `${RAW}/openshift/cincinnati-graph-data/master/channels/${name}`
    : `${RAW}/endoflife-date/endoflife.date/master/products/${name}`;
}

/** Reads an upstream file by name; null when it does not exist. */
function createReader(dataDir) {
  const cache = new Map();
  const load = async (name) => {
    if (dataDir) {
      const file = path.join(dataDir, name);
      return existsSync(file) ? readFile(file, "utf8") : null;
    }
    const response = await fetch(sourceUrl(name), { signal: AbortSignal.timeout(30_000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`${sourceUrl(name)} answered HTTP ${response.status}`);
    return response.text();
  };
  return (name) => {
    if (!cache.has(name)) cache.set(name, load(name));
    return cache.get(name);
  };
}

const minorOf = (version) => version.split(".").slice(0, 2).join(".");

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  return a[0] - b[0] || a[1] - b[1] || (a[2] ?? 0) - (b[2] ?? 0);
}

function assertDate(value, label) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value ?? "") ? new Date(`${value}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`${label}: expected a YYYY-MM-DD date, got ${JSON.stringify(value)}`);
  }
  return value;
}

function addDays(date, days) {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

/**
 * The top-level `releases:` list of an endoflife.date product page, oldest
 * first. Not a YAML parser: any line it does not know the shape of is an
 * error. A `releases:` nested under `auto` is indented, so it is not matched.
 */
export function parseLifecycle(text, label) {
  const lines = text.split(/\r?\n/);
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) throw new Error(`${label}: no front matter`);
  const front = lines.slice(1, end);
  const starts = front.flatMap((line, index) => (/^releases:\s*$/.test(line) ? [index] : []));
  if (starts.length !== 1) {
    throw new Error(`${label}: expected one top-level releases list, found ${starts.length}`);
  }
  const cycles = [];
  for (const line of front.slice(starts[0] + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) break;
    const match = /^( {2}- | {4})([A-Za-z]+):\s*(.*?)\s*$/.exec(line);
    if (!match) throw new Error(`${label}: unexpected line in releases: ${line}`);
    if (match[1] === "  - ") cycles.push({});
    if (cycles.length === 0) throw new Error(`${label}: releases does not start with a list item`);
    if (match[2] in cycles.at(-1)) throw new Error(`${label}: repeated key in releases: ${line}`);
    cycles.at(-1)[match[2]] = match[3].replace(/\s+#.*$/, "").replace(/^(["'])(.*)\1$/, "$2");
  }
  if (cycles.length === 0) throw new Error(`${label}: the releases list is empty`);
  const seen = new Set();
  for (const cycle of cycles) {
    const minor = cycle.releaseCycle;
    if (!/^\d+\.\d+$/.test(minor ?? "") || seen.has(minor)) {
      throw new Error(`${label}: bad or repeated releaseCycle ${JSON.stringify(minor)}`);
    }
    seen.add(minor);
    assertDate(cycle.releaseDate, `${label} ${minor} releaseDate`);
    assertDate(cycle.eol, `${label} ${minor} eol`);
    if (cycle.eoes !== undefined) assertDate(cycle.eoes, `${label} ${minor} eoes`);
    if (cycle.eol <= cycle.releaseDate) {
      throw new Error(`${label}: ${minor} ends before it is released`);
    }
  }
  return cycles.sort((a, b) => compareVersions(a.releaseCycle, b.releaseCycle));
}

/** Patches of `minor` in its stable channel, oldest first. */
export function parseChannel(text, minor) {
  const label = channelFile(minor);
  const lines = text.split(/\r?\n/);
  if (!lines.includes(`name: stable-${minor}`)) throw new Error(`${label}: wrong channel name`);
  const start = lines.indexOf("versions:");
  if (start < 0) throw new Error(`${label}: no versions list`);
  const versions = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^[^\s-]/.test(line)) break;
    const match = /^\s*- (\d+\.\d+\.\d+)([-+][0-9A-Za-z.+-]+)?\s*(#.*)?$/.exec(line);
    if (!match) throw new Error(`${label}: unexpected line in versions: ${line}`);
    // A suffix marks a candidate or a rebuild; players see plain releases.
    if (!match[2] && minorOf(match[1]) === minor) versions.push(match[1]);
  }
  if (versions.length === 0) throw new Error(`${label}: no ${minor} release listed`);
  return [...new Set(versions)].sort(compareVersions);
}

/** Replaces the only match of `pattern`; anything but one match is an error. */
function replaceOnce(text, pattern, replacement, what) {
  const count = [...text.matchAll(new RegExp(pattern, `${pattern.flags}g`))].length;
  if (count !== 1) throw new Error(`expected one ${what}, found ${count}`);
  return text.replace(pattern, replacement);
}

function capture(text, pattern, what) {
  let groups;
  replaceOnce(text, pattern, (...args) => (groups = args)[0], what);
  return groups.slice(1);
}

const blockPattern = (platform) =>
  new RegExp(`^  "?${platform}"?: defineWindow\\(\\{\\n[\\s\\S]*?^  \\}\\),$`, "m");
const MINORS_RE = /minors: \[([^\]]*)\]/;
const SAMPLE_RE = /sampleUpgrade: \{ from: "([\d.]+)", to: "([\d.]+)" \}/;
const KUBERNETES_RE = /(const OPENSHIFT_KUBERNETES_MINORS[^{]*\{\n)([\s\S]*?)(^\};$)/m;
const DOCS_RE = /const OPENSHIFT_DOCS_VERSION = "([\d.]+)";/;

/** The windows declared in shared/platform-versions.ts. */
export function parseModule(text) {
  const windows = {};
  for (const platform of PLATFORMS) {
    const [block] = capture(
      text,
      new RegExp(`(${blockPattern(platform).source})`, "m"),
      `${platform} window`,
    );
    const [list] = capture(block, MINORS_RE, `${platform} minors list`);
    const minors = [...list.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
    if (minors.length === 0 || minors.some((minor) => !/^\d+\.\d+$/.test(minor))) {
      throw new Error(`${MODULE_FILE}: unreadable ${platform} minors [${list}]`);
    }
    const [from, to] = capture(block, SAMPLE_RE, `${platform} sampleUpgrade`);
    windows[platform] = { minors, sample: [from, to] };
  }
  return windows;
}

function updateBlock(text, platform, { minors, sample }) {
  return text.replace(blockPattern(platform), (block) =>
    block
      .replace(MINORS_RE, `minors: [${minors.map((minor) => `"${minor}"`).join(", ")}]`)
      .replace(SAMPLE_RE, `sampleUpgrade: { from: "${sample[0]}", to: "${sample[1]}" }`),
  );
}

/**
 * New patches for the distinct versions a story uses, or null when `patches`
 * has too few. The newest story version of each minor becomes the newest
 * release, the one before it the previous release, and so on, which keeps a
 * pair consecutive and a multi-step or cross-minor story in order. `target`
 * maps each story minor to the minor it should be on.
 */
async function repin(versions, target, patchesOf) {
  const result = new Map();
  for (const minor of new Set(versions.map(minorOf))) {
    const story = [...new Set(versions.filter((v) => minorOf(v) === minor))].sort(compareVersions);
    const moved = target(minor) !== minor;
    const available = await patchesOf(target(minor), moved);
    if (!available) continue;
    const newest = available.slice(-story.length);
    if (newest.length < story.length) {
      if (moved) return null;
      continue;
    }
    // Same minor: only forward, and leave a story already on the newest patch.
    if (
      !moved &&
      (story.at(-1) === newest.at(-1) || story.some((v, i) => compareVersions(newest[i], v) < 0))
    ) {
      continue;
    }
    story.forEach((version, index) => result.set(version, newest[index]));
  }
  return result;
}

/**
 * Where a story's minors go once one of them is gone: all of them shift by
 * the same number of releases, so a cross-minor upgrade stays one. The
 * shortest shift inside `allowed` wins; null when there is none.
 */
export function shiftMinors(storyMinors, allowed, order) {
  const indexes = storyMinors.map((minor) => order.indexOf(minor));
  if (indexes.includes(-1)) return null;
  for (let distance = 0; distance < order.length; distance += 1) {
    for (const shift of [distance, -distance]) {
      const moved = indexes.map((index) => order[index + shift]);
      if (moved.every((minor) => allowed.includes(minor))) {
        return new Map(storyMinors.map((minor, i) => [minor, moved[i]]));
      }
    }
  }
  return null;
}

async function refreshWindows(ctx) {
  const { today, reviewBy, cycles, read, patchesOf, report } = ctx;
  const original = ctx.moduleText;
  const windows = parseModule(original);
  const oldNewest = windows.openshift.minors.at(-1);
  let text = original;

  // openshift: extended update support counts. aro-hcp: the hosted calendar
  // has none. aks: LTS is a paid tier, so only community support counts.
  const endOfLife = (platform, cycle) =>
    platform === "openshift" && cycle.eoes > cycle.eol ? cycle.eoes : cycle.eol;

  for (const platform of PLATFORMS) {
    const window = windows[platform];
    const before = window.minors;
    window.minors = [];
    for (const minor of before) {
      const cycle = cycles[platform].find((entry) => entry.releaseCycle === minor);
      if (!cycle) throw new Error(`${platform} ${minor} is missing from the lifecycle data`);
      const end = endOfLife(platform, cycle);
      if (end > reviewBy) {
        window.minors.push(minor);
      } else {
        report.changes.push(`${platform}: dropped ${minor} (end of life ${end})`);
      }
    }
    if (window.minors.length === 0) throw new Error(`every ${platform} minor would be dropped`);

    // Older supported minors were left out by a person, so only newer ones count.
    const newer = cycles[platform].filter(
      (cycle) =>
        !before.includes(cycle.releaseCycle) &&
        compareVersions(cycle.releaseCycle, before.at(-1)) > 0 &&
        cycle.releaseDate <= today &&
        endOfLife(platform, cycle) > reviewBy,
    );
    for (const { releaseCycle: minor, releaseDate } of newer) {
      if (platform === "aro-hcp") {
        report.review.push(
          `aro-hcp: OpenShift ${minor} is out (${releaseDate}). Add it to the window by hand once the [hosted lifecycle page](https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle-hosted) lists it.`,
        );
        continue;
      }
      if (platform === "openshift") {
        const channel = await read(channelFile(minor));
        if (channel === null || parseChannel(channel, minor).length < 2) {
          report.review.push(
            `openshift: ${minor} is released but its stable channel does not have two patches yet; it will be added when it does.`,
          );
          // Adding a later minor now would leave this one out for good.
          break;
        }
        const [, entries] = capture(text, KUBERNETES_RE, "OpenShift to Kubernetes table");
        if (!entries.includes(`"${minor}":`)) {
          const dockerfile = await read(kubernetesFile(minor));
          const kubernetes = /\bkubernetes=(\d+\.\d+)\.\d+/.exec(dockerfile ?? "")?.[1];
          if (!kubernetes) {
            report.review.push(
              `openshift: ${minor} was not added because its Kubernetes minor could not be read. Add both to ${MODULE_FILE} by hand.`,
            );
            break;
          }
          text = text.replace(KUBERNETES_RE, `$1$2  "${minor}": "${kubernetes}",\n$3`);
        }
      }
      window.minors.push(minor);
      report.changes.push(`${platform}: added ${minor} (released ${releaseDate})`);
    }

    const sampleMinors = [...new Set(window.sample.map(minorOf))];
    const order = cycles[platform].map((cycle) => cycle.releaseCycle);
    const targets = shiftMinors(sampleMinors, window.minors, order);
    const pins = targets && (await repin(window.sample, (m) => targets.get(m), patchesOf(platform)));
    if (!pins) {
      report.review.push(
        `${platform}: the sample upgrade ${window.sample.join(" to ")} left the window. Pick two real patches of a supported minor by hand.`,
      );
    } else if (pins.size > 0) {
      const next = window.sample.map((version) => pins.get(version) ?? version);
      report.changes.push(
        `${platform}: sample upgrade ${window.sample.join(" to ")} is now ${next.join(" to ")}`,
      );
      window.sample = next;
    }
    if (before.join() !== window.minors.join()) {
      report.review.push(
        `${platform}: the window changed. Update the evidence tables in docs/platform-versions.md.`,
      );
    }
    text = updateBlock(text, platform, window);
  }

  const newest = windows.openshift.minors.at(-1);
  if (newest !== oldNewest) {
    text = replaceOnce(text, DOCS_RE, `const OPENSHIFT_DOCS_VERSION = "${newest}";`, "docs version");
    report.changes.push(`OpenShift docs version is now ${newest}`);
    report.review.push(
      `The OpenShift docs links in the knowledge base must move to ${newest}. Open each one and check it still shows the same topic; \`make test-shell\` fails until they are moved.`,
    );
  }

  const [verifiedOn] = capture(original, /^ {2}verifiedOn: "([^"]*)",$/m, "verifiedOn");
  const [oldReviewBy] = capture(original, /^ {2}reviewBy: "([^"]*)",$/m, "reviewBy");
  assertDate(verifiedOn, "verifiedOn");
  assertDate(oldReviewBy, "reviewBy");
  if (verifiedOn > today) throw new Error(`verifiedOn ${verifiedOn} is after today (${today})`);
  if (text !== original || oldReviewBy <= addDays(today, RENEW_WITHIN_DAYS)) {
    if (verifiedOn !== today || oldReviewBy !== reviewBy) {
      text = text
        .replace(/^ {2}verifiedOn: "[^"]*",$/m, `  verifiedOn: "${today}",`)
        .replace(/^ {2}reviewBy: "[^"]*",$/m, `  reviewBy: "${reviewBy}",`);
      report.changes.push(`Windows checked on ${today}, next review by ${reviewBy}`);
    }
  }
  return text;
}

async function listScenarios(dir) {
  const files = [];
  for (const platform of PLATFORMS) {
    for (const difficulty of DIFFICULTIES) {
      const folder = path.join(dir, platform, difficulty);
      if (!existsSync(folder)) continue;
      for (const name of (await readdir(folder)).sort()) {
        if (name.endsWith(".json")) files.push({ platform, file: path.join(folder, name) });
      }
    }
  }
  if (files.length === 0) throw new Error(`no scenario found under ${dir}`);
  return files;
}

const RANGE_RE = /("validVersions"\s*:\s*\{)([^}]*)(\})/;
// A whole version or bare minor, not part of a longer number or an IP address.
const VERSION_TOKEN_RE = /(?<![\d.])\d+\.\d+(?:\.\d+)?(?!\d|\.\d)/g;

async function refreshScenario({ platform, file, label }, window, ctx) {
  const { cycles, patchesOf, kubernetesOf, report } = ctx;
  const original = await readFile(file, "utf8");
  let scenario;
  try {
    scenario = JSON.parse(original);
  } catch (error) {
    throw new Error(`${label}: ${error.message}`);
  }
  const { validVersions: range, clusterContext } = scenario;
  const versions = [
    clusterContext?.version,
    ...(clusterContext?.upgradeHistory ?? []).flatMap((event) => [event.from, event.to]),
  ];
  const order = cycles[platform].map((cycle) => cycle.releaseCycle);
  if (
    versions.some((version) => !/^\d+\.\d+\.\d+$/.test(version ?? "")) ||
    [range?.min, range?.max, ...versions.map(minorOf)].some((minor) => !order.includes(minor)) ||
    compareVersions(range.min, range.max) > 0
  ) {
    throw new Error(`${label}: unreadable validVersions, version or upgradeHistory`);
  }

  const allowed = window.minors.filter(
    (minor) => compareVersions(minor, range.min) >= 0 && compareVersions(minor, range.max) <= 0,
  );
  if (allowed.length === 0) {
    report.review.push(
      `${label}: no supported minor is left in its range ${range.min} to ${range.max}. Check the failure on a supported minor and raise the range, or retire the scenario.`,
    );
    return null;
  }
  const newer = window.minors.filter((minor) => compareVersions(minor, range.max) > 0);
  if (newer.length > 0) {
    report.review.push(
      `${label}: valid up to ${range.max}. Check whether the failure still happens on ${newer.join(", ")}; if it does, raise \`validVersions.max\`, if not leave it.`,
    );
  }

  const storyMinors = [...new Set(versions.map(minorOf))].sort(compareVersions);
  const targets = shiftMinors(storyMinors, allowed, order);
  const pins = targets && (await repin(versions, (minor) => targets.get(minor), patchesOf(platform)));
  if (!pins) {
    report.review.push(
      `${label}: its story on ${storyMinors.join(" to ")} cannot move inside the supported part of its range (${allowed.join(", ")}) with known patches. Rewrite the versions by hand, or retire the scenario.`,
    );
    return null;
  }

  let text = original;
  if (pins.size > 0) {
    // One pass, so a version that is both an old and a new value moves once.
    text = text.replace(VERSION_TOKEN_RE, (version) => pins.get(version) ?? version);
    const moves = [...pins].sort(([a], [b]) => compareVersions(a, b));
    report.changes.push(`${label}: ${moves.map(([from, to]) => `${from} is now ${to}`).join(", ")}`);
  }
  const [min, max] = [allowed[0], allowed.at(-1)];
  if (min !== range.min || max !== range.max) {
    text = replaceOnce(
      text,
      RANGE_RE,
      (_, open, body, close) =>
        open +
        body
          .replace(/("min"\s*:\s*)"[^"]*"/, `$1"${min}"`)
          .replace(/("max"\s*:\s*)"[^"]*"/, `$1"${max}"`) +
        close,
      `validVersions in ${label}`,
    );
    report.changes.push(`${label}: valid range is now ${min} to ${max}`);
  }

  // Prose may name other versions of a minor the story left, or the Kubernetes
  // minor that came with it; only a person can tell whether that is the
  // story's version or a fact about the past.
  const dropped = order
    .slice(order.indexOf(range.min), order.indexOf(range.max) + 1)
    .filter((minor) => !allowed.includes(minor));
  const left = storyMinors.filter((minor) => targets.get(minor) !== minor);
  const stale = [...dropped, ...left, ...(platform === "aks" ? [] : left.map(kubernetesOf))];
  const named = [
    ...new Set([...original.replace(RANGE_RE, "").matchAll(VERSION_TOKEN_RE)].map(([v]) => v)),
  ].filter((version) => !pins.has(version));
  const leftovers = named.filter((version) => stale.includes(minorOf(version)));
  if (leftovers.length > 0) {
    report.review.push(
      `${label}: the text still names ${leftovers.join(", ")}, which the story moved away from. Reword it by hand.`,
    );
  }
  if (left.length > 0 && storyMinors.length > 1) {
    report.review.push(
      `${label}: its upgrade now goes through ${storyMinors.map((minor) => targets.get(minor)).join(" to ")}. Check that this path is supported.`,
    );
  }
  // "Fixed in" a patch the story has now reached would undo the failure.
  const passed = named.filter((version) =>
    [...pins].some(
      ([from, to]) =>
        minorOf(from) === minorOf(version) &&
        compareVersions(version, from) > 0 &&
        compareVersions(version, to) <= 0,
    ),
  );
  if (passed.length > 0) {
    report.review.push(
      `${label}: the text names ${passed.join(", ")} and the story moved past it. Check that the failure is not fixed there.`,
    );
  }
  return text === original ? null : text;
}

function renderReport({ changes, review }) {
  const lines = ["# Platform version refresh", "", "## Changes", ""];
  if (changes.length === 0) {
    lines.push("No version change needed.");
  } else {
    lines.push(...changes.map((line) => `- ${line}`), "");
    lines.push(
      "OpenShift patches are the last ones in each stable channel. The channel list has no upgrade edges, so an upgrade pair is not proven to be a direct one.",
    );
  }
  if (review.length > 0) {
    lines.push("", "## Needs a person", "", ...review.map((line) => `- [ ] ${line}`));
  }
  return `${lines.join("\n")}\n`;
}

/** Computes every new file content without writing anything. */
async function plan({ root, today, windows, scenarioDirs, dataDir }) {
  const read = createReader(dataDir);
  const required = async (name) => {
    const text = await read(name);
    if (text === null) throw new Error(`${dataDir ? name : sourceUrl(name)} not found`);
    return text;
  };
  const openshift = parseLifecycle(await required(LIFECYCLE_FILES.openshift), LIFECYCLE_FILES.openshift);
  const aks = parseLifecycle(await required(LIFECYCLE_FILES.aks), LIFECYCLE_FILES.aks);

  const modulePath = path.join(root, MODULE_FILE);
  const moduleText = await readFile(modulePath, "utf8");
  const report = { changes: [], review: [] };
  const aksSample = parseModule(moduleText).aks.sample;
  const [, kubernetesEntries] = capture(moduleText, KUBERNETES_RE, "OpenShift to Kubernetes table");
  const kubernetes = new Map(
    [...kubernetesEntries.matchAll(/"([\d.]+)": "([\d.]+)"/g)].map(([, from, to]) => [from, to]),
  );
  const ctx = {
    today,
    reviewBy: addDays(today, REVIEW_DAYS),
    cycles: { openshift, "aro-hcp": openshift, aks },
    read,
    report,
    moduleText,
    kubernetesOf: (minor) => kubernetes.get(minor),
    // AKS publishes no patch list we can trust. A supported minor keeps its
    // patches (null); a story that must move can use only the sample pair,
    // which a person checked.
    patchesOf: (platform) => async (minor, moved) => {
      if (platform !== "aks") return parseChannel(await required(channelFile(minor)), minor);
      return moved ? aksSample.filter((version) => minorOf(version) === minor) : null;
    },
  };

  const writes = [];
  const newModule = windows ? await refreshWindows(ctx) : moduleText;
  if (newModule !== moduleText) writes.push([modulePath, newModule]);
  const current = parseModule(newModule);
  for (const dir of scenarioDirs) {
    for (const entry of await listScenarios(dir)) {
      const label = `\`${path.relative(dir, entry.file)}\``;
      const text = await refreshScenario({ ...entry, label }, current[entry.platform], ctx);
      if (text !== null) writes.push([entry.file, text]);
    }
  }
  return { writes, report: renderReport(report) };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      windows: { type: "boolean", default: false },
      scenarios: { type: "string", multiple: true, default: [] },
      report: { type: "string" },
      check: { type: "boolean", default: false },
      data: { type: "string" },
      root: { type: "string", default: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..") },
      today: { type: "string", default: new Date().toISOString().slice(0, 10) },
    },
  });
  if (!values.windows && values.scenarios.length === 0) {
    throw new Error("nothing to do: pass --windows, --scenarios <dir> or both");
  }
  const { writes, report } = await plan({
    root: values.root,
    today: assertDate(values.today, "--today"),
    windows: values.windows,
    scenarioDirs: values.scenarios,
    dataDir: values.data,
  }).catch((error) => {
    throw new Error(`${error.message}; nothing was changed`);
  });
  // The report goes first: a bad --report path must not leave changed files.
  if (values.report) {
    await mkdir(path.dirname(path.resolve(values.report)), { recursive: true });
    await writeFile(values.report, report);
  }
  if (!values.check) {
    for (const [file, text] of writes) await writeFile(file, text);
  }
  process.stdout.write(report);
  return values.check && writes.length > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`refresh-platform-versions: ${error.message}`);
      process.exitCode = 2;
    },
  );
}
