// Tests for helm/usage-exporter/files/exporter.mjs against a fake upstream
// that serves the recorded-shape responses in scripts/fixtures/usage-exporter.
// The fixtures follow the providers' documented schemas; they are not
// captures of a real account. Run: node --test scripts/usage-exporter.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createServer,
  createState,
  linearForecast,
  loadConfig,
  refresh,
  render,
} from '../helm/usage-exporter/files/exporter.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = async (name) => readFile(path.join(here, 'fixtures/usage-exporter', name), 'utf8');

const TOKENS = {
  'github-token': 'github_pat_FAKE_test_token_0001',
  'openrouter-api-key': 'sk-or-v1-FAKE-test-key-0002',
};
const NOW = new Date('2026-12-13T12:00:00Z');

let upstream;
let baseUrl;
let requests;
let failures; // path prefix -> status
let secretsDir;

before(async () => {
  const bodies = {
    usage: await fixture('github-usage.json'),
    repos: await fixture('github-repos.json'),
    key: await fixture('openrouter-key.json'),
  };
  upstream = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    for (const [prefix, status] of Object.entries(failures)) {
      if (req.url.startsWith(prefix)) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: `echo ${req.headers.authorization}` }));
        return;
      }
    }
    const send = (body) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    if (req.url.startsWith('/gh/users/example-user/settings/billing/usage?')) return send(bodies.usage);
    if (req.url.startsWith('/gh/users/example-user/repos?')) return send(bodies.repos);
    if (req.url === '/or/key') return send(bodies.key);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${upstream.address().port}`;
});

after(() => upstream.close());

beforeEach(async () => {
  requests = [];
  failures = {};
  if (secretsDir) await rm(secretsDir, { recursive: true, force: true });
  secretsDir = await mkdtemp(path.join(os.tmpdir(), 'usage-exporter-test-'));
  for (const [file, token] of Object.entries(TOKENS)) {
    await writeFile(path.join(secretsDir, file), `${token}\n`);
  }
});

function config(overrides = {}) {
  return loadConfig({
    USAGE_SECRETS_DIR: secretsDir,
    USAGE_GITHUB_API_URL: `${baseUrl}/gh`,
    USAGE_GITHUB_USER: 'example-user',
    USAGE_OPENROUTER_API_URL: `${baseUrl}/or`,
    ...overrides,
  });
}

// Parses the exposition text into { 'name{labels}': value }.
function parse(text) {
  const out = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const i = line.lastIndexOf(' ');
    out[line.slice(0, i)] = Number(line.slice(i + 1));
  }
  return out;
}

async function run(cfg = config(), state = createState(), now = NOW) {
  const logs = [];
  await refresh(cfg, state, now, (l) => logs.push(l));
  return { state, logs, metrics: parse(render(cfg, state)), text: render(cfg, state) };
}

describe('usage exporter', () => {
  test('GitHub: aggregates the month by SKU and repository, private minutes only count as included', async () => {
    const { metrics } = await run();
    assert.equal(metrics['usage_exporter_source_up{source="github"}'], 1);
    assert.equal(metrics['usage_github_actions_amount_usd{sku="actions_linux",kind="gross"}'], 9);
    assert.equal(metrics['usage_github_actions_quantity{sku="actions_linux",unit="minutes"}'], 1500);
    assert.equal(
      metrics['usage_github_actions_repo_quantity{repository="example-user/private-app",visibility="private",unit="minutes"}'],
      500,
    );
    assert.equal(
      metrics['usage_github_actions_repo_amount_usd{repository="example-user/public-app",visibility="public",unit="minutes"}'],
      6,
    );
    // 1.8 + 1.2 from the private repository; the public 6.00 and the
    // storage and Copilot rows are excluded.
    assert.ok(Math.abs(metrics['usage_github_actions_included_used_usd'] - 3) < 1e-9);
    // 12.5 of 31 days elapsed.
    assert.ok(Math.abs(metrics['usage_github_actions_included_forecast_usd'] - (3 * 31) / 12.5) < 1e-9);
    assert.equal(
      Object.keys(metrics).some((k) => k.includes('copilot')),
      false,
      'only the actions product is exported',
    );
  });

  test('GitHub: asks for the current UTC month with the API version header and the token', async () => {
    await run();
    const usage = requests.find((r) => r.url.includes('/settings/billing/usage'));
    assert.match(usage.url, /year=2026&month=12$/);
    assert.equal(usage.headers.authorization, `Bearer ${TOKENS['github-token']}`);
    assert.equal(usage.headers['x-github-api-version'], '2022-11-28');
    assert.equal(usage.headers.accept, 'application/vnd.github+json');
  });

  test('OpenRouter: usage windows, limit, free-model counters', async () => {
    const { metrics } = await run();
    assert.equal(metrics['usage_openrouter_usage_usd{window="all"}'], 4.5);
    assert.equal(metrics['usage_openrouter_usage_usd{window="daily"}'], 0.25);
    assert.equal(metrics['usage_openrouter_usage_usd{window="monthly"}'], 2.75);
    assert.equal(metrics['usage_openrouter_limit_usd'], 10);
    assert.equal(metrics['usage_openrouter_limit_remaining_usd'], 7.25);
    assert.equal(metrics['usage_openrouter_free_tier'], 0);
    assert.equal(metrics['usage_openrouter_free_model_requests{kind="remaining"}'], 988);
    const req = requests.find((r) => r.url === '/or/key');
    assert.equal(req.headers.authorization, `Bearer ${TOKENS['openrouter-api-key']}`);
  });

  test('OpenRouter: an unlimited key exports no limit series', async () => {
    const body = JSON.parse(await fixture('openrouter-key.json'));
    body.data.limit = null;
    body.data.limit_remaining = null;
    const server = http.createServer((_, res) => res.writeHead(200).end(JSON.stringify(body)));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { metrics } = await run(config({ USAGE_OPENROUTER_API_URL: `http://127.0.0.1:${server.address().port}` }));
      assert.equal('usage_openrouter_limit_usd' in metrics, false);
      assert.equal('usage_openrouter_limit_remaining_usd' in metrics, false);
      assert.equal(metrics['usage_exporter_source_up{source="openrouter"}'], 1);
    } finally {
      server.close();
    }
  });

  test('a missing credential turns its source off and calls nothing', async () => {
    await rm(path.join(secretsDir, 'openrouter-api-key'));
    const { metrics } = await run();
    assert.equal(metrics['usage_exporter_source_enabled{source="openrouter"}'], 0);
    assert.equal(metrics['usage_exporter_source_up{source="openrouter"}'], 0);
    assert.equal('usage_openrouter_free_tier' in metrics, false);
    assert.equal(requests.some((r) => r.url.startsWith('/or/')), false);
    assert.equal(metrics['usage_exporter_source_enabled{source="github"}'], 1);
  });

  test('a failed poll keeps the last values, marks the source down and logs no secret', async () => {
    const state = createState();
    await run(config(), state);
    failures = { '/gh/': 502 };
    const later = new Date(NOW.getTime() + 3_600_000);
    const { metrics, logs, text } = await run(config(), state, later);
    assert.equal(metrics['usage_exporter_source_up{source="github"}'], 0);
    assert.equal(metrics['usage_exporter_source_errors_total{source="github"}'], 1);
    assert.equal(metrics['usage_exporter_source_last_success_timestamp_seconds{source="github"}'], NOW.getTime() / 1000);
    assert.ok(Math.abs(metrics['usage_github_actions_included_used_usd'] - 3) < 1e-9, 'last good value kept');
    assert.equal(metrics['usage_exporter_source_up{source="openrouter"}'], 1, 'one failing source leaves the other alone');
    assert.ok(logs.some((l) => l.includes('source=github result=error reason="HTTP 502')));
    for (const token of Object.values(TOKENS)) {
      assert.equal(logs.join('\n').includes(token), false, 'no token in the log');
      assert.equal(text.includes(token), false, 'no token in the metrics');
    }
    assert.equal(logs.join('\n').includes('echo'), false, 'no upstream error body in the log');
  });

  test('scrapes never reach the upstream', async () => {
    const cfg = config();
    const state = createState();
    await refresh(cfg, state, NOW, () => {});
    const before = requests.length;
    const server = createServer(cfg, state);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}`;
      for (let i = 0; i < 5; i += 1) {
        const res = await fetch(`${url}/metrics`);
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
        assert.match(await res.text(), /# TYPE usage_github_actions_included_used_usd gauge/);
      }
      assert.equal((await fetch(`${url}/healthz`)).status, 200);
      assert.equal((await fetch(`${url}/other`)).status, 404);
      assert.equal(requests.length, before);
    } finally {
      server.close();
    }
  });

  test('linear forecast scales by the elapsed share of the UTC month', () => {
    assert.equal(linearForecast(5, new Date('2026-12-01T00:30:00Z')), undefined);
    assert.equal(linearForecast(6, new Date('2026-11-16T00:00:00Z')), 12);
  });

  test('a non-JSON 200 logs status and size, never the body', async () => {
    const leaky = `<html>${TOKENS['github-token']} echoed back</html>`;
    const server = http.createServer((_, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(leaky));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { metrics, logs } = await run(config({ USAGE_OPENROUTER_API_URL: `http://127.0.0.1:${server.address().port}` }));
      assert.equal(metrics['usage_exporter_source_up{source="openrouter"}'], 0);
      const line = logs.find((l) => l.startsWith('source=openrouter'));
      assert.match(line, /reason="HTTP 200 from \/key: not JSON \(\d+ bytes\)"/);
      assert.equal(logs.join('\n').includes('echoed'), false, 'no body text in the log');
      assert.equal(logs.join('\n').includes(TOKENS['github-token']), false);
    } finally {
      server.close();
    }
  });

  test('a token without USAGE_GITHUB_USER disables GitHub with one warning, no error', async () => {
    const cfg = config({ USAGE_GITHUB_USER: '' });
    const state = createState();
    const first = await run(cfg, state);
    const second = await run(cfg, state);
    assert.equal(second.metrics['usage_exporter_source_enabled{source="github"}'], 0);
    assert.equal(second.metrics['usage_exporter_source_errors_total{source="github"}'], 0);
    assert.equal(requests.some((r) => r.url.startsWith('/gh/')), false);
    const warnings = [...first.logs, ...second.logs].filter((l) => l.includes('USAGE_GITHUB_USER is empty'));
    assert.equal(warnings.length, 1, 'warned once, not on every refresh');
    assert.equal(second.metrics['usage_exporter_source_up{source="openrouter"}'], 1);
  });

  test('starts when run through the symlinks of a ConfigMap mount', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'usage-exporter-mount-'));
    await mkdir(path.join(dir, '..rev'));
    await copyFile(path.join(here, '../helm/usage-exporter/files/exporter.mjs'), path.join(dir, '..rev/exporter.mjs'));
    await symlink('..rev', path.join(dir, '..data'));
    await symlink('..data/exporter.mjs', path.join(dir, 'exporter.mjs'));
    const child = spawn(process.execPath, [path.join(dir, 'exporter.mjs')], {
      env: { USAGE_LISTEN_PORT: '0', USAGE_SECRETS_DIR: dir },
      timeout: 10_000,
    });
    try {
      const output = await new Promise((resolve) => {
        child.stdout.once('data', (chunk) => resolve(String(chunk)));
        child.once('exit', () => resolve('exited'));
      });
      assert.match(output, /^listening port=/);
    } finally {
      child.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('refresh interval below a minute is refused', () => {
    assert.throws(() => loadConfig({ USAGE_REFRESH_SECONDS: '5' }), /at least 60/);
  });
});
