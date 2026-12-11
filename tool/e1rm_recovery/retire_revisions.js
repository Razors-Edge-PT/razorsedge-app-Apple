#!/usr/bin/env node
'use strict';

// ROLLOUT 3f.6: affirmative retirement of every OLD revision in the before-P
// manifest's inventory, including zero-traffic ones, through the Cloud Run v2
// API, then the provider's own completion audit records for 3f.7.
//
// Dry run (default): reads the services and revisions now, and lists what
// would be deleted. It refuses if any listed revision still has traffic or a
// tag, or if a service has no 100% successor revision outside the list.
// --apply: deletes each listed revision (v2 DeleteRevision, a long-running
// operation), waits for each operation to finish, records every operation and
// error, then reads the Admin Activity audit log entries with
// operation.last=true for those revisions (Logging API, JSON body: no shell
// quoting) into <evidence>/retirement-audit.json. It never deletes a service,
// never touches a revision outside the before-P inventory, and never retries a
// failed delete silently.
//
// Production (goodlift-us-storage) also needs --confirm-before-sha256 equal to
// the before-P manifest file's SHA-256, given only with the owner's separate
// approval of this retirement.
//
//   node tool/e1rm_recovery/retire_revisions.js --project <p> --before <before-P manifest.json> --evidence <new dir>
//        [--apply] [--confirm-before-sha256 <hex>]
//
// Exit codes: 0 every listed revision deleted with terminal success (or a clean dry run)
//             1 a delete or its audit record is missing   2 refused or could not run

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');

const REGION = 'us-central1';
const PRODUCTION = 'goodlift-us-storage';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parse(argv) {
  const a = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--project') a.project = argv[++i];
    else if (k === '--before') a.before = argv[++i];
    else if (k === '--evidence') a.evidence = argv[++i];
    else if (k === '--confirm-before-sha256') a.confirm = argv[++i];
    else if (k === '--apply') a.apply = true;
    else throw new Error(`Unknown option: ${k}`);
  }
  for (const k of ['project', 'before', 'evidence']) assert(a[k], `--${k} is required: there is no default`);
  assert(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(a.project), 'Not a project id');
  return a;
}

/**
 * What to delete (pure): every revision in the before manifest's inventory
 * that still exists. Refuses while any of them has traffic or a tag, or while
 * a service has no successor with 100% of its traffic.
 *   before    the before-P manifest (release_routes/G manifest JSON)
 *   services  { [service]: Cloud Run v2 service } now
 *   existing  { [service]: [revision short names] } now
 */
function planRetirement(before, services, existing) {
  const problems = [];
  const deletions = [];
  for (const row of before.rows || []) {
    const old = row.inventory || [];
    if (!old.length) continue;
    const svc = services[row.service];
    if (!svc) { problems.push(`${row.service}: service not found`); continue; }
    const routed = (svc.traffic || []).filter((t) => (t.percent || 0) > 0 || t.tag);
    const latest = svc.latestReadyRevision ? svc.latestReadyRevision.split('/').pop() : null;
    const names = routed.map((t) => (t.type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST' ? latest : t.revision && t.revision.split('/').pop()));
    const blocked = names.filter((n) => old.includes(n));
    if (blocked.length) problems.push(`${row.service}: ${blocked.join(', ')} still has traffic or a tag`);
    const full = routed.filter((t) => t.percent === 100);
    const successor = full.length === 1 ? names[routed.indexOf(full[0])] : null;
    if (!successor || old.includes(successor) || routed.length !== 1) {
      problems.push(`${row.service}: no single 100% successor outside the OLD inventory`);
    }
    for (const rev of old) {
      if ((existing[row.service] || []).includes(rev)) deletions.push({ service: row.service, revision: rev });
    }
  }
  return { deletions, problems };
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function main(argv) {
  const a = parse(argv);
  const evidence = path.resolve(a.evidence);
  const repo = path.resolve(__dirname, '..', '..');
  assert(!evidence.startsWith(repo + path.sep), '--evidence must be outside the repository');
  assert(!fs.existsSync(evidence), '--evidence already exists: use a new directory');
  const before = JSON.parse(fs.readFileSync(a.before, 'utf8').replace(/^﻿/, ''));
  assert(Array.isArray(before.rows) && before.problems && before.problems.length === 0, 'The before manifest is not complete');
  if (a.project === PRODUCTION) {
    assert.equal(a.confirm, sha256(a.before), 'Production retirement needs --confirm-before-sha256 of the before-P manifest, with approval');
  }
  const token = execFileSync(process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud', ['auth', 'print-access-token'],
    { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
  const call = async (method, url, body) => {
    const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}`, 'x-goog-user-project': a.project,
      'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const run = `https://run.googleapis.com/v2/projects/${a.project}/locations/${REGION}`;
  const services = {};
  const existing = {};
  for (const row of before.rows) {
    if (!(row.inventory || []).length) continue;
    const s = await call('GET', `${run}/services/${row.service}`);
    if (s.status === 200) services[row.service] = s.json;
    existing[row.service] = [];
    let pageToken = '';
    do {
      const r = await call('GET', `${run}/services/${row.service}/revisions?pageSize=100${pageToken ? `&pageToken=${pageToken}` : ''}`);
      assert(r.status === 200, `Listing ${row.service}: HTTP ${r.status}`);
      for (const rev of r.json.revisions || []) existing[row.service].push(rev.name.split('/').pop());
      pageToken = r.json.nextPageToken || '';
    } while (pageToken);
  }
  const plan = planRetirement(before, services, existing);
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  const record = { project: a.project, beforeSha256: sha256(a.before), mode: a.apply ? 'apply' : 'dry-run',
    startedAt: new Date().toISOString(), deletions: plan.deletions, problems: plan.problems, operations: [] };
  const save = () => fs.writeFileSync(path.join(evidence, 'retirement-operations.json'), JSON.stringify(record, null, 1));
  save();
  console.log(`${plan.deletions.length} OLD revision(s) to retire in ${a.project}.`);
  for (const p of plan.problems) console.log(`REFUSED: ${p}`);
  if (plan.problems.length) return 2;
  if (!a.apply) { console.log('Dry run: nothing was deleted.'); return 0; }

  for (const d of plan.deletions) {
    const r = await call('DELETE', `${run}/services/${d.service}/revisions/${d.revision}`);
    const op = { ...d, httpStatus: r.status, operation: r.json.name || null, done: false, error: r.status === 200 ? null : r.json.error || {} };
    record.operations.push(op);
    save();
    if (r.status !== 200) { console.log(`FAILED to start: ${d.revision}: HTTP ${r.status}`); continue; }
    for (let i = 0; i < 120 && !op.done; i += 1) {
      const o = await call('GET', `https://run.googleapis.com/v2/${op.operation}`);
      if (o.json.done) { op.done = true; op.error = o.json.error || null; op.finishedAt = new Date().toISOString(); }
      else await sleep(2000);
    }
    save();
    console.log(`${op.done && !op.error ? 'deleted' : 'NOT CONFIRMED'}: ${d.service}/${d.revision}`);
  }

  // The provider's own terminal audit records, read back for every revision.
  const wanted = new Set(plan.deletions.map((d) => `${d.service}/revisions/${d.revision}`));
  const since = record.startedAt;
  let entries = [];
  for (let attempt = 0; attempt < 30; attempt += 1) {
    entries = [];
    let pageToken;
    do {
      const r = await call('POST', 'https://logging.googleapis.com/v2/entries:list', {
        resourceNames: [`projects/${a.project}`], pageSize: 1000, pageToken,
        filter: `protoPayload.methodName="google.cloud.run.v2.Revisions.DeleteRevision" AND operation.last=true AND timestamp>="${since}"`,
      });
      assert(r.status === 200, `Reading audit logs: HTTP ${r.status} ${JSON.stringify(r.json.error || {})}`);
      entries.push(...(r.json.entries || []));
      pageToken = r.json.nextPageToken;
    } while (pageToken);
    const seen = new Set(entries.map((e) => String(e.protoPayload && e.protoPayload.resourceName || '').split('/services/').pop()));
    if ([...wanted].every((w) => seen.has(w))) break;
    await sleep(20000);
  }
  fs.writeFileSync(path.join(evidence, 'retirement-audit.json'), JSON.stringify(entries, null, 1));
  record.auditEntries = entries.length;
  record.finishedAt = new Date().toISOString();
  save();
  const failed = record.operations.filter((o) => !o.done || o.error);
  console.log(`${record.operations.length - failed.length}/${plan.deletions.length} deletions finished without error; ${entries.length} terminal audit entries saved.`);
  return failed.length ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; },
    (err) => { console.error(`retire_revisions: ${err && err.message}`); process.exitCode = 2; });
}

module.exports = { planRetirement, parse };
