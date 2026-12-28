// Tests against the invented versions in scripts/fixtures/platform-refresh.
// Run: node --test scripts/refresh-platform-versions.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { refresh } from './refresh-platform-versions.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, 'refresh-platform-versions.mjs');
const MODULE = 'repo/shared/platform-versions.ts';
const PATCH = 'repo/scenarios/openshift/easy/patch-bump.json';
const CROSS = 'repo/scenarios/openshift/hard/cross-minor.json';
const OPENSHIFT = 'upstream/red-hat-openshift.md';
const AKS = 'upstream/azure-kubernetes-service.md';
const CHANNEL = 'upstream/stable-9.0.yaml';

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'platform-refresh.'));
  cpSync(path.join(here, 'fixtures/platform-refresh'), dir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const read = (name) => readFileSync(path.join(dir, name), 'utf8');
const write = (name, text) => writeFileSync(path.join(dir, name), text);
function edit(name, from, to) {
  assert.ok(read(name).includes(from), `${name} must contain ${from}`);
  write(name, read(name).replaceAll(from, to));
}

/** The report, and the new content of each changed file by its path in `dir`. */
async function run(today = '2030-01-01') {
  const { writes, report } = await refresh({
    windows: true,
    scenarios: [path.join(dir, 'repo/scenarios')],
    data: path.join(dir, 'upstream'),
    moduleFile: path.join(dir, MODULE),
    today,
  });
  return { report, files: Object.fromEntries(writes.map(([f, text]) => [path.relative(dir, f), text])) };
}

const cli = (...extra) =>
  spawnSync(
    process.execPath,
    [SCRIPT, '--scenarios', path.join(dir, 'repo/scenarios'), '--data', path.join(dir, 'upstream'), ...extra],
    { encoding: 'utf8' },
  );

test('moves patches to the newest pair and touches nothing else', async () => {
  const { files, report } = await run();
  // Numeric order (9 before 10), no candidate, no withdrawn patch, no look-alike.
  assert.equal(
    files[PATCH],
    read(PATCH)
      .replaceAll('"9.0.4"', '"9.0.10"')
      .replaceAll('"9.0.3"', '"9.0.9"')
      .replace('v9.0.4,', 'v9.0.10,')
      .replace('from 9.0.3.', 'from 9.0.9.'),
  );
  assert.equal(
    files[MODULE],
    read(MODULE)
      .replace('from: "9.0.3", to: "9.0.4"', 'from: "9.0.9", to: "9.0.10"')
      .replace('from: "8.2.5", to: "8.2.6"', 'from: "8.2.6", to: "8.2.7"'),
  );
  assert.doesNotMatch(report, /Needs a person/);
});

test('a cross-minor story keeps its minors, steps and statuses', async () => {
  const { clusterContext } = JSON.parse((await run()).files[CROSS]);
  assert.equal(clusterContext.version, '8.1.11');
  assert.deepEqual(clusterContext.upgradeHistory, [
    { from: '8.1.10', to: '8.1.11', status: 'completed' },
    { from: '8.1.11', to: '8.2.7', status: 'in_progress' },
  ]);
  assert.deepEqual(clusterContext.recentEvents, ['update to 8.2.7 is not progressing']);
});

test('never moves a patch back', async () => {
  edit(CHANNEL, '- 9.0.10\n- 9.0.9\n', '');
  edit(PATCH, '9.0.4', '9.0.8');
  assert.equal((await run()).files[PATCH], undefined);
});

test('--check writes nothing, a run writes, a second run has nothing to do', () => {
  const before = read(PATCH);
  assert.equal(cli('--check').status, 1);
  assert.equal(read(PATCH), before);
  const report = path.join(dir, 'report.md');
  const { status, stdout } = cli('--report', report);
  assert.equal(status, 0);
  assert.equal(readFileSync(report, 'utf8'), stdout);
  assert.match(read(PATCH), /9\.0\.10/);
  const again = cli('--check');
  assert.equal(again.status, 0);
  assert.match(again.stdout, /No version change needed/);
});

test('reports support dates and new minors, and leaves the windows alone', async () => {
  edit(OPENSHIFT, 'eol: 2030-08-03', 'eol: 2030-01-31\n    eoes: 2030-02-15');
  edit(OPENSHIFT, '\nreleases:\n', '\nreleases:\n  - releaseCycle: "9.1"\n    releaseDate: 2029-12-20\n    eol: 2031-12-20\n');
  const { report, files } = await run();
  assert.deepEqual(report.split('## Needs a person\n\n')[1].trim().split('\n'), [
    // Extended support counts for OpenShift only.
    '- [ ] openshift 8.1: end of life 2030-02-15, before the review.',
    '- [ ] openshift 9.1: released 2029-12-20, not in the window.',
    '- [ ] **Urgent** aro-hcp 8.1: end of life 2030-01-31.',
    '- [ ] aro-hcp 9.1: released 2029-12-20, not in the window.',
  ]);
  assert.equal(files[MODULE].match(/minors: .*/g).join(), read(MODULE).match(/minors: .*/g).join());
  assert.match((await run('2030-02-01')).report, /due for review by 2030-03-01/);
});

const malformed = {
  'a missing date': () => edit(OPENSHIFT, '    eol: 2030-08-03\n', ''),
  'a boolean end of life': () => edit(AKS, 'eol: 2030-05-31', 'eol: false'),
  'an empty release list': () => write(OPENSHIFT, '---\nreleases:\n---\n'),
  'a window minor missing upstream': () => edit(OPENSHIFT, '"8.1"', '"8.3"'),
  'an HTML page as a channel': () => write(CHANNEL, '<html></html>'),
  'a channel without this minor': () => write(CHANNEL, 'name: stable-9.0\nversions:\n- 8.2.1\n'),
  'a missing channel': () => rmSync(path.join(dir, CHANNEL)),
  'a module of another shape': () => edit(MODULE, 'sampleUpgrade', 'sample'),
};
for (const [name, breakIt] of Object.entries(malformed)) {
  test(`fails on ${name}`, async () => {
    breakIt();
    await assert.rejects(run());
  });
}

test('an error exits 2 and writes nothing', () => {
  // The last file read is the broken one.
  write(CROSS, '{');
  const before = read(PATCH);
  assert.equal(cli().status, 2);
  assert.equal(read(PATCH), before);
});
