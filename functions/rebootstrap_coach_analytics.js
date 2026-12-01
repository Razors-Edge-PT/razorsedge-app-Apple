/**
 * Versioned, idempotent re-bootstrap of coach PB analytics.
 *
 * Usage (from /functions, needs serviceAccountKey.json like the other admin
 * scripts, or ADC for the project):
 *   node rebootstrap_coach_analytics.js                 # dry-run, all enrolled
 *   node rebootstrap_coach_analytics.js --apply         # rebuild all enrolled
 *   node rebootstrap_coach_analytics.js <uid> --apply   # rebuild one athlete
 *
 * WHY THIS EXISTS
 * ---------------
 * Bumping ANALYTICS_VERSION already makes the deployed backend self-heal: the
 * readiness gate in generateReport() sees a stale generation and claims a
 * bootstrap before producing the next checkpoint's reports. That is the normal
 * path and needs no operator action.
 *
 * This script performs the SAME rebuild on demand, for when you do not want to
 * wait for the next Monday/Thursday checkpoint — e.g. to retract incorrect PB
 * events from the coach dashboard immediately after shipping an engine fix.
 *
 * --apply runs the server's OWN code (functions/coach/index.js claimBootstrap
 * and runBootstrap). This script writes nothing itself, so it cannot lose a
 * workout or weigh-in saved while it runs:
 *   - The claim is one transaction. When the E1RM formula has changed, that
 *     transaction also saves every set recorded by then (coach/provenance.js),
 *     so PBs created only by the new formula are never praised to clients.
 *   - It never replaces a rebuild that is already running.
 *   - Anything saved while it runs is recorded, replayed from the current
 *     workout, and finished before the state becomes 'complete'.
 *   - Every write checks that this run still owns the rebuild. If a newer run
 *     replaces it, its remaining writes are refused, it cannot mark anything
 *     complete, and it changes none of the newer run's analytics.
 *   - If it fails, the state says so, and the next report rebuilds it.
 *
 * SAFETY
 * ------
 *   - Workout documents are READ-ONLY input. Nothing under users/** is written.
 *   - Nothing under coachCheckIns/** is touched: no report, no draft, no
 *     finalised or copied message, no reportingEnabled toggle, no praise
 *     bookkeeping (praisedWeeks / praisedMilestones).
 *   - Everything it changes is under coachAnalytics/{uid}/.
 *   - Idempotent: rerunning converges on identical documents, because event
 *     ids and content are deterministic functions of the workout history.
 *   - Only athletes with reportingEnabled === true are considered.
 *
 * Exit codes: 0 done   1 at least one athlete was not rebuilt, or it failed
 */

'use strict';

const admin = require('firebase-admin');

const { bulkRebuild } = require('./coach/analytics_store');
const { E1RM_FORMULA_VERSION } = require('./coach/e1rm');
const { analyticsReady, isFormulaRebaseline } = require('./coach/enrollment');
const { pickBodyweightAsOf, weightEntryOfDoc } = require('./showcase/bodyweight');
const { makeExerciseTypeResolver } = require('./coach/exercise_types');

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const ONLY_UID = args.find((a) => !a.startsWith('--')) || null;

try {
  // eslint-disable-next-line global-require, import/no-unresolved
  const serviceAccount = require('./serviceAccountKey.json');
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
} catch (_) {
  admin.initializeApp(); // fall back to ADC
}
const db = admin.firestore();
// After initializeApp: the module uses Firestore as soon as it loads.
const { claimBootstrap, runBootstrap, VERSIONS } = require('./coach')._internals;

/** Collects a whole rebuild in memory, for the dry run. It writes nothing. */
function bufferStore(athleteUid, writes) {
  const base = `coachAnalytics/${athleteUid}`;
  const dayDocId = (exerciseId, dateKey) => `${exerciseId}_${dateKey}`;
  const typeResolver = makeExerciseTypeResolver(db, athleteUid);
  const store = {
    // A wholesale rebuild always starts from an empty history.
    async getSummary() { return null; },
    async getDay() { return null; },
    async listDaysForExercise() { return []; },
    async listExerciseIdsForDate() { return []; },
    async listEventIdsForExercise() { return []; },
    async setDay(exerciseId, dateKey, day) {
      writes.push({ path: `${base}/exerciseDays/${dayDocId(exerciseId, dateKey)}`,
        data: { exerciseId, dateKey, day } });
    },
    async deleteDay(exerciseId, dateKey) {
      writes.push({ path: `${base}/exerciseDays/${dayDocId(exerciseId, dateKey)}`, delete: true });
    },
    async setSummary(exerciseId, data) {
      writes.push({ path: `${base}/exercises/${exerciseId}`, data });
    },
    async deleteSummary(exerciseId) {
      writes.push({ path: `${base}/exercises/${exerciseId}`, delete: true });
    },
    async setEvent(ev) { writes.push({ path: `${base}/events/${ev.id}`, data: ev }); },
    async deleteEvent(id) { writes.push({ path: `${base}/events/${id}`, delete: true }); },
    async withExerciseLock(exerciseId, fn) { await fn(store); },
    async flush() {},
    // Bodyweight exercises are compared on total load at the bodyweight
    // recorded on or before each day — the same rule the backend uses.
    // Weigh-ins are READ, never written.
    async getBodyweightAsOfMany(dateKeys) {
      const snap = await db.collection('users').doc(athleteUid).collection('weights').get();
      const entries = snap.docs.map(weightEntryOfDoc);
      return new Map(dateKeys.map((d) => [d, pickBodyweightAsOf(entries, d)]));
    },
    // The same bounded, cached exercise-type boundary the backend uses, so a
    // rebuild run from here classifies catalogue-typed bodyweight exercises
    // exactly as the deployed triggers do. Catalogue docs are READ only.
    getExerciseTypesFor: (workoutData) => typeResolver.forWorkout(workoutData),
  };
  return store;
}

async function idsIn(collectionPath) {
  const snap = await db.collection(collectionPath).select().get();
  return snap.docs.map((d) => d.id);
}

/** Returns false when this athlete should have been rebuilt, but was not. */
async function rebootstrapAthlete(athleteUid) {
  console.log(`\n${'='.repeat(70)}\n${athleteUid}\n${'='.repeat(70)}`);

  const stateRef = db.collection('coachAnalytics').doc(athleteUid);
  const stateSnap = await stateRef.get();
  if (!stateSnap.exists) { console.log('  no analytics state — skipping'); return true; }
  const state = stateSnap.data() || {};
  const enabledBy = state.enabledBy || {};
  console.log(`  before: analyticsVersion=${state.analyticsVersion}`
    + ` status=${state.bootstrapStatus} enabledBy=${Object.keys(enabledBy).join(',') || '(none)'}`);
  if (Object.keys(enabledBy).length === 0) {
    console.log('  reporting not enabled by any coach — skipping');
    return true;
  }

  // 1) Chronological scan of the RAW workout documents (read-only).
  const workouts = await db.collection('users').doc(athleteUid).collection('workouts').get();
  const entries = workouts.docs
    .filter((d) => DATE_KEY_RE.test(d.id))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((d) => [d.id, d.data()]);
  console.log(`  workouts: ${workouts.size} total, ${entries.length} dated`);

  const [oldDays, oldEx, oldEv] = await Promise.all([
    idsIn(`coachAnalytics/${athleteUid}/exerciseDays`),
    idsIn(`coachAnalytics/${athleteUid}/exercises`),
    idsIn(`coachAnalytics/${athleteUid}/events`),
  ]);
  console.log(`  existing: ${oldDays.length} days, ${oldEx.length} streams, ${oldEv.length} events`);

  // 2) Build the replacement in memory.
  const writes = [];
  const streams = await bulkRebuild(bufferStore(athleteUid, writes), entries);

  const kept = new Set(writes.map((w) => w.path));
  const deletes = [];
  const sweep = (ids, sub) => {
    for (const id of ids) {
      const p = `coachAnalytics/${athleteUid}/${sub}/${id}`;
      if (!kept.has(p)) deletes.push({ path: p, delete: true });
    }
  };
  sweep(oldDays, 'exerciseDays');
  sweep(oldEx, 'exercises');
  sweep(oldEv, 'events');

  const newEvents = writes.filter((w) => w.path.includes('/events/')).length;
  const staleEvents = deletes.filter((w) => w.path.includes('/events/')).length;
  console.log(`  rebuild: ${streams} streams, ${newEvents} events`);
  console.log(`  obsolete to delete: ${deletes.length} (${staleEvents} events)`);
  console.log(`  E1RM formula: ${isFormulaRebaseline(state, E1RM_FORMULA_VERSION)
    ? `will change from ${state.e1rmFormulaVersion} to ${E1RM_FORMULA_VERSION}` : 'no change'}`);

  if (!APPLY) { console.log('  DRY RUN — nothing written (pass --apply to write)'); return true; }

  // 3) The server's own claim and rebuild. maintenanceWasOff rebuilds analytics
  // that are already complete. A rebuild that is still running is left alone.
  const runId = await claimBootstrap(athleteUid, { maintenanceWasOff: true });
  if (!runId) {
    console.log('  NOT REBUILT: another rebuild is running. Try again in 15 minutes.');
    return false;
  }
  await runBootstrap(athleteUid, runId);
  const after = (await stateRef.get()).data() || {};
  if (analyticsReady(after, VERSIONS) && after.bootstrapRunId === runId) {
    console.log(`  DONE runId=${runId} analyticsVersion=${VERSIONS.analyticsVersion}`);
    return true;
  }
  console.log(`  NOT FINISHED by this run: the status is ${after.bootstrapStatus}. A newer rebuild`
    + ' replaced it. Run this again to check.');
  return false;
}

(async () => {
  console.log(APPLY ? '*** APPLY MODE ***' : '*** DRY RUN (pass --apply to write) ***');
  if (ONLY_UID) {
    const ok = await rebootstrapAthlete(ONLY_UID);
    console.log('\ndone.');
    process.exit(ok ? 0 : 1);
  }

  const targets = new Set();
  const coaches = await db.collection('coachCheckIns').get();
  for (const c of coaches.docs) {
    // eslint-disable-next-line no-await-in-loop
    const athletes = await c.ref.collection('athletes').where('reportingEnabled', '==', true).get();
    athletes.docs.forEach((a) => targets.add(a.id));
  }
  console.log(`reporting-enabled athletes: ${targets.size}`);
  let notRebuilt = 0;
  for (const uid of targets) {
    try {
      if (!(await rebootstrapAthlete(uid))) notRebuilt += 1;
    } catch (err) {
      notRebuilt += 1;
      console.error(`  FAILED: ${err && err.message}. The next report will rebuild it.`);
    }
  }
  console.log(`\ndone.${notRebuilt ? ` ${notRebuilt} NOT rebuilt: see above.` : ''}`);
  process.exit(notRebuilt ? 1 : 0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
