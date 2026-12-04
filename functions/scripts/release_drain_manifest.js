#!/usr/bin/env node
'use strict';

// What is live for a scoring release, from evidence only (CR04.b/drain,
// docs/e1rm/ROLLOUT.md step 3b). Read-only: it reads JSON files the operator
// saved with gcloud, and touches no cloud resource.
//
// For every function in release/functions.json it lists:
//   * every Cloud Run revision that has traffic OR a tag, and THAT revision's
//     own timeoutSeconds (never the service template's);
//   * for a Firestore trigger, every Eventarc trigger that routes to it:
//     its name, region, destination service and path, and event filters;
//   * for a scheduled function, its Cloud Scheduler job.
// The wait before the old code can be called drained is the LONGEST timeout
// of any routed revision, plus five minutes. It STOPS (exit 1) if any service,
// routed revision, timeout or trigger route is missing: a manifest that can't
// prove a route proves nothing.
//
// The files, in one folder (ROLLOUT.md 3b shows the commands):
//   run-services.json      gcloud run services list --region=us-central1 --format=json
//   run-revisions.json     gcloud run revisions list --region=us-central1 --format=json
//   eventarc-*.json        gcloud eventarc triggers list --location=<each> --format=json
//   scheduler-jobs.json    gcloud scheduler jobs list --location=us-central1 --format=json
//
//   node scripts/release_drain_manifest.js --dir "<folder>" [--out "<manifest.json>"]
//
// Exit codes: 0 complete   1 evidence missing   2 could not run

const fs = require('fs');
const path = require('path');

const FUNCTIONS_FILE = path.join(__dirname, '..', 'release', 'functions.json');
const GRACE_SECONDS = 5 * 60;

/** The release's functions: [{ name, trigger }]. */
function releaseFunctions() {
  return JSON.parse(fs.readFileSync(FUNCTIONS_FILE, 'utf8')).functions;
}

/**
 * The manifest (pure). Returns { rows, problems, waitSeconds }.
 *   functions  [{ name, trigger }]
 *   services   gcloud run services (JSON)
 *   revisions  gcloud run revisions (JSON)
 *   triggers   gcloud eventarc triggers (JSON, every location)
 *   jobs       gcloud scheduler jobs (JSON)
 */
const PROJECT = 'goodlift-us-storage';
const REGION = 'us-central1';

function inRegion(metadata, project) {
  return metadata && metadata.namespace === String(project?.projectNumber) &&
    metadata.labels?.['cloud.googleapis.com/location'] === REGION;
}

function manifestFrom({ functions, services, revisions, triggers, jobs, project, database, beforeObserved = false }) {
  const problems = [];
  const rows = [];
  if (project?.projectId !== PROJECT || !/^\d+$/.test(String(project?.projectNumber)) ||
      database?.name !== 'projects/' + PROJECT + '/databases/(default)' || !database.locationId) {
    problems.push('missing or wrong project/default database identity');
  }
  let longest = null;
  const byName = new Map((revisions || []).map((r) => [r.metadata && r.metadata.name, r]));
  for (const fn of functions) {
    const service = fn.name.toLowerCase();
    const row = { name: fn.name, service, trigger: fn.trigger, revisions: [], routes: [] };
    rows.push(row);
    const svc = (services || []).find((s) => s.metadata && s.metadata.name === service);
    if (!svc && beforeObserved && fn.name === 'leaderboardMonthCloser' &&
        !(jobs || []).some(j => j.name?.endsWith('/firebase-schedule-leaderboardMonthCloser-' + REGION)) &&
        !(revisions || []).some(r => r.metadata?.labels?.['serving.knative.dev/service'] === service)) {
      row.absentBeforeFirstInstallation = true;
      continue;
    }
    if (!svc) {
      problems.push(`${fn.name}: no Cloud Run service ${service}`);
      continue;
    }
    if (!inRegion(svc.metadata, project)) problems.push(fn.name + ': service project or region mismatch');
    const status = svc.status || {};
    row.inventory = (revisions || []).filter(r => inRegion(r.metadata, project) &&
      r.metadata.labels['serving.knative.dev/service'] === service).map(r => r.metadata.name).sort();
    const traffic = (status.traffic || []).filter((t) => (t.percent || 0) > 0 || t.tag);
    if (!traffic.length) problems.push(`${fn.name}: no revision has traffic or a tag`);
    for (const t of traffic) {
      const name = t.revisionName || (t.latestRevision ? status.latestReadyRevisionName : null);
      const rev = name ? byName.get(name) : null;
      const timeout = rev && rev.spec ? rev.spec.timeoutSeconds : undefined;
      if (!name) problems.push(`${fn.name}: a route names no revision`);
      else if (!rev) problems.push(`${fn.name}: revision ${name} is routed, but its own record is missing`);
      else if (!Number.isInteger(timeout) || timeout <= 0) problems.push(`${fn.name}: revision ${name} has no timeoutSeconds`);
      if (rev && !row.inventory.includes(name)) problems.push(fn.name + ': revision belongs to another service, project or region');
      row.revisions.push({ revision: name, percent: t.percent || 0, tag: t.tag || null, timeoutSeconds: timeout || null });
      if (Number.isInteger(timeout) && (longest === null || timeout > longest)) longest = timeout;
    }
    if (fn.trigger === 'firestore') {
      const routes = (triggers || []).filter((tr) => tr.destination && tr.destination.cloudRun &&
        tr.destination.cloudRun.service === service);
      if (!routes.length) problems.push(`${fn.name}: no Eventarc trigger routes to ${service}`);
      for (const tr of routes) {
        const run = tr.destination.cloudRun;
        const prefix = 'projects/' + PROJECT + '/locations/' + database?.locationId + '/triggers/';
        const expected = [
          ['type', '', fn.eventType], ['database', '', '(default)'], ['namespace', '', '(default)'],
          ['document', 'match-path-pattern', fn.document],
        ];
        const filters = tr.eventFilters || [];
        if (!tr.name?.startsWith(prefix) || !tr.name.slice(prefix.length) ||
            run.region !== REGION || (run.path && run.path !== '/') || tr.conditions && Object.keys(tr.conditions).length ||
            filters.length !== expected.length || !expected.every(([attr, op, val]) =>
              filters.some(f => f.attribute === attr && (f.operator || '') === op && f.value === val))) {
          problems.push(fn.name + ': invalid Eventarc location, destination, condition or filters');
        }
        row.routes.push({
          trigger: tr.name, region: database?.locationId, destinationRegion: run.region, path: run.path || '/',
          filters: (tr.eventFilters || []).map((f) => `${f.attribute}${f.operator ? ` ${f.operator}` : ''}=${f.value}`).sort(),
        });
      }
    } else if (fn.trigger === 'schedule') {
      const jobName = 'projects/' + PROJECT + '/locations/' + REGION + '/jobs/firebase-schedule-' + fn.name + '-' + REGION;
      const matching = (jobs || []).filter(j => j.name === jobName);
      if (matching.length !== 1) problems.push(fn.name + ': no Cloud Scheduler job with unique expected name');
      else {
        const job = matching[0];
        const uri = job.httpTarget?.uri;
        const accepted = ['https://' + REGION + '-' + PROJECT + '.cloudfunctions.net/' + fn.name];
        if (status.url && /^https:\/\/[^/]+\.run\.app$/.test(status.url)) accepted.push(status.url);
        if (!accepted.includes(uri?.replace(/\/$/, '')) || job.httpTarget?.httpMethod !== 'POST' ||
            job.state !== 'ENABLED' || job.schedule !== fn.schedule || job.timeZone !== fn.timeZone) {
          problems.push(fn.name + ': invalid Scheduler state, target, schedule or timezone');
        }
        row.routes.push({ job: job.name, uri, state: job.state, schedule: job.schedule, timeZone: job.timeZone });
      }
    }
  }
  return { rows, problems, waitSeconds: longest === null ? null : longest + GRACE_SECONDS };
}

/** Every JSON file in [dir] whose name matches [re], as one list. */
function readAll(dir, re) {
  const out = [];
  for (const f of fs.readdirSync(dir).filter((n) => re.test(n)).sort()) {
    const v = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, ''));
    out.push(...(Array.isArray(v) ? v : [v]));
  }
  return out;
}

// An untagged revision can still have unfinished work. For the OLD transition
// require affirmative provider completion for each previously existing revision,
// including zero-traffic revisions, followed by an independent fresh inventory.
function retirementProblems(before, after, logs) {
  const issues = [];
  if (before.problems?.length !== 0 || after.problems?.length !== 0 ||
      before.rows?.length !== after.rows.length) return ['incomplete retirement manifests'];
  for (const row of after.rows) {
    const old = before.rows.find(r => r.name === row.name);
    if (!old || (!old.absentBeforeFirstInstallation && !old.inventory?.length) ||
        row.revisions.length !== 1 || row.revisions[0].percent !== 100) {
      issues.push(row.name + ': missing inventory or successor route');
      continue;
    }
    for (const rev of old.inventory || []) {
      const resource = 'projects/' + PROJECT + '/locations/' + REGION + '/services/' + row.service + '/revisions/' + rev;
      const completed = logs.some(log => {
        const audit = log.protoPayload;
        return log.operation?.last === true && audit?.serviceName === 'run.googleapis.com' &&
          audit.methodName === 'google.cloud.run.v2.Revisions.DeleteRevision' &&
          audit.resourceName === resource && (audit.status?.code ?? 0) === 0;
      });
      if (!completed || row.inventory.includes(rev)) issues.push(resource + ': retirement is unproved');
    }
  }
  return issues;
}

function parseArgs(argv) {
  const out = { dir: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--before-observed') out.beforeObserved = true;
    else if (argv[i] === '--retirement-from') out.before = argv[++i];
    else if (argv[i] === '--dir') out.dir = argv[(i += 1)];
    else if (argv[i] === '--out') out.out = argv[(i += 1)];
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  if (!out.dir) throw new Error('--dir is required');
  return out;
}

function main(argv) {
  const opts = parseArgs(argv);
  const w = (s) => process.stdout.write(`${s}\n`);
  const m = manifestFrom({
    functions: releaseFunctions(), beforeObserved: opts.beforeObserved,
    project: readAll(opts.dir, /^project\.json$/)[0], database: readAll(opts.dir, /^database\.json$/)[0],
    services: readAll(opts.dir, /^run-services.*\.json$/),
    revisions: readAll(opts.dir, /^run-revisions.*\.json$/),
    triggers: readAll(opts.dir, /^eventarc.*\.json$/),
    jobs: readAll(opts.dir, /^scheduler-jobs.*\.json$/),
  });
  if (opts.before) {
    if (opts.beforeObserved) throw new Error('retirement requires a complete post-deployment export');
    const before = JSON.parse(fs.readFileSync(opts.before, 'utf8').replace(/^\uFEFF/, ''));
    m.problems.push(...retirementProblems(before, m, readAll(opts.dir, /^retirement-audit.*\.json$/)));
  }
  for (const r of m.rows) {
    w(`${r.name}`);
    for (const v of r.revisions) w(`  revision ${v.revision}  ${v.percent}%${v.tag ? `  tag ${v.tag}` : ''}  timeout ${v.timeoutSeconds} s`);
    for (const t of r.routes) w(`  route ${JSON.stringify(t)}`);
  }
  if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify(m, null, 2)}\n`, { flag: 'wx' });
  if (m.problems.length) {
    for (const p of m.problems) w(`MISSING: ${p}`);
    w(`\nSTOP. ${m.problems.length} piece(s) of evidence are missing. Nothing can be called drained.`);
    return 1;
  }
  w(`\nComplete: ${m.rows.length} functions. Wait at least ${m.waitSeconds} s (the longest routed timeout + 5 min).`);
  return 0;
}

module.exports = { GRACE_SECONDS, manifestFrom, releaseFunctions, parseArgs, retirementProblems, readAll };

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`Could not run: ${err.message}\n`);
    process.exit(2);
  }
}
