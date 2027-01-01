// Usage exporter for the OCI box: GitHub Actions included usage and OpenRouter
// credit as Prometheus gauges, which Alloy scrapes and ships to Grafana Cloud
// (docs/operations/oci/README.md, step 10).
//
// Dependency-free on purpose: it runs from a ConfigMap on the pinned official
// node image, so there is no image of ours to build, sign or publish.
//
// Each source is polled every USAGE_REFRESH_SECONDS (an hour by default), not
// on every scrape; /metrics serves the last result. A failed poll keeps the
// previous values, sets usage_exporter_source_up to 0 and leaves
// usage_exporter_source_last_success_timestamp_seconds where it was, so a
// stale source is an alert, not a gap. Credentials are read from files on
// every poll, so a rotated Secret is picked up without a restart. No
// credential, response body or account identifier is ever logged.

import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const USER_AGENT = 'sre-simulator-usage-exporter';
const FETCH_TIMEOUT_MS = 20_000;

export function loadConfig(env = process.env) {
  const refresh = Number(env.USAGE_REFRESH_SECONDS ?? 3600);
  if (!Number.isFinite(refresh) || refresh < 60) {
    throw new Error('USAGE_REFRESH_SECONDS must be a number of seconds, at least 60');
  }
  return {
    port: Number(env.USAGE_LISTEN_PORT ?? 9464),
    refreshSeconds: refresh,
    secretsDir: env.USAGE_SECRETS_DIR ?? '/var/run/secrets/usage',
    github: {
      apiUrl: env.USAGE_GITHUB_API_URL ?? 'https://api.github.com',
      apiVersion: env.USAGE_GITHUB_API_VERSION ?? '2022-11-28',
      user: env.USAGE_GITHUB_USER ?? '',
    },
    openrouter: {
      apiUrl: env.USAGE_OPENROUTER_API_URL ?? 'https://openrouter.ai/api/v1',
    },
  };
}

// --- helpers ----------------------------------------------------------------

async function readCredential(dir, name) {
  try {
    return (await readFile(path.join(dir, name), 'utf8')).trim();
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

class HttpError extends Error {
  constructor(status, url, detail = '') {
    super(`HTTP ${status} from ${new URL(url).pathname}${detail}`);
    this.status = status;
  }
}

async function getJson(url, headers) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, ...headers },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'error',
  });
  if (!res.ok) {
    // Drain without logging: an error body can echo request details.
    await res.arrayBuffer().catch(() => {});
    throw new HttpError(res.status, url);
  }
  // Parsed here rather than with res.json(): a SyntaxError message quotes the
  // body, which may echo request details, so only status and size are kept.
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(res.status, url, `: not JSON (${Buffer.byteLength(text)} bytes)`);
  }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// Month boundaries in UTC, the calendar every source bills by.
export function monthWindow(now) {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, start, end };
}

// Linear month-end forecast: month-to-date divided by the elapsed share of
// the month. Undefined in the first hour, where it would only amplify noise.
export function linearForecast(monthToDate, now) {
  const { start, end } = monthWindow(now);
  const elapsed = now.getTime() - start;
  if (elapsed < 3_600_000) return undefined;
  return monthToDate * ((end - start) / elapsed);
}

// --- sources ----------------------------------------------------------------
// Each returns a list of samples: { name, help, labels, value }.

async function listPublicRepos(cfg, headers) {
  const names = new Set();
  for (let page = 1; page <= 10; page += 1) {
    const url = `${cfg.apiUrl}/users/${encodeURIComponent(cfg.user)}/repos?type=owner&per_page=100&page=${page}`;
    const repos = await getJson(url, headers);
    if (!Array.isArray(repos)) break;
    for (const r of repos) {
      if (r && r.private === false && typeof r.full_name === 'string') names.add(r.full_name);
    }
    if (repos.length < 100) break;
  }
  return names;
}

export async function collectGithub(cfg, token, now) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': cfg.apiVersion,
  };
  const { year, month } = monthWindow(now);
  const usage = await getJson(
    `${cfg.apiUrl}/users/${encodeURIComponent(cfg.user)}/settings/billing/usage?year=${year}&month=${month}`,
    headers,
  );
  // /users/{user}/repos lists public repositories only; anything else that
  // shows up in the usage report is private (or deleted) and counts against
  // the plan's included usage. Public repositories run Actions for free.
  const publicRepos = await listPublicRepos(cfg, headers);

  const bySku = new Map();
  const byRepo = new Map();
  let includedUsed = 0;
  for (const item of Array.isArray(usage?.usageItems) ? usage.usageItems : []) {
    if (String(item.product ?? '').toLowerCase() !== 'actions') continue;
    const sku = String(item.sku ?? 'unknown');
    const unit = String(item.unitType ?? 'unknown').toLowerCase();
    const s = bySku.get(sku) ?? { unit, quantity: 0, gross: 0, discount: 0, net: 0 };
    s.quantity += num(item.quantity);
    s.gross += num(item.grossAmount);
    s.discount += num(item.discountAmount);
    s.net += num(item.netAmount);
    bySku.set(sku, s);

    const repo = typeof item.repositoryName === 'string' && item.repositoryName ? item.repositoryName : '';
    const fullName = repo && !repo.includes('/') ? `${cfg.user}/${repo}` : repo;
    const visibility = fullName && publicRepos.has(fullName) ? 'public' : 'private';
    const key = `${fullName}\u0000${visibility}\u0000${unit}`;
    const r = byRepo.get(key) ?? { repository: fullName || 'none', visibility, unit, quantity: 0, gross: 0 };
    r.quantity += num(item.quantity);
    r.gross += num(item.grossAmount);
    byRepo.set(key, r);

    if (visibility === 'private' && unit.startsWith('minute')) includedUsed += num(item.grossAmount);
  }

  const out = [];
  for (const [sku, s] of bySku) {
    for (const kind of ['gross', 'discount', 'net']) {
      out.push({
        name: 'usage_github_actions_amount_usd',
        help: 'GitHub Actions month-to-date amount by SKU, in USD (gross, discount, net).',
        labels: { sku, kind },
        value: s[kind],
      });
    }
    out.push({
      name: 'usage_github_actions_quantity',
      help: 'GitHub Actions month-to-date gross quantity by SKU, in the SKU unit (minutes for runners).',
      labels: { sku, unit: s.unit },
      value: s.quantity,
    });
  }
  for (const r of byRepo.values()) {
    out.push({
      name: 'usage_github_actions_repo_amount_usd',
      help: 'GitHub Actions month-to-date gross amount by repository, in USD.',
      labels: { repository: r.repository, visibility: r.visibility, unit: r.unit },
      value: r.gross,
    });
    out.push({
      name: 'usage_github_actions_repo_quantity',
      help: 'GitHub Actions month-to-date gross quantity by repository, in the SKU unit.',
      labels: { repository: r.repository, visibility: r.visibility, unit: r.unit },
      value: r.quantity,
    });
  }
  out.push({
    name: 'usage_github_actions_included_used_usd',
    help: 'Month-to-date gross USD of Actions minutes in private repositories: what draws on the included usage.',
    labels: {},
    value: includedUsed,
  });
  const forecast = linearForecast(includedUsed, now);
  if (forecast !== undefined) {
    out.push({
      name: 'usage_github_actions_included_forecast_usd',
      help: 'Linear month-end forecast of usage_github_actions_included_used_usd.',
      labels: {},
      value: forecast,
    });
  }
  return out;
}

export async function collectOpenrouter(cfg, key) {
  const body = await getJson(`${cfg.apiUrl}/key`, { Authorization: `Bearer ${key}` });
  const d = body?.data ?? {};
  const out = [];
  const windows = { all: '', daily: '_daily', weekly: '_weekly', monthly: '_monthly' };
  for (const [window, suffix] of Object.entries(windows)) {
    out.push({
      name: 'usage_openrouter_usage_usd',
      help: 'OpenRouter credit used by this key, in USD; window all is all time, the others are the current UTC day, week or month.',
      labels: { window },
      value: num(d[`usage${suffix}`]),
    });
    out.push({
      name: 'usage_openrouter_byok_usage_usd',
      help: 'OpenRouter bring-your-own-key usage by this key, in USD, same windows.',
      labels: { window },
      value: num(d[`byok_usage${suffix}`]),
    });
  }
  // null means unlimited: the series is left out rather than faked.
  if (typeof d.limit === 'number') {
    out.push({ name: 'usage_openrouter_limit_usd', help: 'OpenRouter credit limit of this key, in USD; absent when unlimited.', labels: {}, value: d.limit });
  }
  if (typeof d.limit_remaining === 'number') {
    out.push({ name: 'usage_openrouter_limit_remaining_usd', help: 'OpenRouter credit left under this key limit, in USD; absent when unlimited.', labels: {}, value: d.limit_remaining });
  }
  out.push({ name: 'usage_openrouter_free_tier', help: '1 when OpenRouter reports this key as free tier.', labels: {}, value: d.is_free_tier ? 1 : 0 });
  const free = d.free_model_daily_requests;
  if (free && typeof free === 'object') {
    for (const kind of ['used', 'limit', 'remaining']) {
      if (typeof free[kind] === 'number') {
        out.push({
          name: 'usage_openrouter_free_model_requests',
          help: 'Requests to :free models in the current UTC day (used, limit, remaining).',
          labels: { kind },
          value: free[kind],
        });
      }
    }
  }
  return out;
}

// --- state and rendering ----------------------------------------------------

// missing(cfg) names an input the source needs besides its credential; while
// one is missing the source is off and warned about once, not polled.
export const SOURCES = [
  {
    name: 'github',
    credential: 'github-token',
    missing: (c) => (c.github.user ? '' : 'USAGE_GITHUB_USER is empty'),
    collect: (c, k, now) => collectGithub(c.github, k, now),
  },
  { name: 'openrouter', credential: 'openrouter-api-key', collect: (c, k) => collectOpenrouter(c.openrouter, k) },
];

export function createState() {
  const state = new Map();
  for (const s of SOURCES) {
    state.set(s.name, { enabled: false, up: 0, lastSuccess: undefined, errors: 0, samples: [], warned: '' });
  }
  return state;
}

export async function refresh(cfg, state, now = new Date(), log = console.log) {
  await Promise.all(
    SOURCES.map(async (source) => {
      const st = state.get(source.name);
      let credential;
      try {
        credential = await readCredential(cfg.secretsDir, source.credential);
      } catch (err) {
        credential = '';
        log(`source=${source.name} result=error reason="cannot read credential: ${err.code ?? 'unknown'}"`);
      }
      const missing = credential !== '' && source.missing ? source.missing(cfg) : '';
      if (missing && st.warned !== missing) {
        log(`source=${source.name} result=disabled reason="${missing}"`);
      }
      st.warned = missing;
      st.enabled = credential !== '' && !missing;
      if (!st.enabled) {
        st.up = 0;
        st.samples = [];
        return;
      }
      try {
        st.samples = await source.collect(cfg, credential, now);
        st.up = 1;
        st.lastSuccess = now.getTime() / 1000;
        log(`source=${source.name} result=ok series=${st.samples.length}`);
      } catch (err) {
        st.up = 0;
        st.errors += 1;
        const reason = err instanceof HttpError ? err.message : err.name === 'TimeoutError' ? 'timeout' : err.message;
        log(`source=${source.name} result=error reason="${String(reason).replace(/"/g, "'")}"`);
      }
    }),
  );
}

const escapeLabel = (v) => String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');

function formatSample(name, labels, value) {
  const pairs = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  return `${name}${pairs.length ? `{${pairs.join(',')}}` : ''} ${Number.isFinite(value) ? value : 0}`;
}

export function render(cfg, state) {
  const families = new Map();
  const add = (name, help, type, labels, value) => {
    if (!families.has(name)) families.set(name, { help, type, lines: [] });
    families.get(name).lines.push(formatSample(name, labels, value));
  };
  for (const [source, st] of state) {
    add('usage_exporter_source_enabled', '1 when the source has a credential and is polled.', 'gauge', { source }, st.enabled ? 1 : 0);
    add('usage_exporter_source_up', '1 when the last poll of the source succeeded.', 'gauge', { source }, st.up);
    add('usage_exporter_source_errors_total', 'Failed polls of the source since the exporter started.', 'counter', { source }, st.errors);
    if (st.lastSuccess !== undefined) {
      add('usage_exporter_source_last_success_timestamp_seconds', 'Unix time of the last successful poll of the source.', 'gauge', { source }, st.lastSuccess);
    }
    for (const s of st.samples) add(s.name, s.help, 'gauge', s.labels, s.value);
  }
  add('usage_exporter_refresh_interval_seconds', 'Seconds between polls of each source.', 'gauge', {}, cfg.refreshSeconds);
  let text = '';
  for (const [name, f] of families) {
    text += `# HELP ${name} ${f.help}\n# TYPE ${name} ${f.type}\n${f.lines.join('\n')}\n`;
  }
  return text;
}

export function createServer(cfg, state) {
  return http.createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET') {
      res.writeHead(405).end();
    } else if (url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }).end(render(cfg, state));
    } else if (url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok\n');
    } else {
      res.writeHead(404).end();
    }
  });
}

async function main() {
  const cfg = loadConfig();
  const state = createState();
  const server = createServer(cfg, state);
  server.listen(cfg.port, () => console.log(`listening port=${cfg.port} refresh_seconds=${cfg.refreshSeconds}`));
  const tick = () => refresh(cfg, state).catch((err) => console.log(`refresh failed: ${err.message}`));
  await tick();
  const timer = setInterval(tick, cfg.refreshSeconds * 1000);
  const stop = () => {
    clearInterval(timer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

// A ConfigMap mounts this file as a symlink: import.meta.url is the resolved
// path, argv[1] is not.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
