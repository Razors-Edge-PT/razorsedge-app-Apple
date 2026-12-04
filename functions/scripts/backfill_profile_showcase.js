#!/usr/bin/env node
'use strict';

// One-time backfill of the lifetime Big Five showcase projection for existing
// workout history.
//
// SAFETY CONTRACT
//   * NEVER reads-and-writes a workout document. Workout history is opened
//     read-only and is never mutated or deleted by this script.
//   * Idempotent and resumable: progress is recorded per uid in
//     migrations/profileShowcaseBackfill/progress/{uid}, so an interrupted run
//     is finished by re-running the same command. --force reprocesses.
//   * Deterministic: the rebuild is a pure fold over the surviving workout
//     days, so dry-run, apply and verify all compute the same answer from the
//     same data.
//   * Safe while athletes train. Every write is in a transaction that reads
//     the current workouts and weigh-ins again, and an athlete is done only
//     after a whole pass changes nothing (firestore_store.rebuildV1). A day is
//     deleted only when its workout is gone in that same transaction.
//
// Modes:
//   (default)  dry-run — compute every snapshot in memory, write nothing
//   --apply            — write showcaseDays + showcase/state + the users_public mirror
//   --verify           — replay the workouts and compare EVERY day, the
//                        snapshot and the state, not just the final records
//                        (showcase/replay_check.js)
//
// Credentials come from GOOGLE_APPLICATION_CREDENTIALS or the ambient service
// account.

const admin = require('firebase-admin');

const DEFAULT_PROJECT_ID = 'goodlift-us-storage';
const PROGRESS_DOC = 'migrations/profileShowcaseBackfill';

function usage() {
  return [
    'Profile showcase (Big Five) backfill',
    '',
    'Dry run (default — writes nothing):',
    '  node scripts/backfill_profile_showcase.js --project goodlift-us-storage',
    '',
    'Dry run for one athlete:',
    '  node scripts/backfill_profile_showcase.js --project goodlift-us-storage --uid <uid>',
    '',
    'Apply:',
    '  node scripts/backfill_profile_showcase.js --project goodlift-us-storage --apply',
    '',
    'Verify what is published matches a fresh recomputation:',
    '  node scripts/backfill_profile_showcase.js --project goodlift-us-storage --verify',
    '',
    'Verify only WHICH stored set holds each record, ignoring the bodyweight',
    'fields of bodyweight-loaded records (loadBasis, the normalised loads, the',
    'bodyweight and their E1RM):',
    '  node scripts/backfill_profile_showcase.js --project goodlift-us-storage --verify --selection-only',
    '',
    'Restrict to accounts whose recomputed showcase holds one slot:',
    '  ... --only-slot chinUp',
    '',
    'Resume is automatic. --force reprocesses users already marked done.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    projectId: DEFAULT_PROJECT_ID,
    uid: null,
    apply: false,
    verify: false,
    candidate: false,
    force: false,
    limit: 0,
    selectionOnly: false,
    onlySlot: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--verify') out.verify = true;
    else if (arg === '--candidate') out.candidate = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--selection-only') out.selectionOnly = true;
    else if (arg === '--only-slot') out.onlySlot = argv[++i];
    else if (arg === '--uid') out.uid = argv[++i];
    else if (arg === '--limit') out.limit = Number(argv[++i]) || 0;
    else if (arg === '--project') out.projectId = argv[++i];
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!out.projectId) throw new Error('--project requires a value');
  if (out.apply && out.verify) throw new Error('Choose either --apply or --verify, not both');
  if (out.candidate && !out.verify) throw new Error('--candidate only works with --verify');
  if (out.selectionOnly && !out.verify) {
    throw new Error('--selection-only is a verify mode; add --verify');
  }
  if (out.onlySlot !== null && !out.onlySlot) throw new Error('--only-slot requires a value');
  return out;
}

/**
 * Compares which set holds each record BY VALUE, ignoring the bodyweight
 * fields (--selection-only) and the mirror's updatedAtMs stamp.
 *
 * Key order is normalised first. Firestore returns a document's fields in its
 * own order, which is not the order the reducer builds them in, so a plain
 * JSON.stringify comparison reports every single account as differing even
 * when the values are identical.
 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function sameSnapshot(a, b) {
  const { stripBodyweightAnnotations } = require('../showcase/bodyweight');
  const strip = (s) => {
    if (!s) return null;
    const copy = canonical(JSON.parse(JSON.stringify(stripBodyweightAnnotations(s))));
    delete copy.updatedAtMs;
    if (copy.lifts && Object.keys(copy.lifts).length === 0) delete copy.lifts;
    return copy;
  };
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/** --selection-only: which set holds each record, and nothing else. */
function selectionProblems(published, snapshot) {
  const expected = Object.keys((snapshot && snapshot.lifts) || {}).length > 0;
  const problem = (reason) => [{ what: 'V1 profile', reason }];
  if (!published) return expected ? problem('is missing') : [];
  return sameSnapshot(published, snapshot) ? [] : problem('holds a record from another set');
}

async function listUids(db, options) {
  if (options.uid) return [options.uid];
  const snap = await db.collection('users').select().get();
  const uids = snap.docs.map((d) => d.id);
  return options.limit > 0 ? uids.slice(0, options.limit) : uids;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  admin.initializeApp({ projectId: options.projectId });
  const db = admin.firestore();

  // Required after initializeApp so the modules bind to this app.
  const fsStore = require('../showcase/firestore_store');
  const { checkAll, checkV1, describeProblem } = require('../showcase/replay_check');

  const mode = options.verify ? 'verify' : options.apply ? 'apply' : 'dry-run';
  process.stdout.write(`Profile showcase backfill — mode: ${mode}\n`);
  process.stdout.write(`Project: ${options.projectId}\n\n`);

  if (options.verify) {
    // CR04.b/replay: only the active release's formula is the one to check.
    const why = require('../showcase/replay_check').verifierRefusal(
      await require('../leaderboard/board_formula').readScoring(), { candidate: options.candidate });
    if (why) {
      process.stdout.write(`REFUSED. Nothing was checked: ${why}.\n`);
      return 1;
    }
  }
  const uids = await listUids(db, options);
  process.stdout.write(`Accounts to consider: ${uids.length}\n`);

  const progressCol = db.doc(PROGRESS_DOC).collection('progress');

  const counts = {
    considered: uids.length,
    skippedAlreadyDone: 0,
    processed: 0,
    withWorkoutHistory: 0,
    withNoBigFive: 0,
    workoutDaysRead: 0,
    rebuilt: 0,
    daysChanged: 0,
    verifiedOk: 0,
    verifiedMismatch: 0,
    skippedOtherSlots: 0,
    errors: 0,
  };
  const mismatches = [];

  // Read-only. Returns whether this athlete is part of the run.
  const tally = ({ snapshot, workoutDays }) => {
    const lifts = (snapshot && snapshot.lifts) || {};
    if (options.onlySlot && !lifts[options.onlySlot]) {
      counts.skippedOtherSlots += 1;
      return false;
    }
    counts.processed += 1;
    counts.workoutDaysRead += workoutDays;
    if (workoutDays > 0) counts.withWorkoutHistory += 1;
    if (Object.keys(lifts).length === 0) counts.withNoBigFive += 1;
    return true;
  };

  if (options.verify) {
    for (const check of await checkAll(uids, async (uid) => {
      const r = await checkV1(uid);
      return options.selectionOnly
        ? Object.assign(r, { problems: selectionProblems(r.published, r.snapshot) })
        : r;
    })) {
      const failed = check.problems.some((p) => p.what === 'check');
      if (!failed && !tally(check)) continue;
      if (failed) counts.errors += 1;
      if (check.problems.length === 0) counts.verifiedOk += 1;
      else counts.verifiedMismatch += 1;
      for (const p of check.problems) mismatches.push({ uid: check.uid, reason: describeProblem(p) });
    }
  } else {
    for (const uid of uids) {
      try {
        if (options.apply && !options.force) {
          const done = await progressCol.doc(uid).get();
          if (done.exists && done.data() && done.data().status === 'done') {
            counts.skippedAlreadyDone += 1;
            continue;
          }
        }
        if (!tally(await checkV1(uid)) || !options.apply) continue;

        const run = await fsStore.rebuildV1(uid);
        counts.rebuilt += 1;
        counts.daysChanged += run.changed;
        await progressCol.doc(uid).set(
          {
            status: 'done',
            workoutDays: run.workoutDays,
            at: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      } catch (err) {
        counts.errors += 1;
        process.stderr.write(`  ERROR ${uid}: ${err && err.message}\n`);
      }
    }
  }

  process.stdout.write('\nCOUNTS\n');
  for (const [k, v] of Object.entries(counts)) {
    process.stdout.write(`  ${k}: ${v}\n`);
  }

  if (mismatches.length) {
    process.stdout.write('\nMISMATCHES\n');
    for (const m of mismatches.slice(0, 50)) {
      process.stdout.write(`  ${m.uid}: ${m.reason}\n`);
    }
    if (mismatches.length > 50) {
      process.stdout.write(`  ...and ${mismatches.length - 50} more\n`);
    }
  }

  if (options.verify) {
    const clean = counts.verifiedMismatch === 0 && counts.errors === 0;
    process.stdout.write(`\nVerification: ${clean ? 'CLEAN' : 'NOT CLEAN'}\n`);
    return clean ? 0 : 1;
  }
  if (!options.apply) {
    process.stdout.write('\nDry run only. Re-run with --apply to write.\n');
  }
  return counts.errors > 0 ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`\nBackfill failed: ${err && err.message}\n`);
    process.exit(1);
  });
