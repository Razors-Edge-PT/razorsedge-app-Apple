#!/usr/bin/env node
'use strict';

// Builds the profile's THIS MONTH snapshot (users_showcase_monthly/{uid}) for
// athletes who have not had one published yet, with the
// same refresh the triggers and the daily roll-forward use (leaderboard/
// store.js refreshMonthly).
//
// SAFETY CONTRACT
//   * Dry run by default; --apply writes; --verify only reads.
//   * Project guard: goodlift-us-storage only (or the emulator).
//   * Bounded to the live months (the current Pacific/Auckland month and the
//     next). Per athlete it reads those months' rePointDays and, only for days
//     stored without their winning performance, that range of V2 day
//     contributions. Workouts are never read.
//   * Never starts a rebuild. An athlete not built under the deployed formula
//     is reported as needs-rebuild and left alone, so two formulas can never
//     be mixed: run scripts/backfill_profile_showcase_v2.js for them (its job
//     publishes this snapshot too). One with an active rebuild job is skipped.
//   * Never changes a score. Completing an old day re-runs the same scoring on
//     the same contributions; if any category total of a live month would come
//     out different, the athlete is reported as drift and nothing is written.
//   * Writes users_showcase_monthly/{uid} — never users_showcase or
//     users_public. For athletes with old days it also rewrites those
//     rePointDays with the added details and the live months' leaderboard
//     entries with the same totals. The athletes are those with a profile
//     showcase (users_showcase, ids only).
//   * Idempotent and resumable: each athlete is one transaction, and one that
//     is already up to date is not written. Rerun it freely.
//
//   node scripts/backfill_profile_monthly.js                 (dry run)
//   node scripts/backfill_profile_monthly.js --uid <uid>
//   node scripts/backfill_profile_monthly.js --apply
//   node scripts/backfill_profile_monthly.js --verify        (expect CLEAN)

const PROJECT_ID = 'goodlift-us-storage';
const PAGE = 200;

const { CATEGORY_KEYS, LEADERBOARD_FORMULA_VERSION } = require('../leaderboard/reducer');
const { isLeaderboardEligibleUid } = require('../leaderboard/eligibility');
const { isBuilt, refreshMonthly } = require('../leaderboard/store');
const { MONTHLY_PERFORMANCE_SCHEMA, monthPerformance } = require('../leaderboard/monthly_performance');
const { isActive } = require('../showcase/rebuild_job');

function parseArgs(argv) {
  const out = { projectId: PROJECT_ID, apply: false, verify: false, uid: null, limit: 0, help: false };
  const value = (i, name) => {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${name} requires a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--verify') out.verify = true;
    else if (arg === '--uid') out.uid = value(i++, arg);
    else if (arg === '--project') out.projectId = value(i++, arg);
    else if (arg === '--limit') {
      out.limit = Number(value(i++, arg));
      if (!Number.isInteger(out.limit) || out.limit < 1) throw new Error('--limit must be a positive integer');
    } else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (out.apply && out.verify) throw new Error('Choose either --apply or --verify, not both');
  return out;
}

/** Refuses any project but production, except against the emulator. */
function assertProject(projectId, env) {
  if ((env || process.env).FIRESTORE_EMULATOR_HOST) return;
  if (projectId !== PROJECT_ID) throw new Error(`Refusing: project must be exactly ${PROJECT_ID}`);
}

/** The first difference in credited units between two months, or null (pure). */
function totalsDifference(a, b) {
  for (const k of CATEGORY_KEYS) {
    const x = a.categories[k].totalPointsUnits;
    const y = b.categories[k].totalPointsUnits;
    if (x !== y) return `${a.periodKey} ${k}: ${x} → ${y}`;
  }
  return null;
}

/**
 * Compares a published month with the leaderboard entry of the same month
 * (pure). Returns a problem, or null. A hidden or excluded athlete has no
 * entry to compare with — and must not have one.
 */
function entryProblem(month, entry, onBoards) {
  if (!onBoards) return entry ? `${month.periodKey}: a hidden or excluded athlete has an entry` : null;
  if ((entry ? entry.totalPointsUnits : 0) !== month.totalPointsUnits) {
    return `${month.periodKey}: total ${month.totalPointsUnits}, leaderboard ${entry ? entry.totalPointsUnits : 0}`;
  }
  for (const k of CATEGORY_KEYS) {
    const want = entry ? entry.categoryTotalsUnits[k] : 0;
    const got = month.categories[k].totalPointsUnits;
    if (got !== want) return `${month.periodKey} ${k}: ${got}, leaderboard ${want}`;
  }
  return null;
}

/**
 * Refreshes one athlete through [reader]; nothing is written until the caller
 * flushes `store`. Returns { status, reason?, snapshot?, store? } with status
 * job-active | needs-rebuild | drift | unchanged | set.
 */
async function planAthlete(lbFs, reader, uid, nowMs) {
  const store = lbFs.leaderboardStore(uid, reader, nowMs);
  if (isActive(await store.getRebuildJob())) return { status: 'job-active' };
  if (!isBuilt(await store.getState())) return { status: 'needs-rebuild' };

  const before = [];
  for (const p of store.liveMonths()) before.push(monthPerformance(p, await store.listRePointDaysForPeriod(p)));

  let snapshot = await store.getMonthlySnapshot();
  const queueSnapshot = store.setMonthlySnapshot;
  store.setMonthlySnapshot = (next) => {
    snapshot = next;
    return queueSnapshot(next);
  };
  const status = await refreshMonthly(store);
  for (const month of before) {
    const reason = totalsDifference(month, snapshot.months[month.periodKey]);
    if (reason) return { status: 'drift', reason };
  }
  return { status, snapshot, store };
}

async function applyAthlete(db, lbFs, showcaseFs, uid, nowMs) {
  let periods = [];
  const plan = await db.runTransaction(async (tx) => {
    const p = await planAthlete(lbFs, showcaseFs.transactionReader(tx), uid, nowMs);
    periods = [];
    if (p.status === 'set') {
      await p.store.flush();
      periods = p.store.periodsNoted();
    }
    return p;
  });
  await lbFs.ensurePeriods(periods, nowMs);
  return plan;
}

async function listAthletes(db, admin, options) {
  if (options.uid) return [options.uid];
  const out = [];
  const byId = admin.firestore.FieldPath.documentId();
  for (;;) {
    let q = db.collection('users_showcase').orderBy(byId).select().limit(PAGE);
    if (out.length) q = q.startAfter(out[out.length - 1]);
    const page = await q.get();
    out.push(...page.docs.map((d) => d.id));
    if (options.limit && out.length >= options.limit) return out.slice(0, options.limit);
    if (page.size < PAGE) return out;
  }
}

/** Problems with what is published for one athlete (read-only). */
async function verifyAthlete(db, lbFs, showcaseFs, uid, nowMs) {
  const plan = await planAthlete(lbFs, showcaseFs.plainReader(), uid, nowMs);
  const problems = [];
  if (plan.status !== 'unchanged') problems.push(`${plan.status}${plan.reason ? ` (${plan.reason})` : ''}`);
  const pub = await showcaseFs.publicRef(uid).get();
  if (pub.exists && MONTHLY_PERFORMANCE_SCHEMA in pub.data()) problems.push('PRIVACY: monthly data on users_public');
  if (plan.status === 'unchanged') {
    const { isLeaderboardVisible } = require('../leaderboard/eligibility');
    const user = await db.collection('users').doc(uid).get();
    const onBoards = isLeaderboardEligibleUid(uid) && isLeaderboardVisible(user.exists ? user.data() : null);
    for (const month of Object.values(plan.snapshot.months)) {
      const entry = await lbFs.entryRef(month.periodKey, uid).get();
      const problem = entryProblem(month, entry.exists ? entry.data() : null, onBoards);
      if (problem) problems.push(problem);
      if (month.status !== 'ready') problems.push(`${month.periodKey}: ${month.status}`);
    }
  }
  return { status: plan.status, problems };
}

async function run(options, out) {
  const w = out || ((s) => process.stdout.write(`${s}\n`));
  const admin = require('firebase-admin');
  const db = admin.firestore();
  const lbFs = require('../leaderboard/firestore_store');
  const showcaseFs = require('../showcase/firestore_store');
  const nowMs = options.nowMs || Date.now();
  const mode = options.apply ? 'apply' : options.verify ? 'verify' : 'dry-run';
  w(`Monthly profile backfill — mode: ${mode}`);
  w(`Project: ${options.projectId}   Month: ${lbFs.currentPeriodKey(nowMs)}   Formula: ${LEADERBOARD_FORMULA_VERSION}\n`);

  const counts = { athletes: 0 };
  const problems = [];
  for (const uid of await listAthletes(db, admin, options)) {
    counts.athletes += 1;
    let status;
    try {
      if (options.verify) {
        const r = await verifyAthlete(db, lbFs, showcaseFs, uid, nowMs);
        status = r.problems.length ? 'problem' : 'ok';
        for (const p of r.problems) problems.push(`${uid}: ${p}`);
      } else {
        const plan = options.apply
          ? await applyAthlete(db, lbFs, showcaseFs, uid, nowMs)
          : await planAthlete(lbFs, showcaseFs.plainReader(), uid, nowMs);
        status = plan.status;
        if (status !== 'set' && status !== 'unchanged') {
          problems.push(`${uid}: ${status}${plan.reason ? ` (${plan.reason})` : ''}`);
        }
      }
    } catch (err) {
      status = 'error';
      problems.push(`${uid}: error ${String((err && err.message) || err)}`);
    }
    counts[status] = (counts[status] || 0) + 1;
  }

  w('COUNTS');
  for (const [k, v] of Object.entries(counts)) w(`  ${k}: ${v}`);
  if (problems.length) {
    w('\nNOT DONE / PROBLEMS');
    for (const p of problems) w(`  ${p}`);
  }
  if (options.verify) w(`\nVerification: ${problems.length ? 'NOT CLEAN' : 'CLEAN'}`);
  else if (!options.apply) w('\nDry run only: "set" is what --apply would write.');
  return { counts, problems };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write('node scripts/backfill_profile_monthly.js [--apply | --verify] [--uid <uid>] [--limit N]\n');
    return 0;
  }
  assertProject(options.projectId);
  require('firebase-admin').initializeApp({ projectId: options.projectId });
  const { problems } = await run(options);
  return problems.length ? 1 : 0;
}

module.exports = { parseArgs, assertProject, totalsDifference, entryProblem, planAthlete, run };

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`\nMonthly profile backfill failed: ${err && err.message}\n`);
      process.exit(1);
    });
}
