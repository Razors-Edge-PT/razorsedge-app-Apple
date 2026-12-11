#!/usr/bin/env node
'use strict';

// Runs the managed Firestore rehearsal (docs/e1rm/MANAGED_REHEARSAL.md).
//
// Managed run (evidence). Needs the owner's approval of this exact plan file:
//   node tool/managed_rehearsal/run.js --g <LF-exact clean G worktree>
//     --project <approved rehearsal project> --plan <plan.json> --evidence <new dir outside the repo>
//
// Offline qualification (NOT evidence). Local emulator and a demo- project only:
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:<port> node tool/managed_rehearsal/run.js --offline-qualification
//     --g <G worktree> --project demo-<anything> --plan <plan.json> --evidence <dir> [--scale-iterations n]
//
// Optional: --steps controls,source,publish,damage,readtime,archive,listing,paging
// Only totals, hashes and verdicts are printed. Synthetic contents stay in --evidence.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const guards = require('./guards');
const harness = require('./harness');

const ORDER = ['controls', 'source', 'publish', 'damage', 'readtime', 'archive', 'listing', 'paging'];
// Root collections and collection groups this harness writes. Anything else
// in the database means it is not ours, and the run refuses.
const ROOTS = new Set(['rehearsalMarker', 'users', 'users_public', 'leaderboards', 'leaderboardsAge',
  'leaderboardMedals', 'leaderboardPublic', 'leaderboardPublication', 'rehearsalReadTime']);
const GROUPS = [...ROOTS, 'entries', 'workouts', 'weights'];
const HARNESS_KEYS = {
  monthBoard: (v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v),
  closedMonth: (v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v),
  archiveMonth: (v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v),
  listingMonths: (v) => Array.isArray(v) && v.length === 3 && v.every((m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m)),
  listingEntries: (v) => Number.isSafeInteger(v) && v > 1000 && v <= 5000,
  readers: (v) => Number.isSafeInteger(v) && v >= 1 && v <= 32,
  switchIntervalMs: (v) => Number.isSafeInteger(v) && v >= 0 && v <= 5000,
  publishers: (v) => Number.isSafeInteger(v) && v >= 2 && v <= 16,
  publishRounds: (v) => Number.isSafeInteger(v) && v >= 1 && v <= 500,
  maxTransientErrors: (v) => Number.isSafeInteger(v) && v >= 0 && v <= 1000,
  captureBudgetSeconds: (v) => Number.isSafeInteger(v) && v > 0 && v <= 1800,
};

function parse(argv) {
  const a = { steps: ORDER, offline: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--offline-qualification') { a.offline = true; continue; }
    if (k === '--resume') { a.resume = true; continue; }
    const v = argv[++i];
    assert(v !== undefined, `${k} needs a value`);
    if (k === '--g') a.g = v;
    else if (k === '--project') a.project = v;
    else if (k === '--plan') a.plan = v;
    else if (k === '--evidence') a.evidence = v;
    else if (k === '--steps') a.steps = v.split(',');
    else if (k === '--scale-iterations') a.iterations = Number(v);
    else if (k === '--scale-paging') a.paging = Number(v);
    else throw new Error(`Unknown argument ${k}`);
  }
  for (const k of ['g', 'project', 'plan', 'evidence']) assert(a[k], `--${k} is required (no defaults)`);
  for (const s of a.steps) assert(ORDER.includes(s), `Unknown step ${s}`);
  a.steps = ORDER.filter((s) => a.steps.includes(s));
  assert(a.offline || (a.iterations === undefined && a.paging === undefined), 'Scaling is for offline qualification only');
  return a;
}

/** The plan as approved (managed) or as given (offline), with its harness section. */
function planFor(a, bytes) {
  let plan;
  if (a.offline) {
    assert(/^demo-[a-z0-9-]+$/.test(a.project), 'Offline qualification uses a demo- project only');
    assert(/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || ''), 'Offline qualification needs a local FIRESTORE_EMULATOR_HOST');
    plan = JSON.parse(bytes);
    plan = { ...plan, project: a.project, estimate: guards.estimate(plan) };
    if (a.iterations) plan.iterationsPerModePerBoard = a.iterations;
    if (a.paging) plan.pagingAccounts = a.paging;
  } else {
    const approved = JSON.parse(fs.readFileSync(path.join(__dirname, 'approved-plans.json'), 'utf8'));
    plan = guards.approve(a.project, bytes, approved);
    plan.estimate = guards.estimate(plan);
  }
  assert(plan.harness && typeof plan.harness === 'object', 'The plan needs its harness section');
  for (const [k, ok] of Object.entries(HARNESS_KEYS)) assert(ok(plan.harness[k]), `Invalid harness.${k}`);
  return { ...plan, ...plan.harness };
}

/** Refuses a database that holds anything but this harness's own documents. */
async function marked(db, meter, plan, digest, resume) {
  const roots = (await db.listCollections()).map((c) => c.id);
  const marker = db.doc('rehearsalMarker/run');
  if (!roots.length) {
    await marker.create({ harness: 'goodlift-managed-rehearsal', planSha256: digest, project: plan.project,
      createdAt: new Date().toISOString() });
    return { empty: true, seeded: 0 };
  }
  const foreign = roots.filter((r) => !ROOTS.has(r));
  assert.deepEqual(foreign, [], 'The database holds collections this harness never writes: refusing');
  const m = await marker.get();
  assert(m.exists && m.get('harness') === 'goodlift-managed-rehearsal' && m.get('project') === plan.project,
    'The database is not marked as this harness\'s: refusing');
  assert(resume, 'The database already holds a previous run: pass --resume to continue it');
  // Every existing document is known to the meter, so query reservations stay upper bounds.
  let seeded = 0;
  for (const group of GROUPS) {
    let last = null;
    for (;;) {
      let q = db.collectionGroup(group).orderBy('__name__').select().limit(500);
      if (last) q = q.startAfter(last);
      meter.reserve({ reads: 500, rpcs: 0 });
      const page = await q.get();
      for (const d of page.docs) meter.known.add(d.ref.path);
      seeded += page.size;
      if (page.size < 500) break;
      last = page.docs[page.docs.length - 1];
    }
  }
  return { empty: false, seeded };
}

async function main() {
  const a = parse(process.argv.slice(2));
  const repo = path.resolve(__dirname, '..', '..');
  const evidence = path.resolve(a.evidence);
  assert(!evidence.startsWith(repo + path.sep), '--evidence must be outside the repository');
  if (!a.resume) assert(!fs.existsSync(evidence), '--evidence already exists: keep earlier evidence, use a new directory');
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });

  const bytes = fs.readFileSync(a.plan);
  const digest = guards.digest(bytes);
  const plan = planFor(a, bytes);
  const g = guards.accepted(a.g);
  process.env.GCLOUD_PROJECT = plan.project;
  if (!a.offline) process.env.GOOGLE_CLOUD_QUOTA_PROJECT = plan.project;

  // A resumed run continues the same approved plan: its earlier steps, usage
  // and runtime carry forward, and the caps apply to all invocations together.
  const previous = a.resume ? JSON.parse(fs.readFileSync(path.join(evidence, 'run.json'), 'utf8')) : null;
  if (previous) {
    assert.equal(previous.planSha256, digest, 'Resume needs the same approved plan');
    assert.equal(previous.project, plan.project, 'Resume needs the same project');
    assert.equal(previous.label, a.offline ? 'OFFLINE QUALIFICATION ON THE EMULATOR: NOT EVIDENCE' : 'MANAGED REHEARSAL');
  }
  const invocationStarted = Date.now();
  const priorSeconds = previous ? (previous.elapsedSeconds ?? Object.values(previous.steps)
    .reduce((n, s) => n + (s.seconds || 0), 0)) : 0;
  const report = previous ? Object.assign(previous, {
    verdict: null, finishedAt: null,
    resumes: (previous.resumes || []).concat({ at: new Date().toISOString(), usageBefore: previous.reserved, secondsBefore: priorSeconds }),
  }) : {
    verdict: null,
    label: a.offline ? 'OFFLINE QUALIFICATION ON THE EMULATOR: NOT EVIDENCE' : 'MANAGED REHEARSAL',
    project: plan.project, location: plan.location, operator: plan.operator || null,
    approvalReference: plan.approvalReference || null, planSha256: digest,
    g: guards.G, p: guards.P, lockfileSha256: guards.LOCK, node: process.version, sdk: g.sdk,
    firebaseAdmin: JSON.parse(fs.readFileSync(path.join(a.g, 'functions', 'node_modules', 'firebase-admin', 'package.json'), 'utf8')).version,
    estimate: plan.estimate, iterationsPerModePerBoard: plan.iterationsPerModePerBoard,
    pagingAccounts: plan.pagingAccounts, startedAt: new Date().toISOString(), steps: {},
  };
  const save = () => {
    report.elapsedSeconds = priorSeconds + (Date.now() - invocationStarted) / 1000;
    fs.writeFileSync(path.join(evidence, 'run.json'), JSON.stringify(report, null, 1));
  };

  const admin = g.fromG('firebase-admin');
  admin.initializeApp({ projectId: plan.project });
  const db = admin.firestore();
  const meter = guards.meter(db, plan.project, plan.limits, report,
    previous ? { reserved: previous.reserved, seconds: priorSeconds } : null);
  report.database = await marked(db, meter, plan, digest, a.resume);
  save();

  const fromG = (m) => g.fromG(m);
  const ctx = {
    admin, db, plan, switches: [], state: null, exclusive: null,
    ageFs: fromG('./leaderboard/age_firestore'),
    archive: fromG('./leaderboard/archive_baseline'),
    readBoardSources: g.expose('./leaderboard/age_firestore', ['readBoardSources']).readBoardSources,
    closerX: g.expose('./leaderboard/closer', ['readEndPage', 'readClosePage', 'isReadTimeGone']),
    archiveX: g.expose('./leaderboard/archive_baseline', ['boardsAt', 'atTime']),
    formulaVersion: fromG('./leaderboard/reducer').LEADERBOARD_FORMULA_VERSION,
  };

  let stopped = null;
  for (const name of a.steps) {
    if (previous && report.steps[name] && report.steps[name].pass === true) {
      console.log(`${name}: PASS (carried from the earlier invocation)`);
      continue;
    }
    if (stopped) { report.steps[name] = { skipped: stopped }; continue; }
    const started = Date.now();
    try {
      const result = await harness.STEPS[name](ctx);
      report.steps[name] = { pass: result.pass === true, seconds: (Date.now() - started) / 1000, result };
    } catch (err) {
      report.steps[name] = { pass: false, seconds: (Date.now() - started) / 1000, error: String(err && err.stack || err) };
      if (/resource limit/.test(String(err && err.message))) stopped = 'a resource limit was reached';
    }
    report.steps[name].usageAfter = { ...report.reserved };
    console.log(`${name}: ${report.steps[name].pass ? 'PASS' : 'FAIL'} (${report.steps[name].seconds}s)`);
    save();
  }

  report.finishedAt = new Date().toISOString();
  report.usage = { ...report.reserved };
  const all = a.steps.every((s) => report.steps[s].pass);
  report.verdict = all ? 'PASS' : 'FAIL';
  save();
  await db.terminate();
  console.log(JSON.stringify({ label: report.label, verdict: report.verdict, planSha256: digest,
    usage: report.usage, estimateAtLimits: report.estimate.estimateAtLimits, currency: report.estimate.currency,
    evidenceSha256: guards.digest(fs.readFileSync(path.join(evidence, 'run.json'))) }, null, 2));
  process.exitCode = all ? 0 : 1;
}

if (require.main === module) {
  main().catch((err) => { console.error(`REFUSED: ${err && err.message}`); process.exitCode = 2; });
}

module.exports = { parse, planFor, ORDER, ROOTS, HARNESS_KEYS };
