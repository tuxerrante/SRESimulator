// Tests for scripts/refresh-platform-versions.mjs against the invented
// versions in scripts/fixtures/platform-refresh; no network.
// Run: node --test scripts/refresh-platform-versions.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseChannel, parseLifecycle, parseModule, shiftMinors } from './refresh-platform-versions.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, 'refresh-platform-versions.mjs');
const TODAY = '2030-01-01';

const MODULE = 'repo/shared/platform-versions.ts';
const PATCH = 'repo/scenarios/openshift/easy/patch-bump.json';
const CROSS = 'repo/scenarios/openshift/hard/cross-minor.json';
const CAPPED = 'repo/scenarios/aro-hcp/medium/capped.json';
const DNS = 'repo/scenarios/aks/medium/dns.json';
const OPENSHIFT = 'upstream/red-hat-openshift.md';
const AKS = 'upstream/azure-kubernetes-service.md';

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'platform-refresh.'));
  cpSync(path.join(here, 'fixtures/platform-refresh'), dir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const read = (name) => readFileSync(path.join(dir, name), 'utf8');
const write = (name, text) => writeFileSync(path.join(dir, name), text);
function edit(name, from, to) {
  const text = read(name);
  assert.ok(text.includes(from), `${name} must contain ${from}`);
  write(name, text.replaceAll(from, to));
}
const context = (name) => JSON.parse(read(name)).clusterContext;
const rangeOf = (name) => JSON.parse(read(name)).validVersions;

function snapshot() {
  const root = path.join(dir, 'repo');
  return Object.fromEntries(
    readdirSync(root, { recursive: true })
      .filter((name) => statSync(path.join(root, name)).isFile())
      .map((name) => [name, readFileSync(path.join(root, name), 'utf8')]),
  );
}

function run(...extra) {
  const result = spawnSync(
    process.execPath,
    [
      SCRIPT, '--windows', '--scenarios', path.join(dir, 'repo/scenarios'),
      '--root', path.join(dir, 'repo'), '--data', path.join(dir, 'upstream'),
      '--today', TODAY, ...extra,
    ],
    { encoding: 'utf8' },
  );
  return { code: result.status, out: result.stdout, err: result.stderr };
}

test('moves patches to the newest pair and touches nothing else in the file', () => {
  const before = read(PATCH);
  const { code, out } = run();
  assert.equal(code, 0, out);
  // Numeric order (9 before 10), no candidate, no withdrawn patch.
  assert.equal(
    read(PATCH),
    before
      .replaceAll('"9.0.4"', '"9.0.10"')
      .replaceAll('"9.0.3"', '"9.0.9"')
      .replace('v9.0.4,', 'v9.0.10,')
      .replace('from 9.0.3.', 'from 9.0.9.'),
  );
  assert.match(read(PATCH), /10\.9\.0\.4: refused after 9\.0s; tool 9\.0\.40 /);
  assert.deepEqual(parseModule(read(MODULE)).openshift.sample, ['9.0.9', '9.0.10']);
  assert.deepEqual(parseModule(read(MODULE))['aro-hcp'].sample, ['8.2.6', '8.2.7']);
  assert.match(read(MODULE), /verifiedOn: "2030-01-01",\n {2}reviewBy: "2030-04-01",/);
  assert.match(read(MODULE), /OPENSHIFT_DOCS_VERSION = "9\.0"/);
  assert.match(out, /not proven to be a direct one/);
});

test('a multi-step, cross-minor story keeps its steps and statuses', () => {
  run();
  const { version, upgradeHistory, recentEvents } = context(CROSS);
  assert.equal(version, '8.1.11');
  assert.deepEqual(upgradeHistory, [
    { from: '8.1.10', to: '8.1.11', status: 'completed' },
    { from: '8.1.11', to: '8.2.7', status: 'in_progress' },
  ]);
  assert.deepEqual(recentEvents, ['update to 8.2.7 is not progressing']);
});

test('is idempotent, and --check writes no version change', () => {
  const before = snapshot();
  assert.equal(run('--check').code, 1);
  assert.deepEqual(snapshot(), before);
  assert.equal(run().code, 0);
  const after = snapshot();
  assert.notDeepEqual(after, before);
  const again = run('--check');
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /No version change needed/);
  assert.equal(run().code, 0);
  assert.deepEqual(snapshot(), after);
});

test('with nothing else to change, the dates move only close to the review', () => {
  run();
  const settled = read(MODULE);
  assert.equal(run('--today', '2030-02-01').code, 0);
  assert.equal(read(MODULE), settled);
  run('--today', '2030-03-10');
  assert.match(read(MODULE), /verifiedOn: "2030-03-10"/);
});

test('never moves a patch back', () => {
  edit('upstream/stable-9.0.yaml', '- 9.0.10\n- 9.0.9\n', '');
  edit(PATCH, '9.0.4', '9.0.8');
  const before = read(PATCH);
  assert.equal(run().code, 0);
  assert.equal(read(PATCH), before);
});

test('an ended minor leaves the windows and its stories shift inside their range', () => {
  edit(OPENSHIFT, 'eol: 2030-08-03', 'eol: 2030-04-01'); // equal to reviewBy is too early
  const { code, out } = run();
  assert.equal(code, 0, out);
  const windows = parseModule(read(MODULE));
  assert.deepEqual(windows.openshift.minors, ['8.2', '9.0']);
  assert.deepEqual(windows['aro-hcp'].minors, ['8.2', '9.0']);
  // Both minors shift by one release, so the story still crosses one.
  assert.deepEqual(context(CROSS).upgradeHistory, [
    { from: '8.2.6', to: '8.2.7', status: 'completed' },
    { from: '8.2.7', to: '9.0.10', status: 'in_progress' },
  ]);
  assert.deepEqual(rangeOf(CROSS), { min: '8.2', max: '9.0' });
  assert.deepEqual(rangeOf(PATCH), { min: '8.2', max: '9.0' });
  assert.equal(run('--check').code, 0);
});

test('extended update support counts for openshift only', () => {
  edit(OPENSHIFT, 'eol: 2030-08-03', 'eol: 2030-03-01\n    eoes: 2030-09-01');
  run();
  const windows = parseModule(read(MODULE));
  assert.deepEqual(windows.openshift.minors, ['8.1', '8.2', '9.0']);
  assert.deepEqual(windows['aro-hcp'].minors, ['8.2', '9.0']);
});

test('a story that cannot shift inside its range is reported, not changed', () => {
  edit(OPENSHIFT, 'eol: 2030-08-03', 'eol: 2030-03-01');
  edit(CROSS, '"max": "9.0"', '"max": "8.2"');
  edit(CAPPED, '8.2', '8.1');
  const before = [read(CROSS), read(CAPPED)];
  const { code, out } = run();
  assert.equal(code, 0, out);
  assert.deepEqual([read(CROSS), read(CAPPED)], before);
  assert.match(out, /cross-minor\.json`: its story on 8\.1 to 8\.2 cannot move/);
  assert.match(out, /capped\.json`: no supported minor is left in its range 8\.1 to 8\.1/);
});

test('other versions of a dropped minor in the text are reported', () => {
  edit(OPENSHIFT, 'eol: 2030-08-03', 'eol: 2030-03-01');
  edit(PATCH, 'tool 9.0.40', 'tool 8.1.2');
  assert.match(run().out, /patch-bump\.json`: the text still names 8\.1\.2,/);
});

test('text the story moved away from, and its new upgrade path, are reported', () => {
  edit(OPENSHIFT, 'eol: 2030-08-03', 'eol: 2030-03-01');
  edit(CROSS, 'update to 8.2.6 is not progressing', 'update to 8.2 is stuck, node on v1.61.4');
  const { out } = run();
  // 8.2 is still supported, but the story now goes from 8.2 to 9.0.
  assert.match(out, /cross-minor\.json`: the text still names 8\.2, 1\.61\.4,/);
  assert.match(out, /cross-minor\.json`: its upgrade now goes through 8\.2 to 9\.0\./);
  assert.doesNotMatch(run().out, /still names|now goes through/);
});

test('a patch named in the text that the story moves past is reported', () => {
  edit(PATCH, 'tool 9.0.40', 'fixed in 9.0.7, not in 9.0.2; tool 9.0.40');
  assert.match(run().out, /patch-bump\.json`: the text names 9\.0\.7 and the story moved past it/);
  assert.doesNotMatch(run().out, /moved past/);
});

test('aks keeps its patches while supported, then moves to the sample pair or is reported', () => {
  const before = read(DNS);
  run();
  assert.equal(read(DNS), before);

  edit(AKS, 'eol: 2030-05-31', 'eol: 2030-03-31');
  run();
  assert.equal(context(DNS).version, '1.62.5');
  assert.deepEqual(context(DNS).recentEvents, ['node pool on 1.62.5']);
  assert.deepEqual(rangeOf(DNS), { min: '1.62', max: '1.63' });

  write(DNS, before);
  edit(MODULE, '1.62.', '1.63.');
  assert.match(run().out, /dns\.json`: its story on 1\.61 cannot move/);
  assert.equal(read(DNS), before);
});

test('a new minor joins the window, never a scenario, and aro-hcp only reports it', () => {
  edit(
    OPENSHIFT,
    '\nreleases:\n',
    '\nreleases:\n  - releaseCycle: "9.1"\n    releaseDate: 2029-12-20\n    eol: 2031-12-20\n',
  );
  // One patch is not enough for an upgrade pair, so it waits.
  write('upstream/stable-9.1.yaml', 'name: stable-9.1\nversions:\n- 9.0.10\n- 9.1.0\n');
  write('upstream/openshift-kubernetes-9.1.Dockerfile', 'LABEL versions="kubernetes=1.64.2"\n');
  assert.match(run().out, /9\.1 is released but its stable channel does not have two patches/);
  assert.deepEqual(parseModule(read(MODULE)).openshift.minors, ['8.1', '8.2', '9.0']);

  write('upstream/stable-9.1.yaml', 'name: stable-9.1\nversions:\n- 9.1.0\n- 9.1.1\n');
  const { out } = run();
  const windows = parseModule(read(MODULE));
  assert.deepEqual(windows.openshift.minors, ['8.1', '8.2', '9.0', '9.1']);
  assert.deepEqual(windows['aro-hcp'].minors, ['8.1', '8.2', '9.0']);
  assert.match(read(MODULE), / {2}"9\.0": "1\.63",\n {2}"9\.1": "1\.64",\n\};/);
  assert.match(read(MODULE), /OPENSHIFT_DOCS_VERSION = "9\.1"/);
  assert.match(out, /aro-hcp: OpenShift 9\.1 is out/);
  assert.match(out, /patch-bump\.json`: valid up to 9\.0\. Check whether the failure still happens on 9\.1/);
  assert.deepEqual(rangeOf(PATCH), { min: '8.1', max: '9.0' });
  assert.equal(context(PATCH).version, '9.0.10');
  assert.equal(run('--check').code, 0);
});

test('a new openshift minor without a readable Kubernetes minor is reported, not added', () => {
  edit(
    OPENSHIFT,
    '\nreleases:\n',
    '\nreleases:\n  - releaseCycle: "9.1"\n    releaseDate: 2029-12-20\n    eol: 2031-12-20\n',
  );
  write('upstream/stable-9.1.yaml', 'name: stable-9.1\nversions:\n- 9.1.0\n- 9.1.1\n');
  assert.match(run().out, /9\.1 was not added because its Kubernetes minor could not be read/);
  assert.deepEqual(parseModule(read(MODULE)).openshift.minors, ['8.1', '8.2', '9.0']);
});

test('a later minor waits for the one before it', () => {
  edit(
    OPENSHIFT,
    '\nreleases:\n',
    `\nreleases:\n${['9.2', '9.1']
      .map((minor) => `  - releaseCycle: "${minor}"\n    releaseDate: 2029-12-20\n    eol: 2031-12-20\n`)
      .join('')}`,
  );
  write('upstream/stable-9.2.yaml', 'name: stable-9.2\nversions:\n- 9.2.0\n- 9.2.1\n');
  write('upstream/openshift-kubernetes-9.2.Dockerfile', 'LABEL versions="kubernetes=1.65.2"\n');
  run();
  assert.deepEqual(parseModule(read(MODULE)).openshift.minors, ['8.1', '8.2', '9.0']);
});

test('older supported minors stay out and a scenario capped by choice stays capped', () => {
  const { out } = run();
  assert.doesNotMatch(out, /8\.0/);
  assert.match(out, /capped\.json`: valid up to 8\.2\. Check whether the failure still happens on 9\.0/);
  assert.deepEqual(rangeOf(CAPPED), { min: '8.1', max: '8.2' });
  assert.equal(context(CAPPED).upgradeHistory[0].status, 'failed');
});

const malformed = {
  'a bad date': () => edit(OPENSHIFT, 'eol: 2030-08-03', 'eol: 2030-02-31'),
  'a missing date': () => edit(OPENSHIFT, '    eol: 2030-08-03\n', ''),
  'a repeated date': () => edit(OPENSHIFT, 'eol: 2030-08-03', 'eol: 2030-08-03\n    eol: 2030-01-03'),
  'a boolean end of life': () => edit(AKS, 'eol: 2030-05-31', 'eol: false'),
  'an empty release list': () => write(OPENSHIFT, '---\nreleases:\n---\n'),
  'no release list': () => edit(OPENSHIFT, '\nreleases:\n', '\nversions:\n'),
  'a window minor missing upstream': () => edit(OPENSHIFT, '"8.1"', '"8.3"'),
  'a repeated cycle': () => edit(AKS, '"1.61"', '"1.62"'),
  'an unknown line shape': () => edit(AKS, '    eol: 2030-05-31', '    - eol: 2030-05-31'),
  'every minor ended': () => write(AKS, read(AKS).replace(/eol: 2030/g, 'eol: 2029-12-31 # ')),
  'an HTML page as a channel': () => write('upstream/stable-9.0.yaml', '<html></html>'),
  'a channel without this minor': () => write('upstream/stable-9.0.yaml', 'name: stable-9.0\nversions:\n- 8.2.1\n'),
  'a missing channel': () => rmSync(path.join(dir, 'upstream/stable-8.1.yaml')),
  'a missing lifecycle page': () => rmSync(path.join(dir, AKS)),
  'a scenario that is not JSON': () => write(DNS, '{'),
  'a scenario without a range': () => edit(DNS, 'validVersions', 'versions'),
  'a module of another shape': () => edit(MODULE, 'sampleUpgrade', 'sample'),
};
for (const [name, breakIt] of Object.entries(malformed)) {
  test(`changes nothing on ${name}`, () => {
    breakIt();
    const before = snapshot();
    const { code, err } = run();
    assert.equal(code, 2);
    assert.match(err, /nothing was changed/);
    assert.deepEqual(snapshot(), before);
  });
}

test('a report that cannot be written leaves the versions alone', () => {
  const before = snapshot();
  assert.equal(run('--report', path.join(dir, MODULE, 'report.md')).code, 2);
  assert.deepEqual(snapshot(), before);
});

test('writes the report file and refuses to run without a job', () => {
  const file = path.join(dir, 'out/report.md');
  const { out } = run('--check', '--report', file);
  assert.equal(readFileSync(file, 'utf8'), out);
  assert.equal(spawnSync(process.execPath, [SCRIPT]).status, 2);
});

test('parsers read only the list and the minor they are asked for', () => {
  assert.deepEqual(
    parseLifecycle(read(OPENSHIFT), 'page').map((cycle) => cycle.releaseCycle),
    ['8.0', '8.1', '8.2', '9.0'],
  );
  assert.deepEqual(parseChannel(read('upstream/stable-8.2.yaml'), '8.2'), ['8.2.5', '8.2.6', '8.2.7']);
  assert.throws(() => parseChannel(read('upstream/stable-8.2.yaml'), '8.1'), /wrong channel name/);
  assert.equal(shiftMinors(['8.1', '9.0'], ['8.2', '9.0'], ['8.1', '8.2', '9.0']), null);
});

test('reads the real shared/platform-versions.ts', () => {
  const windows = parseModule(readFileSync(path.join(here, '../shared/platform-versions.ts'), 'utf8'));
  for (const { minors, sample } of Object.values(windows)) {
    for (const version of sample) {
      assert.ok(minors.includes(version.split('.').slice(0, 2).join('.')), version);
    }
  }
});
