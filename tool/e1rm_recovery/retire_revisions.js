#!/usr/bin/env node
'use strict';

// ROLLOUT 3f.6 and 3f.7: affirmative retirement of every OLD revision in the
// before-P manifest's inventory, including zero-traffic ones, through the
// Cloud Run v2 API, and the evidence that proves it.
//
// Dry run (default): reads the services and revisions now, and lists what
// would be deleted. It refuses if any listed revision still has traffic or a
// tag, or if a service has no 100% successor revision outside the list.
// --apply: deletes each listed revision (v2 DeleteRevision, a long-running
// operation), waits for each operation, records every operation and error,
// then collects the evidence below. It never deletes a service, never touches
// a revision outside the before-P inventory, and never retries a failed delete
// silently.
// --complete <earlier --apply evidence dir> (repeatable): carries forward the
// deletions earlier --apply runs made (same project, same before-P manifest)
// and collects the evidence again for all of them into the new --evidence
// directory. Alone it deletes nothing, and refuses while any revision of the
// inventory still exists; with --apply it also deletes what remains.
// A DELETE that Cloud Run refuses with HTTP 429 (its write quota) is recorded
// and tried again after 65 s, at most 3 attempts per revision.
//
// The four-part rule (owner, 2026-12-12). An OLD revision is retired only when
// ALL of these hold, each tied to this project, service and revision:
//   1. its deletion operation, read back from Cloud Run, is done with no
//      error, and its response is the deleted v2 Revision of exactly that
//      name, with a deleteTime;
//   2. the Admin Activity audit log holds exactly one OK
//      google.cloud.run.v2.Revisions.DeleteRevision entry for exactly that
//      revision, within 60 s of the operation's deleteTime (a refused request
//      writes its own failed entry: each needs a recorded refusal)
//      (Cloud Run writes these entries with no operation field: a query for
//      operation.last=true can never match them);
//   3. a GET of the revision now returns exactly HTTP 404, and the fresh
//      inventory (release_routes.js --retirement-from) no longer lists it;
//   4. nothing but audit entries has logged for the revision since its
//      deleteTime, read at least 300 s after it, and the same filter finds
//      entries before the deletions (the positive control).
// A failed or missing API response is recorded as what it was (status, or
// null) and never counts: only the exact values above do.
//
// It writes retirement-operations.json, retirement-audit.json and
// retirement-quiet.json into --evidence. Copy all three into the after-P
// evidence folder for release_routes.js --retirement-from.
//
// Production (goodlift-us-storage) also needs --confirm-before-sha256 equal to
// the before-P manifest file's SHA-256, given only with the owner's separate
// approval of this retirement.
//
//   node tool/e1rm_recovery/retire_revisions.js --project <p> --before <before-P manifest.json> --evidence <new dir>
//        [--apply] [--complete <earlier evidence dir>]... [--confirm-before-sha256 <hex>]
//
// Exit codes: 0 every listed revision retired under the four-part rule (or a clean dry run)
//             1 a delete or a piece of its evidence is missing   2 refused or could not run

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');

const REGION = 'us-central1';
const PRODUCTION = 'goodlift-us-storage';
const METHOD = 'google.cloud.run.v2.Revisions.DeleteRevision';
const REVISION_TYPE = 'type.googleapis.com/google.cloud.run.v2.Revision';
const AUDIT_SKEW_MS = 60e3;
const QUIET_AFTER_S = 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isTime = (t) => typeof t === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(t) && !Number.isNaN(Date.parse(t));

function parse(argv) {
  const a = { apply: false, complete: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--project') a.project = argv[++i];
    else if (k === '--before') a.before = argv[++i];
    else if (k === '--evidence') a.evidence = argv[++i];
    else if (k === '--confirm-before-sha256') a.confirm = argv[++i];
    else if (k === '--apply') a.apply = true;
    else if (k === '--complete') a.complete.push(argv[++i]);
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

/** The resource name of [revision] of [service] in [project] (pure). */
const revisionResource = (project, service, revision) =>
  `projects/${project}/locations/${REGION}/services/${service}/revisions/${revision}`;

/**
 * The four-part rule for one OLD revision (pure). Returns its problems: none
 * means retired. [ops] is retirement-operations.json, [audit] the entries of
 * retirement-audit.json, [quiet] retirement-quiet.json.
 */
function revisionProblems(project, service, revision, ops, audit, quiet) {
  const R = revisionResource(project, service, revision);
  const out = [];
  const no = (why) => out.push(`${R}: retirement is unproved: ${why}`);
  // 1. The deletion operation, as Cloud Run reports it.
  const mine = ((ops && ops.operations) || []).filter((o) => o && o.service === service && o.revision === revision);
  // A request Cloud Run refused, with no operation, deleted nothing: it is recorded and does not count.
  const refused = mine.filter((o) => o.httpStatus !== 200 && !o.operation);
  const accepted = mine.filter((o) => !refused.includes(o));
  const op = accepted.length === 1 ? accepted[0] : null;
  const opName = new RegExp(`^projects/${project}/locations/${REGION}/operations/[A-Za-z0-9-]+$`);
  const f = op && op.final;
  let deleteTime = null;
  if (!op) no(`${accepted.length} accepted deletion operations`);
  else if (op.httpStatus !== 200 || typeof op.operation !== 'string' || !opName.test(op.operation)) no('the deletion was not accepted as an operation in this project');
  else if (!f || f.httpStatus !== 200 || f.done !== true || f.error) no('the operation was not read back done without error');
  else if (f.responseType !== REVISION_TYPE || f.responseName !== R || !isTime(f.deleteTime)) no('the operation\'s response is not this revision\'s deletion');
  else deleteTime = Date.parse(f.deleteTime);
  // 2. Exactly one Admin Activity entry for exactly this revision, OK, at the deletion.
  const entries = (audit || []).filter((e) => e && e.protoPayload && e.protoPayload.serviceName === 'run.googleapis.com' &&
    e.protoPayload.methodName === METHOD && e.protoPayload.resourceName === R);
  const activity = `projects/${project}/logs/cloudaudit.googleapis.com%2Factivity`;
  const good = entries.filter((x) => !(x.protoPayload.status && x.protoPayload.status.code) && x.severity !== 'ERROR');
  const e = good.length === 1 ? good[0] : null;
  const labels = (e && e.resource && e.resource.labels) || {};
  if (entries.length - good.length > refused.length) no('a failed DeleteRevision audit entry with no recorded refused request');
  if (!e) no(`${good.length} OK DeleteRevision audit entries`);
  else if (e.logName !== activity || e.resource.type !== 'cloud_run_revision' || labels.project_id !== project ||
    labels.service_name !== service || labels.revision_name !== revision || (e.protoPayload.request && e.protoPayload.request.name) !== R) {
    no('the audit entry is not an Admin Activity entry for exactly this revision');
  } else if (deleteTime === null || !isTime(e.timestamp) || Math.abs(Date.parse(e.timestamp) - deleteTime) > AUDIT_SKEW_MS) {
    no('the audit entry is not at the operation\'s deleteTime');
  }
  // 3. Gone: exactly 404 now (the manifest adds the fresh inventory).
  if (!op || !op.absent || op.absent.httpStatus !== 404) no('a GET of the revision did not return 404');
  // 4. Quiet since the deletion, read late enough, with a positive control.
  const rows = ((quiet && quiet.revisions) || []).filter((q) => q && q.service === service && q.revision === revision);
  if (!quiet || quiet.project !== project || !(quiet.control && quiet.control.entries > 0)) no('the quiet-log check has no positive control');
  else if (rows.length !== 1 || deleteTime === null || rows[0].since !== f.deleteTime || rows[0].entries !== 0) no('logs since the deletion are not proved empty');
  else if (!isTime(quiet.checkedAt) || Date.parse(quiet.checkedAt) - deleteTime < QUIET_AFTER_S * 1000) no(`logs were read less than ${QUIET_AFTER_S} s after the deletion`);
  return out;
}

/**
 * The four-part rule for every OLD revision in the before-P manifest's
 * inventory (pure), plus the identity of the evidence: this project, this
 * before-P manifest, and no operation outside the inventory.
 */
function retirementProof(before, beforeSha256, project, ops, audit, quiet) {
  const problems = [];
  if (!ops || ops.project !== project || !['apply', 'complete'].includes(ops.mode) || ops.beforeSha256 !== beforeSha256) {
    problems.push('retirement-operations.json is not an --apply or --complete record for this project and before-P manifest');
  }
  const listed = new Set();
  let revisions = 0;
  for (const row of (before && before.rows) || []) {
    for (const rev of row.inventory || []) {
      listed.add(`${row.service}/${rev}`);
      revisions += 1;
      problems.push(...revisionProblems(project, row.service, rev, ops, audit, quiet));
    }
  }
  for (const o of (ops && ops.operations) || []) {
    if (!listed.has(`${o.service}/${o.revision}`)) problems.push(`${o.service}/${o.revision}: an operation outside the before-P inventory`);
  }
  return { revisions, problems };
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
    return { status: res.status, json: (await res.json().catch(() => null)) || {} };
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
  const priors = a.complete.map((dir) => {
    const file = path.join(path.resolve(dir), 'retirement-operations.json');
    const prior = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    assert(prior.mode === 'apply' && prior.project === a.project && prior.beforeSha256 === sha256(a.before) &&
      Array.isArray(prior.operations) && Array.isArray(prior.deletions), `--complete ${dir} is not an --apply record for this project and this before-P manifest`);
    return { file, prior };
  });
  const prior = priors.length > 0;
  if (prior && !a.apply && plan.deletions.length) {
    plan.problems.push(`${plan.deletions.length} revision(s) of the inventory still exist: retire them with --apply`);
  }
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  const unique = new Map();
  for (const d of [...priors.flatMap((x) => x.prior.deletions), ...(a.apply ? plan.deletions : [])]) unique.set(`${d.service}/${d.revision}`, d);
  const record = { project: a.project, beforeSha256: sha256(a.before), mode: a.apply ? 'apply' : prior ? 'complete' : 'dry-run',
    startedAt: new Date().toISOString(), deletions: prior ? [...unique.values()] : plan.deletions, problems: plan.problems,
    operations: priors.flatMap((x) => x.prior.operations.map((o) => ({ ...o }))) };
  if (prior) record.completes = priors.map((x) => ({ file: x.file, sha256: sha256(x.file), deletionsStartedAt: x.prior.startedAt }));
  const deletionsStartedAt = prior ? priors.map((x) => x.prior.startedAt).sort()[0] : record.startedAt;
  const save = () => fs.writeFileSync(path.join(evidence, 'retirement-operations.json'), JSON.stringify(record, null, 1));
  save();
  if (prior) console.log(`${record.operations.length} earlier deletion record(s) carried forward from ${priors.length} --apply run(s).`);
  console.log(`${plan.deletions.length} OLD revision(s) to retire in ${a.project}${a.apply || !prior ? '' : '; nothing will be deleted'}.`);
  for (const p of plan.problems) console.log(`REFUSED: ${p}`);
  if (plan.problems.length) return 2;
  if (!a.apply && !prior) { console.log('Dry run: nothing was deleted.'); return 0; }

  if (a.apply) {
    for (const d of plan.deletions) {
      let op;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const requestedAt = new Date().toISOString();
        const r = await call('DELETE', `${run}/services/${d.service}/revisions/${d.revision}`);
        op = { ...d, attempt, requestedAt, httpStatus: r.status, operation: r.json.name || null, done: false, error: r.status === 200 ? null : r.json.error || {} };
        record.operations.push(op);
        save();
        if (r.status !== 429 || attempt === 3) break;
        console.log(`REFUSED by the write quota (attempt ${attempt}): ${d.revision}: trying again in 65 s`);
        await sleep(65000);
      }
      if (op.httpStatus !== 200) { console.log(`FAILED to start: ${d.revision}: HTTP ${op.httpStatus}`); continue; }
      for (let i = 0; i < 120 && !op.done; i += 1) {
        const o = await call('GET', `https://run.googleapis.com/v2/${op.operation}`);
        if (o.json.done === true) { op.done = true; op.error = o.json.error || null; op.finishedAt = new Date().toISOString(); }
        else await sleep(2000);
      }
      save();
      console.log(`${op.done && !op.error ? 'deleted' : 'NOT CONFIRMED'}: ${d.service}/${d.revision}`);
    }
  }

  // 1 and 3: each operation read back from Cloud Run, and each revision now.
  const opPrefix = `projects/${a.project}/locations/${REGION}/operations/`;
  for (const op of record.operations) {
    op.final = null;
    if (typeof op.operation === 'string' && op.operation.startsWith(opPrefix)) {
      const o = await call('GET', `https://run.googleapis.com/v2/${op.operation}`);
      const resp = o.json.response || {};
      op.final = { httpStatus: o.status, done: o.json.done === true, error: o.json.error || null,
        responseType: resp['@type'] || null, responseName: resp.name || null, deleteTime: resp.deleteTime || null };
    }
    const g = await call('GET', `${run}/services/${op.service}/revisions/${op.revision}`);
    op.absent = { httpStatus: g.status, checkedAt: new Date().toISOString() };
  }
  save();

  const list = async (filter, pageSize = 1000, max = Infinity) => {
    const out = [];
    let pageToken;
    do {
      const r = await call('POST', 'https://logging.googleapis.com/v2/entries:list',
        { resourceNames: [`projects/${a.project}`], filter, pageSize, pageToken });
      assert(r.status === 200, `Reading logs: HTTP ${r.status} ${JSON.stringify(r.json.error || {})}`);
      out.push(...(r.json.entries || []));
      pageToken = r.json.nextPageToken;
    } while (pageToken && out.length < max);
    return out;
  };

  // 2: the Admin Activity DeleteRevision entries, from an hour before the deletions began.
  const wanted = record.deletions.map((d) => revisionResource(a.project, d.service, d.revision));
  const auditFilter = `logName="projects/${a.project}/logs/cloudaudit.googleapis.com%2Factivity" AND ` +
    `protoPayload.methodName="${METHOD}" AND timestamp>="${new Date(Date.parse(deletionsStartedAt) - 3600e3).toISOString()}"`;
  let entries = [];
  for (let attempt = 0; attempt < 30; attempt += 1) {
    entries = await list(auditFilter);
    const seen = new Set(entries.filter((e) => e.protoPayload && !(e.protoPayload.status && e.protoPayload.status.code))
      .map((e) => e.protoPayload.resourceName));
    if (wanted.every((w) => seen.has(w))) break;
    await sleep(20000);
  }
  fs.writeFileSync(path.join(evidence, 'retirement-audit.json'), JSON.stringify(entries, null, 1));
  record.audit = { filter: auditFilter, entries: entries.length };
  save();

  // 4: quiet since each deleteTime, read at least QUIET_AFTER_S later, with a positive control.
  const timed = record.operations.filter((o) => o.final && isTime(o.final.deleteTime));
  for (const o of timed) assert(/^[a-z0-9-]+$/.test(o.revision), `odd revision name ${o.revision}`);
  const latest = Math.max(0, ...timed.map((o) => Date.parse(o.final.deleteTime)));
  const waitMs = latest + (QUIET_AFTER_S + 60) * 1000 - Date.now();
  if (waitMs > 0) { console.log(`Waiting ${Math.ceil(waitMs / 1000)} s before reading the logs.`); await sleep(waitMs); }
  const base = (names) => `resource.type="cloud_run_revision" AND NOT logName:"cloudaudit.googleapis.com" AND ` +
    `(${names.map((n) => `resource.labels.revision_name="${n}"`).join(' OR ')})`;
  const control = { from: new Date(Date.parse(deletionsStartedAt) - 30 * 86400e3).toISOString(), until: deletionsStartedAt, entries: 0 };
  const quiet = { project: a.project, checkedAt: new Date().toISOString(), filter: base(['<revision>']) + ' AND timestamp>="<deleteTime>"',
    control, revisions: [], sample: [] };
  for (let i = 0; i < timed.length; i += 40) {
    const batch = timed.slice(i, i + 40);
    const names = batch.map((o) => o.revision);
    const from = new Date(Math.min(...batch.map((o) => Date.parse(o.final.deleteTime)))).toISOString();
    const after = await list(`${base(names)} AND timestamp>="${from}"`);
    for (const o of batch) {
      const n = after.filter((e) => e.resource && e.resource.labels && e.resource.labels.revision_name === o.revision &&
        Date.parse(e.timestamp) >= Date.parse(o.final.deleteTime)).length;
      quiet.revisions.push({ service: o.service, revision: o.revision, since: o.final.deleteTime, entries: n });
    }
    quiet.sample.push(...after.slice(0, 3).map((e) => ({ timestamp: e.timestamp, revision: e.resource && e.resource.labels && e.resource.labels.revision_name })));
    if (!control.entries) {
      control.entries += (await list(`${base(names)} AND timestamp>="${control.from}" AND timestamp<"${control.until}"`, 1, 1)).length;
    }
  }
  fs.writeFileSync(path.join(evidence, 'retirement-quiet.json'), JSON.stringify(quiet, null, 1));

  const proof = retirementProof(before, record.beforeSha256, a.project, record, entries, quiet);
  record.proof = { rule: 'four-part (owner, 2026-12-12)', revisions: proof.revisions, problems: proof.problems };
  record.finishedAt = new Date().toISOString();
  save();
  for (const p of proof.problems) console.log(`UNPROVED: ${p}`);
  console.log(`${proof.revisions} OLD revision(s) in the before-P inventory; ${entries.length} DeleteRevision audit entries; ` +
    `${proof.problems.length ? `${proof.problems.length} problem(s): retirement is NOT proved` : 'every one retired under the four-part rule'}.`);
  return proof.problems.length ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; },
    (err) => { console.error(`retire_revisions: ${err && err.message}`); process.exitCode = 2; });
}

module.exports = { planRetirement, parse, revisionResource, revisionProblems, retirementProof, METHOD, QUIET_AFTER_S };
