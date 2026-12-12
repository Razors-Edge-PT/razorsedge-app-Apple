#!/usr/bin/env node
'use strict';

// ROLLOUT 3c and 3f, on the route format production actually has.
//
// G's functions/scripts/release_drain_manifest.js proves a Firestore trigger's
// route only from an Eventarc destination of the form { cloudRun: { service } }.
// Every Firestore trigger in goodlift-us-storage (inventory of 2026-12-11) is
// managed by Cloud Functions gen2 and names its destination as
//   { cloudFunction: "projects/<p>/locations/us-central1/functions/<Name>" }
// so G's manifest reports all fifteen as unrouted and 3c can never pass.
//
// This adapter changes no verdict of G's. It resolves each cloudFunction
// destination to its Cloud Run service through that function's own Cloud
// Functions v2 record, and only when the two records name each other:
//   * the trigger names exactly one GEN_2, ACTIVE function, in this project
//     and region;
//   * that function's eventTrigger.trigger is this trigger, and its event type
//     is the trigger's type filter;
//   * that function's serviceConfig.service is a Cloud Run service in this
//     project and region.
// The resolved trigger then goes, unchanged otherwise, to G's own
// manifestFrom(): filters, location, conditions, revisions and timeouts are
// all still G's checks. Anything unresolved stays unresolved, so G still
// reports it, and the reason is added.
//
// Retirement (--retirement-from) keeps G's retirementProblems() structure:
// complete manifests, the same functions, one 100% successor route, and every
// OLD revision gone from the fresh inventory. G's audit clause asks for
// entries with operation.last=true, which Cloud Run never writes for
// DeleteRevision (qualified in V03 part 2), so it can never pass. In its place
// is the owner's four-part rule of 2026-12-12 (retire_revisions.js
// retirementProof): the deletion operation read back done for exactly that
// revision, exactly one OK Admin Activity entry at its deleteTime, HTTP 404,
// and quiet logs since, from retirement-operations.json, retirement-audit.json
// and retirement-quiet.json in --dir, made from exactly this before-P manifest.
//
// Read-only: it reads the JSON files the operator saved with gcloud (the 3c
// list, plus functions-v2.json) and touches no cloud resource.
//
//   gcloud functions list --project=goodlift-us-storage --regions=us-central1 --format=json > functions-v2.json
//   node tool/e1rm_recovery/release_routes.js --g <exact G worktree> --dir "<folder>" [--out "<manifest.json>"]
//        [--before-observed] [--retirement-from "<before manifest.json>"]
//
// Exit codes: 0 complete   1 evidence missing   2 could not run

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { retirementProof, revisionResource } = require('./retire_revisions');

const PROJECT = 'goodlift-us-storage';
const REGION = 'us-central1';

/**
 * Resolves cloudFunction destinations (pure). Returns { triggers, resolved,
 * problems }: triggers with a proven cloudRun destination in place of the
 * cloudFunction one; the others exactly as they were.
 */
function resolveRoutes(triggers, functionRecords, project = PROJECT, region = REGION) {
  const problems = [];
  const resolved = [];
  // A name with more than one record maps to null: it proves nothing.
  const byName = new Map();
  for (const f of functionRecords || []) {
    if (!f || typeof f.name !== 'string') continue;
    if (!byName.has(f.name)) byName.set(f.name, f);
    else if (byName.get(f.name) !== null) {
      byName.set(f.name, null);
      problems.push(`${f.name}: more than one Cloud Functions record`);
    }
  }
  const fnPattern = new RegExp(`^projects/${project}/locations/${region}/functions/([A-Za-z0-9_-]+)$`);
  const svcPattern = new RegExp(`^projects/${project}/locations/${region}/services/([a-z0-9-]+)$`);
  const out = (triggers || []).map((tr) => {
    const dest = tr && tr.destination;
    if (!dest || dest.cloudRun || typeof dest.cloudFunction !== 'string') return tr;
    const fail = (why) => { problems.push(`${tr.name}: route via ${dest.cloudFunction} is unproved: ${why}`); return tr; };
    if (Object.keys(dest).length !== 1) return fail('the destination names more than one target');
    if (!fnPattern.test(dest.cloudFunction)) return fail('not a function in this project and region');
    const fn = byName.get(dest.cloudFunction);
    if (!fn) return fail('no unique Cloud Functions record');
    if (fn.environment !== 'GEN_2' || fn.state !== 'ACTIVE') return fail(`function is ${fn.environment} ${fn.state}`);
    const et = fn.eventTrigger || {};
    if (et.trigger !== tr.name) return fail('the function names a different trigger');
    const type = (tr.eventFilters || []).find((f) => f.attribute === 'type');
    if (!type || et.eventType !== type.value) return fail('event types differ');
    const svc = fn.serviceConfig && fn.serviceConfig.service;
    const m = typeof svc === 'string' && svc.match(svcPattern);
    if (!m) return fail('the function names no Cloud Run service in this project and region');
    resolved.push({ trigger: tr.name, cloudFunction: dest.cloudFunction, service: m[1], retryPolicy: et.retryPolicy || null });
    return Object.assign({}, tr, { destination: { cloudRun: { service: m[1], region } } });
  });
  // A trigger may be proven once; a function may be the destination of one.
  const seen = new Map();
  for (const r of resolved) {
    if (seen.has(r.cloudFunction)) problems.push(`${r.cloudFunction}: more than one trigger resolves to it`);
    seen.set(r.cloudFunction, r.trigger);
  }
  return { triggers: out, resolved, problems };
}

/**
 * Reads evidence like G's readAll(). For --rehearsal-project only, every
 * occurrence of that project id is first replaced with goodlift-us-storage,
 * so that G's checks, which name the production project, judge a synthetic
 * project's real gcloud and audit output unchanged. The mapping is recorded.
 */
function reader(G, rehearsal) {
  const map = (text) => (rehearsal ? text.split(rehearsal).join(PROJECT) : text);
  const parseText = (text) => JSON.parse(map(text.replace(/^\uFEFF/, '')));
  return {
    all(dir, re) {
      if (!rehearsal) return G.readAll(dir, re);
      const out = [];
      for (const f of fs.readdirSync(dir).filter((n) => re.test(n)).sort()) {
        const v = parseText(fs.readFileSync(path.join(dir, f), 'utf8'));
        out.push(...(Array.isArray(v) ? v : [v]));
      }
      return out;
    },
    file: (file) => parseText(fs.readFileSync(file, 'utf8')),
  };
}

/**
 * Retirement (pure): G's structural checks, and the four-part rule in place
 * of G's operation.last audit clause. [evidence] is { operations, audit,
 * quiet } as read from --dir; [beforeSha256] is the before-P manifest file's.
 */
function retirementProblems(before, after, beforeSha256, evidence, project = PROJECT) {
  if (before.problems?.length !== 0 || after.problems?.length !== 0 || before.rows?.length !== after.rows?.length) {
    return ['incomplete retirement manifests'];
  }
  const issues = [];
  for (const row of after.rows) {
    const old = before.rows.find((r) => r.name === row.name);
    if (!old || (!old.absentBeforeFirstInstallation && !old.inventory?.length) ||
        row.revisions.length !== 1 || row.revisions[0].percent !== 100) {
      issues.push(`${row.name}: missing inventory or successor route`);
      continue;
    }
    for (const rev of old.inventory || []) {
      if ((row.inventory || []).includes(rev) || row.revisions.some((v) => v.revision === rev)) {
        issues.push(`${revisionResource(project, row.service, rev)}: retirement is unproved: still in the fresh inventory`);
      }
    }
  }
  const { operations, audit, quiet } = evidence;
  if (!operations) issues.push('retirement-operations.json is missing');
  if (!quiet) issues.push('retirement-quiet.json is missing');
  issues.push(...retirementProof(before, beforeSha256, project, operations, audit, quiet).problems);
  return issues;
}

function parse(argv) {
  const out = { g: null, dir: null, out: null, before: null, beforeObserved: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--g') out.g = argv[++i];
    else if (a === '--dir') out.dir = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--retirement-from') out.before = argv[++i];
    else if (a === '--before-observed') out.beforeObserved = true;
    else if (a === '--rehearsal-project') out.rehearsal = argv[++i];
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!out.g) throw new Error('--g (the exact G worktree) is required');
  if (!out.dir) throw new Error('--dir is required');
  if (out.before && out.beforeObserved) throw new Error('retirement requires a complete post-deployment export');
  if (out.rehearsal !== undefined && (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(out.rehearsal) || out.rehearsal === PROJECT)) {
    throw new Error('--rehearsal-project must name a synthetic project, never production');
  }
  return out;
}

function main(argv) {
  const opts = parse(argv);
  const w = (s) => process.stdout.write(`${s}\n`);
  const g = require('../managed_rehearsal/guards').accepted(path.resolve(opts.g));
  const G = require(path.join(path.resolve(opts.g), 'functions', 'scripts', 'release_drain_manifest.js'));
  const files = fs.readdirSync(opts.dir);
  if (!files.some((n) => /^functions-v2.*\.json$/.test(n))) throw new Error('functions-v2.json is missing from --dir');
  const read = reader(G, opts.rehearsal);
  const routes = resolveRoutes(read.all(opts.dir, /^eventarc.*\.json$/), read.all(opts.dir, /^functions-v2.*\.json$/));
  const m = G.manifestFrom({
    functions: G.releaseFunctions(), beforeObserved: opts.beforeObserved,
    project: read.all(opts.dir, /^project\.json$/)[0], database: read.all(opts.dir, /^database\.json$/)[0],
    services: read.all(opts.dir, /^run-services.*\.json$/),
    revisions: read.all(opts.dir, /^run-revisions.*\.json$/),
    triggers: routes.triggers,
    jobs: read.all(opts.dir, /^scheduler-jobs.*\.json$/),
  });
  m.adapter = { tool: 'tool/e1rm_recovery/release_routes.js', g: require('../managed_rehearsal/guards').G, resolved: routes.resolved,
    rehearsalProjectMappedToProduction: opts.rehearsal || null };
  m.problems.push(...routes.problems);
  if (opts.before) {
    const before = read.file(opts.before);
    const beforeSha256 = crypto.createHash('sha256').update(fs.readFileSync(opts.before)).digest('hex');
    const one = (re) => { const v = read.all(opts.dir, re); return v.length === 1 ? v[0] : null; };
    const evidence = { operations: one(/^retirement-operations\.json$/), quiet: one(/^retirement-quiet\.json$/),
      audit: read.all(opts.dir, /^retirement-audit.*\.json$/) };
    m.problems.push(...retirementProblems(before, m, beforeSha256, evidence));
    m.adapter.retirement = { rule: 'four-part (owner, 2026-12-12), in place of G\'s operation.last audit clause', beforeSha256 };
  }
  for (const r of m.rows) {
    w(`${r.name}${r.absentBeforeFirstInstallation ? '  (not installed yet)' : ''}`);
    for (const v of r.revisions) w(`  revision ${v.revision}  ${v.percent}%${v.tag ? `  tag ${v.tag}` : ''}  timeout ${v.timeoutSeconds} s`);
    for (const t of r.routes) w(`  route ${JSON.stringify(t)}`);
  }
  w(`\n${routes.resolved.length} Eventarc route(s) resolved through their Cloud Functions records.`);
  if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify(m, null, 2)}\n`, { flag: 'wx' });
  if (m.problems.length) {
    for (const p of m.problems) w(`MISSING: ${p}`);
    w(`\nSTOP. ${m.problems.length} piece(s) of evidence are missing. Nothing can be called drained.`);
    return 1;
  }
  w(`\nComplete: ${m.rows.length} functions. Wait at least ${m.waitSeconds} s (the longest routed timeout + 5 min).`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`release_routes: ${err && err.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { resolveRoutes, retirementProblems, parse, reader, PROJECT, REGION };
