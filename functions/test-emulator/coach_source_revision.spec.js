'use strict';

// R5 (CR04.a/coach-workout, CR04.c/draft): coach analytics are committed only
// against what they were worked out from.
//
// THE ORACLE is a clean bulk rebuild from the workouts and weigh-ins as they
// are finally stored (analytics_store.bulkRebuild into a plain object), never
// the code under test. Each interleaving pauses a real trigger after its
// reads, lets another change commit completely, then resumes it. The
// negative control runs the same interleaving without the commit check, as
// the code before the correction did, and must FAIL the oracle: so the test
// can see the defect.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'run through `npm run test:emulator`');
const PROJECT = process.env.GCLOUD_PROJECT || 'rules-test';
if (!admin.apps.length) admin.initializeApp({ projectId: PROJECT });

const coachModule = require('../coach');
const coach = coachModule._internals;
const cov = require('../coach/coverage');
const { applyWorkoutDay, bulkRebuild } = require('../coach/analytics_store');
const { E1RM_FORMULA_VERSION } = require('../coach/e1rm');
const { pickBodyweightAsOf, weightEntryOfDoc } = require('../showcase/bodyweight');
const { canonicalJson } = require('../showcase/store');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const SQUAT = 'heeBViVINHO6tUScSd6y';
const CHIN = 'XM9026peNIu0R8qh7UqY';
const TZ = 'Pacific/Auckland';
const TODAY = cov.localDateKey(new Date(), TZ);
const ago = (days) => cov.addDaysKey(TODAY, -days);

const db = () => admin.firestore();
const user = (uid) => db().collection('users').doc(uid);
const stateRef = (uid) => db().collection('coachAnalytics').doc(uid);

let seq = 0;
const created = [];
const freshUid = () => {
  const uid = `coach_src_${Date.now()}_${(seq += 1)}`;
  created.push(uid);
  return uid;
};
test.afterEach(() => {
  coach.workoutHooks.afterRead = null;
  coach.workoutHooks.afterWeights = null;
});
test.after(async () => {
  for (const uid of created) {
    for (const ref of [user(uid), stateRef(uid), db().collection('users_public').doc(uid)]) {
      await db().recursiveDelete(ref);
    }
  }
});

const workout = (...rows) => ({
  exercises: rows.map(([exerciseId, ...sets]) => ({
    exerciseId, name: 'Lift', sets: sets.map(([weight, reps]) => ({ weight, reps })),
  })),
});

/** An athlete whose analytics are complete, on this release, from [workouts]. */
async function athlete(workouts, weights) {
  const uid = freshUid();
  await user(uid).set({ sex: 'M' });
  for (const [id, dateKey, kg] of weights || []) {
    await user(uid).collection('weights').doc(id).set({
      weight: kg, unit: 'kg', tod: 'am',
      timestamp: admin.firestore.Timestamp.fromMillis(Date.parse(`${dateKey}T00:00:00Z`)),
    });
  }
  await stateRef(uid).set({
    enabledBy: { coach_src: true },
    bootstrapStatus: 'complete',
    e1rmFormulaVersion: E1RM_FORMULA_VERSION,
    analyticsVersion: coach.ANALYTICS_VERSION,
  });
  for (const [dateKey, data] of Object.entries(workouts)) {
    await user(uid).collection('workouts').doc(dateKey).set(data);
    await trigger(uid, dateKey);
  }
  return uid;
}

/** coachAnalyticsOnWorkoutWrite, as Cloud Functions runs it. */
function trigger(uid, dateKey) {
  return coachModule.coachAnalyticsOnWorkoutWrite.run({
    params: { uid, workoutId: dateKey },
    data: { before: { exists: false, data: () => undefined }, after: { exists: false, data: () => undefined } },
  });
}

/** Pauses the FIRST run of the hook [name] until the returned release() is called. */
function pauseOnce(name) {
  let reached;
  let release;
  const atPause = new Promise((r) => { reached = r; });
  const released = new Promise((r) => { release = r; });
  let paused = false;
  coach.workoutHooks[name] = async () => {
    if (paused) return;
    paused = true;
    reached();
    await released;
  };
  return { atPause, release: () => release() };
}

/** The oracle: a clean bulk rebuild from what is stored now. */
async function oracle(uid) {
  const weights = (await user(uid).collection('weights').get()).docs.map(weightEntryOfDoc);
  const want = {};
  const put = (name, id, doc) => { want[`${name}/${id}`] = doc; };
  await bulkRebuild({
    async setDay(exerciseId, dateKey, day) { put('exerciseDays', `${exerciseId}_${dateKey}`, { exerciseId, dateKey, day }); },
    async setSummary(exerciseId, data) { put('exercises', exerciseId, data); },
    async setEvent(ev) { put('events', ev.id, ev); },
    async getBodyweightAsOfMany(keys) { return new Map(keys.map((d) => [d, pickBodyweightAsOf(weights, d)])); },
  }, (await user(uid).collection('workouts').get()).docs.map((d) => [d.id, d.data()]));
  return want;
}
async function stored(uid) {
  const have = {};
  for (const name of ['exerciseDays', 'exercises', 'events']) {
    for (const d of (await stateRef(uid).collection(name).get()).docs) {
      const { updatedAt, ...data } = d.data();
      void updatedAt;
      have[`${name}/${d.id}`] = data;
    }
  }
  return have;
}
async function matchesOracle(uid) {
  const [want, have] = [await oracle(uid), await stored(uid)];
  return canonicalJson(want) === canonicalJson(have);
}
async function assertOracle(uid, message) {
  const [want, have] = [await oracle(uid), await stored(uid)];
  assert.deepEqual(Object.keys(have).sort(), Object.keys(want).sort(), message);
  assert.equal(canonicalJson(have), canonicalJson(want), message);
}

/**
 * The interleaving: A reads [first], pauses; [then] commits and is processed
 * completely; A resumes. Returns A's outcome.
 */
async function interleave(uid, dateKey, hook, first, then) {
  if (first !== undefined) {
    if (first) await user(uid).collection('workouts').doc(dateKey).set(first);
    else await user(uid).collection('workouts').doc(dateKey).delete();
  }
  const pause = pauseOnce(hook);
  const a = trigger(uid, dateKey);
  await pause.atPause;
  await then();
  pause.release();
  await a;
}

test('T4.1: A reads v1, B saves and applies v2, A resumes: the analytics are v2 exactly', async () => {
  const uid = await athlete({ [ago(10)]: workout([BENCH, [100, 5]]) });
  const v2 = workout([BENCH, [105, 5]]);
  await interleave(uid, ago(2), 'afterRead', workout([BENCH, [140, 1]], [SQUAT, [150, 3]]), async () => {
    await user(uid).collection('workouts').doc(ago(2)).set(v2);
    await trigger(uid, ago(2));
  });
  await assertOracle(uid, 'no day or PB event that only v1 had');
  assert.equal((await stateRef(uid).collection('exerciseDays').doc(`${SQUAT}_${ago(2)}`).get()).exists, false);
});

test('T4.2: B deletes the workout instead: no coach day for the date, and its events go', async () => {
  const uid = await athlete({ [ago(10)]: workout([BENCH, [100, 5]]) });
  await interleave(uid, ago(2), 'afterRead', workout([BENCH, [140, 1]]), async () => {
    await user(uid).collection('workouts').doc(ago(2)).delete();
    await trigger(uid, ago(2));
  });
  await assertOracle(uid);
  const days = await stateRef(uid).collection('exerciseDays').where('dateKey', '==', ago(2)).get();
  assert.equal(days.size, 0, 'a deleted workout never comes back');
});

test('T4.3: an exercise removed from the workout by the later save is never put back', async () => {
  const uid = await athlete({ [ago(10)]: workout([BENCH, [100, 5]], [SQUAT, [120, 5]]) });
  await interleave(uid, ago(10), 'afterRead', undefined, async () => {
    await user(uid).collection('workouts').doc(ago(10)).set(workout([BENCH, [100, 5]]));
    await trigger(uid, ago(10));
  });
  await assertOracle(uid);
  assert.equal((await stateRef(uid).collection('exerciseDays').doc(`${SQUAT}_${ago(10)}`).get()).exists, false);
});

test('a weigh-in corrected while a bodyweight day is being applied: its total load is the corrected one', async () => {
  const uid = await athlete({ [ago(10)]: workout([BENCH, [100, 5]]) }, [['w1', ago(20), 80]]);
  await interleave(uid, ago(3), 'afterWeights', workout([CHIN, [10, 5]]), async () => {
    await user(uid).collection('weights').doc('w1').update({ weight: 95 });
    await coachModule.coachAnalyticsOnWeightWrite.run({
      params: { uid, weightId: 'w1' },
      data: {
        before: { exists: true, data: () => ({ weight: 80, unit: 'kg', tod: 'am',
          timestamp: admin.firestore.Timestamp.fromMillis(Date.parse(`${ago(20)}T00:00:00Z`)) }) },
        after: { exists: true, data: () => ({ weight: 95, unit: 'kg', tod: 'am',
          timestamp: admin.firestore.Timestamp.fromMillis(Date.parse(`${ago(20)}T00:00:00Z`)) }) },
      },
    });
  });
  await assertOracle(uid, 'scored at 95 kg, the weigh-in as it is stored');
});

test('two runs of the same release at once converge on the stored workout', async () => {
  const uid = await athlete({ [ago(10)]: workout([BENCH, [100, 5]]) });
  await user(uid).collection('workouts').doc(ago(1)).set(workout([BENCH, [120, 3]]));
  const pause = pauseOnce('afterRead');
  const a = trigger(uid, ago(1));
  await pause.atPause;
  await user(uid).collection('workouts').doc(ago(1)).set(workout([BENCH, [90, 8]]));
  const b = trigger(uid, ago(1));
  await b;
  pause.release();
  await a;
  await assertOracle(uid);
});

test('negative control: without the commit check, the same interleaving puts back v1', async () => {
  const uid = await athlete({ [ago(10)]: workout([BENCH, [100, 5]]) });
  const v1 = workout([BENCH, [140, 1]], [SQUAT, [150, 3]]);
  await user(uid).collection('workouts').doc(ago(2)).set(v1);
  let release;
  const released = new Promise((r) => { release = r; });
  let reached;
  const atPause = new Promise((r) => { reached = r; });
  // As the code before the correction: read, then apply with no source check.
  const old = coach.applyOrDefer(uid, [ago(2)], async () => {
    const snap = await user(uid).collection('workouts').doc(ago(2)).get();
    reached();
    await released;
    const store = coach.firestoreStore(uid, coach.mayApply);
    await applyWorkoutDay(store, ago(2), snap.exists ? snap.data() : null);
    await store.flush();
  });
  await atPause;
  await user(uid).collection('workouts').doc(ago(2)).set(workout([BENCH, [105, 5]]));
  await trigger(uid, ago(2));
  release();
  await old;
  assert.equal(await matchesOracle(uid), false, 'the oracle sees the stale write');
});

// ── Reports (CR04.c/draft) ──────────────────────────────────────────────────

const COACH = 'coach_src';
function nextCheckpoint() {
  for (let d = 1; ; d += 1) {
    const key = cov.addDaysKey(TODAY, d);
    const weekday = new Date(`${key}T00:00:00Z`).getUTCDay();
    if (weekday === 1 || weekday === 4) return key;
  }
}
const reportRef = (uid, key) => db().collection('coachCheckIns').doc(COACH).collection('reports').doc(`${uid}_${key}`);

test('a report composed before its analytics change is never created from that draft', async () => {
  const uid = await athlete({ [ago(3)]: workout([BENCH, [100, 5]]) });
  const key = nextCheckpoint();
  let composed = 0;
  coach.reportHooks.afterCompose = async (attempt) => {
    composed = attempt;
    if (attempt === 1) {
      // Newer code takes the analytics over after the draft was composed.
      await stateRef(uid).update({ analyticsVersion: coach.ANALYTICS_VERSION + 1 });
    }
  };
  try {
    await assert.rejects(() => coach.generateReport(COACH, uid, key, TZ), (err) => err.ownedByNewer === true);
  } finally {
    coach.reportHooks.afterCompose = null;
  }
  assert.equal(composed, 1);
  assert.equal((await reportRef(uid, key).get()).exists, false, 'the stale draft is never created');
});

test('a PB event added while a report is composed: the report is composed again, with it', async () => {
  const uid = await athlete({ [ago(3)]: workout([BENCH, [100, 5]]) });
  const key = nextCheckpoint();
  let attempts = 0;
  coach.reportHooks.afterCompose = async (attempt) => {
    attempts = attempt;
    if (attempt === 1) {
      await user(uid).collection('workouts').doc(ago(1)).set(workout([BENCH, [130, 5]]));
      await trigger(uid, ago(1));
    }
  };
  try {
    assert.equal(await coach.generateReport(COACH, uid, key, TZ), true);
  } finally {
    coach.reportHooks.afterCompose = null;
  }
  assert.equal(attempts, 2, 'the first draft was stale');
  const report = (await reportRef(uid, key).get()).data();
  const events = (await stateRef(uid).collection('events').where('dateKey', '>=', report.maxStartKey).get()).docs;
  assert.ok(events.some((e) => e.get('dateKey') === ago(1)));
  assert.ok(report.events.some((e) => e.dateKey === ago(1)), 'the new PB is in the draft');
});

test('AV5: an attendance-only deletion during composition cannot win create-only', async () => {
  const key = nextCheckpoint();
  const day = cov.addDaysKey(key, -1);
  const uid = await athlete({ [day]: workout([BENCH, [100, 5]]) });
  let attempts = 0;
  coach.reportHooks.afterCompose = async (attempt) => {
    attempts = attempt;
    if (attempt === 1) await user(uid).collection('workouts').doc(day).delete();
  };
  try {
    assert.equal(await coach.generateReport(COACH, uid, key, TZ), true);
    assert.equal(attempts, 2);
    const report = await reportRef(uid, key).get();
    assert.ok(!report.get('workoutDates').includes(day));
    await user(uid).collection('workouts').doc(day).set(workout([BENCH, [100, 5]]));
    assert.equal(await coach.generateReport(COACH, uid, key, TZ), false);
    assert.ok((await reportRef(uid, key).get()).updateTime.isEqual(report.updateTime));
  } finally {
    coach.reportHooks.afterCompose = null;
  }
});
