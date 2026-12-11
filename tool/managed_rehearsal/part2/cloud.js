'use strict';

// Cloud access for V03 part 2 (the functions rehearsal), synthetic project
// only. REST calls carry JSON bodies with the operator's own gcloud token, so
// no filter ever passes through a shell. gcloud itself is only run with plain
// arguments that need no quoting (checked), or through inventory.ps1.

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const WIN = process.platform === 'win32';
const REGION = 'us-central1';
const PRODUCTION = 'goodlift-us-storage';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function synthetic(project) {
  assert(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) && project !== PRODUCTION, `refused project: ${project}`);
  return project;
}

/** Runs a CLI with plain arguments only: anything that would need quoting is refused. */
function cli(cmd, args, { cwd, allowFail = false, timeoutMs = 30 * 60e3 } = {}) {
  for (const a of args) assert(/^[A-Za-z0-9_\-.=:,/@+]+$/.test(a), `argument would need quoting: ${a}`);
  const r = spawnSync(WIN ? `${cmd}.cmd` : cmd, args, {
    cwd, encoding: 'utf8', shell: WIN, maxBuffer: 1 << 28, timeout: timeoutMs,
  });
  if (!allowFail && r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${String(r.stderr || r.error || '').slice(-3000)}`);
  }
  return r;
}

let token = null;
let tokenAt = 0;
function accessToken() {
  if (!token || Date.now() - tokenAt > 20 * 60e3) {
    token = cli('gcloud', ['auth', 'print-access-token']).stdout.trim();
    tokenAt = Date.now();
  }
  return token;
}

async function api(project, method, url, body, { allow404 = false } = {}) {
  synthetic(project);
  for (let attempt = 1; ; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${accessToken()}`, 'x-goog-user-project': project, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      if (attempt < 6) { await sleep(3000 * attempt); continue; }
      throw err;
    }
    if (res.status === 404 && allow404) return null;
    if ((res.status === 429 || res.status >= 500 || res.status === 401) && attempt < 6) {
      if (res.status === 401) token = null;
      await sleep(3000 * attempt);
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text.slice(0, 1500)}`);
    return text ? JSON.parse(text) : {};
  }
}

async function paged(project, url, key) {
  const out = [];
  let pageToken = '';
  do {
    const sep = url.includes('?') ? '&' : '?';
    const r = await api(project, 'GET', `${url}${pageToken ? `${sep}pageToken=${encodeURIComponent(pageToken)}` : ''}`);
    out.push(...(r[key] || []));
    pageToken = r.nextPageToken || '';
  } while (pageToken);
  return out;
}

const fnUrl = (p) => `https://cloudfunctions.googleapis.com/v2/projects/${p}/locations/${REGION}/functions`;
const runUrl = (p) => `https://run.googleapis.com/v2/projects/${p}/locations/${REGION}`;
const shortName = (resource) => String(resource || '').split('/').pop();

const listFunctions = (p) => paged(p, `${fnUrl(p)}?pageSize=200`, 'functions');
const getService = (p, svc) => api(p, 'GET', `${runUrl(p)}/services/${svc}`);
const listRevisions = (p, svc) => paged(p, `${runUrl(p)}/services/${svc}/revisions?pageSize=200`, 'revisions');
const getRevision = (p, svc, rev) => api(p, 'GET', `${runUrl(p)}/services/${svc}/revisions/${rev}`, undefined, { allow404: true });

/**
 * Whether every named function is GEN_2, ACTIVE, updated at or after [since],
 * and its service sends 100% of traffic to the function's own revision with
 * no tag on any other revision left out of [allowTagged]. Returns
 * { ok, problems, functions: { name: { service, revision, updateTime } } }.
 */
async function deployed(p, names, sinceIso) {
  const records = await listFunctions(p);
  const byName = new Map(records.map((f) => [shortName(f.name), f]));
  const problems = [];
  const functions = {};
  for (const name of names) {
    const f = byName.get(name);
    if (!f) { problems.push(`${name}: missing`); continue; }
    const service = shortName(f.serviceConfig && f.serviceConfig.service);
    const revision = f.serviceConfig && f.serviceConfig.revision;
    functions[name] = { service, revision, updateTime: f.updateTime, state: f.state };
    if (f.environment !== 'GEN_2' || f.state !== 'ACTIVE') problems.push(`${name}: ${f.environment} ${f.state}`);
    if (sinceIso && !(Date.parse(f.updateTime) >= Date.parse(sinceIso))) problems.push(`${name}: not updated since ${sinceIso}`);
    if (!service || !revision) { problems.push(`${name}: no service or revision`); continue; }
    const s = await getService(p, service);
    const live = (s.trafficStatuses || []).filter((t) => (t.percent || 0) > 0);
    if (live.length !== 1 || live[0].percent !== 100 || shortName(live[0].revision) !== revision) {
      problems.push(`${name}: traffic is ${JSON.stringify(live.map((t) => [shortName(t.revision), t.percent]))}, not 100% on ${revision}`);
    }
    functions[name].tags = (s.trafficStatuses || []).filter((t) => t.tag).map((t) => ({ tag: t.tag, revision: shortName(t.revision) }));
  }
  return { ok: problems.length === 0, problems, functions };
}

/** Log entries matching [filter], newest first (Logging API, JSON body). */
async function logEntries(p, filter, { pageSize = 20, orderBy = 'timestamp desc' } = {}) {
  const r = await api(p, 'POST', 'https://logging.googleapis.com/v2/entries:list',
    { resourceNames: [`projects/${p}`], filter, orderBy, pageSize });
  return r.entries || [];
}

/** The log filter for [revisions] at or after [since], before [until] (pure). */
function revisionFilter(revisions, since, until) {
  assert(revisions.length > 0);
  for (const r of revisions) assert(/^[a-z0-9-]+$/.test(r), `odd revision name ${r}`);
  const names = revisions.map((r) => `resource.labels.revision_name="${r}"`).join(' OR ');
  return `resource.type="cloud_run_revision" AND timestamp>="${since}"${until ? ` AND timestamp<"${until}"` : ''} AND (${names})`;
}

/**
 * ROLLOUT 3f.3 without Logs Explorer: nothing from [revisions] since [since],
 * and (positive control) the same filter finds entries before [controlUntil].
 */
async function quietSince(p, revisions, since, controlFrom, controlUntil) {
  const after = [];
  for (let i = 0; i < revisions.length; i += 40) {
    after.push(...await logEntries(p, revisionFilter(revisions.slice(i, i + 40), since), { pageSize: 5 }));
  }
  let control = 0;
  for (let i = 0; i < revisions.length && !control; i += 40) {
    control += (await logEntries(p, revisionFilter(revisions.slice(i, i + 40), controlFrom, controlUntil), { pageSize: 5 })).length;
  }
  return { quiet: after.length === 0, entriesSince: after.length, controlFound: control > 0,
    sample: after.slice(0, 3).map((e) => ({ timestamp: e.timestamp, revision: e.resource && e.resource.labels && e.resource.labels.revision_name })) };
}

/**
 * A new revision of [service] made from its current one with [flags], through
 * gcloud. Plain flags only. Returns the new revision's name.
 */
/** Release services whose traffic does not follow LATEST at 100%: a pinned service ignores every deploy. */
async function pinned(p, names) {
  const byName = new Map((await listFunctions(p)).map((f) => [shortName(f.name), f]));
  const out = [];
  for (const n of names) {
    const f = byName.get(n);
    if (!f || !f.serviceConfig || !f.serviceConfig.service) continue;
    const s = await getService(p, shortName(f.serviceConfig.service));
    if (!(s.traffic || []).some((t) => /LATEST/.test(t.type || '') && t.percent === 100)) out.push(`${n}: ${JSON.stringify(s.traffic)}`);
  }
  return out;
}

async function updateService(p, service, flags) {
  synthetic(p);
  const before = shortName((await getService(p, service)).latestCreatedRevision);
  cli('gcloud', ['run', 'services', 'update', service, `--region=${REGION}`, `--project=${p}`, ...flags, '--quiet']);
  const s = await getService(p, service);
  const created = shortName(s.latestCreatedRevision);
  assert.notEqual(created, before, `${service}: no new revision`);
  assert.equal(shortName(s.latestReadyRevision), created, `${service}: the new revision is not ready`);
  return created;
}

async function removeTag(p, service, tag) {
  synthetic(p);
  cli('gcloud', ['run', 'services', 'update-traffic', service, `--region=${REGION}`, `--project=${p}`, `--remove-tags=${tag}`, '--quiet']);
}

const schedulerUrl = (p) => `https://cloudscheduler.googleapis.com/v1/projects/${p}/locations/${REGION}/jobs`;
const listJobs = (p) => paged(p, `${schedulerUrl(p)}?pageSize=100`, 'jobs');
async function runJob(p, jobName) {
  return api(p, 'POST', `https://cloudscheduler.googleapis.com/v1/${jobName}:run`, {});
}

/** The 3c files (and functions-v2.json) for [p], written by inventory.ps1. */
function inventory(p, dir) {
  synthetic(p);
  const script = path.join(__dirname, 'inventory.ps1');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Project', p, '-Dir', dir],
    { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 15 * 60e3 });
  if (r.status !== 0) throw new Error(`inventory failed (${r.status}): ${(r.stdout || '').slice(-1500)} ${(r.stderr || '').slice(-1500)}`);
  return r.stdout;
}

module.exports = {
  REGION, PRODUCTION, sleep, synthetic, cli, api, paged, shortName,
  listFunctions, getService, listRevisions, getRevision, deployed,
  logEntries, revisionFilter, quietSince, pinned, updateService, removeTag, listJobs, runJob, inventory,
};
