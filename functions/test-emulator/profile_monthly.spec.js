'use strict';

// PRODUCTION-ADAPTER tests for the profile's THIS MONTH snapshot
// (users_showcase_monthly/{uid}) against the Firestore emulator
// (project rules-test — never production): where it is written and where it
// never is, its transaction with the leaderboard entry, hidden and excluded
// athletes, the month roll-forward query, recovery and the backfill.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

const { activateScoring } = require('./helpers/activation');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const SQUAT = 'heeBViVINHO6tUScSd6y';
const CHIN = 'XM9026peNIu0R8qh7UqY';
const SCHEMA = 'profileMonthlyV1';
const PERFORMANCE = ['e1rm', 'bodyweightKg', 'bodyweightDateKey', 'loadBasis', 'addedKg', 'totalKg'];

let showcase;
let lb;
let backfill;
let EXCLUDED;
let MONTH; // the real current month: the triggers use the real clock
let NEXT;

test.before(async () => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'run through `npm run test:emulator`');
  if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'rules-test' });
  showcase = require('../showcase/firestore_store');
  lb = require('../leaderboard/firestore_store');
  backfill = require('../scripts/backfill_profile_monthly');
  EXCLUDED = require('../leaderboard/eligibility').EXCLUDED_LEADERBOARD_UIDS;
  MONTH = lb.currentPeriodKey();
  NEXT = require('../leaderboard/monthly_performance').nextPeriodKey(MONTH);
  await activateScoring();
});

const db = () => admin.firestore();
const userRef = (uid) => db().collection('users').doc(uid);
const workout = (...rows) => ({ exercises: rows.map(([exerciseId, ...sets]) => ({ exerciseId, name: 'x', sets })) });
const bench = (weight) => workout([BENCH, { weight, reps: 1 }]);
/** Noon UTC on the 15th of [period]: that month on the Auckland calendar. */
const during = (period) => Date.parse(`${period}-15T00:00:00.000Z`);

let seq = 0;
const created = new Set();

async function wipe(uid) {
  await db().recursiveDelete(userRef(uid));
  for (const col of ['users_public', 'users_showcase', 'users_showcase_monthly']) await db().collection(col).doc(uid).delete();
  for (const p of [MONTH, NEXT, 'all_time']) await lb.entryRef(p, uid).delete();
  await lb.queueRef(uid).delete();
  await showcase.jobRef(uid).delete();
}

test.after(async () => {
  for (const uid of created) await wipe(uid);
});

/** An athlete with a weigh-in well before the current month. */
async function makeAthlete(extra, fixedUid) {
  const uid = fixedUid || `monthly_${Date.now()}_${(seq += 1)}`;
  created.add(uid);
  await wipe(uid);
  await userRef(uid).set(Object.assign({ sex: 'M' }, extra || {}));
  await db().collection('users_public').doc(uid).set({ username: uid });
  await userRef(uid).collection('weights')
    .add({ weight: 80, unit: 'kg', tod: 'am', timestamp: admin.firestore.Timestamp.fromMillis(Date.UTC(2020, 0, 1)) });
  return uid;
}

/** What showcaseOnWorkoutWrite and the rebuild worker do for one write. */
async function log(uid, dateKey, data) {
  const ref = userRef(uid).collection('workouts').doc(dateKey);
  if (data) await ref.set(data);
  else await ref.delete();
  await showcase.applyWorkoutDayTransactionally(uid, dateKey, data);
  const v2 = await showcase.applyWorkoutDayV2Transactionally(uid, dateKey, data);
  if (v2.changed && v2.path !== 'queued') await lb.applyForWorkout(uid, dateKey);
  await showcase.runRebuildFor(uid);
}

const showcaseDoc = async (uid) => (await showcase.showcaseRef(uid).get()).data();
const snapshot = async (uid) => (await lb.monthlyRef(uid).get()).data();
const entry = async (p, uid) => (await lb.entryRef(p, uid).get()).data();

async function assertMatchesEntry(uid, p) {
  const month = (await snapshot(uid)).months[p];
  const e = await entry(p, uid);
  assert.equal(backfill.entryProblem(month, e, true), null);
  return month;
}

/** Strips the winner details from the stored days, as before this feature. */
async function makeLegacy(uid) {
  const days = await lb.daysCol(uid).get();
  for (const d of days.docs) {
    const data = d.data();
    for (const c of Object.values(data.categories)) for (const f of PERFORMANCE) delete c[f];
    await d.ref.set(data);
  }
  await lb.monthlyRef(uid).delete();
}

test('published in its own document, equal to the entry, and nowhere public', async () => {
  const uid = await makeAthlete();
  await log(uid, `${MONTH}-02`, workout([BENCH, { weight: 100, reps: 3 }], [CHIN, { weight: 20, reps: 3, setIndex: 0 }]));
  await log(uid, `${MONTH}-04`, workout([SQUAT, { weight: 150, reps: 2 }]));
  await log(uid, `${NEXT}-01`, bench(90)); // a device ahead of New Zealand

  assert.deepEqual(Object.keys((await snapshot(uid)).months).sort(), [MONTH, NEXT]);
  assert.deepEqual(Object.keys(await showcaseDoc(uid)).sort(), ['profileShowcaseV1', 'profileShowcaseV2'],
    'the lifetime document holds only the lifetime snapshots');
  const month = await assertMatchesEntry(uid, MONTH);
  assert.equal(month.status, 'ready');
  assert.deepEqual(month.categories.verticalPull.history.map((r) => [r.addedKg, r.totalKg, r.bodyweightKg]), [[20, 100, 80]]);
  await assertMatchesEntry(uid, NEXT);

  // The transition mirror still carries the lifetime snapshots — and only them.
  const pub = (await db().collection('users_public').doc(uid).get()).data();
  assert.ok(pub.profileShowcaseV2, 'the mirror is on');
  assert.ok(!JSON.stringify(pub).includes(SCHEMA));
  const e = JSON.stringify(await entry(MONTH, uid));
  for (const f of [...PERFORMANCE, 'setKey', 'fingerprint']) assert.ok(!e.includes(`"${f}"`), f);
});

test('edits and deletes replace rows; replays leave the document untouched', async () => {
  const uid = await makeAthlete();
  await log(uid, `${MONTH}-02`, bench(100));
  await log(uid, `${MONTH}-03`, bench(105));
  await log(uid, `${MONTH}-02`, bench(60));
  assert.deepEqual((await assertMatchesEntry(uid, MONTH)).categories.horizontalPress.history.map((r) => r.weight), [105, 60]);

  const before = (await lb.monthlyRef(uid).get()).updateTime;
  await lb.applyForWorkout(uid, `${MONTH}-02`);
  await lb.applyForRange(uid, { sinceDateKey: '' });
  assert.ok((await lb.monthlyRef(uid).get()).updateTime.isEqual(before), 'no redundant write');

  await log(uid, `${MONTH}-03`, null);
  await log(uid, `${MONTH}-02`, null);
  const empty = (await snapshot(uid)).months[MONTH];
  assert.deepEqual([empty.status, empty.totalPointsUnits], ['ready', 0]);
  assert.equal(await entry(MONTH, uid), undefined);
});

test('concurrent changes — lifetime and monthly — all survive', async () => {
  const uid = await makeAthlete();
  await log(uid, `${MONTH}-01`, bench(80));
  const days = { [`${MONTH}-05`]: bench(100), [`${MONTH}-06`]: workout([SQUAT, { weight: 140, reps: 1 }]), [`${MONTH}-07`]: bench(101) };
  for (const [d, w] of Object.entries(days)) await userRef(uid).collection('workouts').doc(d).set(w);
  // Whole trigger bodies in parallel. Each step is retried as the trigger
  // (retry: true) retries it: under this load the emulator occasionally ends
  // a transaction with "invalid or closed", with or without this snapshot.
  const step = async (fn) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fn();
      } catch (err) {
        if (attempt === 4 || !/Transaction is invalid or closed/.test(err.message)) throw err;
      }
    }
  };
  await Promise.all(Object.entries(days).map(async ([d, w]) => {
    await step(() => showcase.applyWorkoutDayTransactionally(uid, d, w));
    await step(() => showcase.applyWorkoutDayV2Transactionally(uid, d, w));
    await step(() => lb.applyForWorkout(uid, d));
  }));
  const month = await assertMatchesEntry(uid, MONTH);
  assert.deepEqual(month.categories.horizontalPress.history.map((r) => r.weight), [101, 100, 80]);
  assert.equal(month.categories.squatPattern.history.length, 1);
  const doc = await showcaseDoc(uid);
  assert.equal(doc.profileShowcaseV1.lifts.bench.heaviest.weight, 101);
  assert.equal(doc.profileShowcaseV2.categories.squatPattern.exercises[SQUAT].heaviest.weight, 140);
});

test('opting out of leaderboards keeps the monthly profile, off every board', async () => {
  const uid = await makeAthlete();
  await log(uid, `${MONTH}-02`, bench(100));
  const before = await snapshot(uid);
  await userRef(uid).update({ leaderboardVisible: false });
  // Work that was still queued must not be lost with the withdrawal.
  await lb.enqueueRecalc(uid, { dateKeys: [`${MONTH}-02`] }, 'test');
  await lb.withdrawUser(uid, undefined, { skipPublish: true });
  assert.equal((await lb.queueRef(uid).get()).exists, false);
  assert.equal((await showcase.jobRef(uid).get()).data().status, 'queued');
  await showcase.runRebuildFor(uid);
  assert.deepEqual((await snapshot(uid)).months, before.months);

  await log(uid, `${MONTH}-03`, bench(110));
  assert.equal((await snapshot(uid)).months[MONTH].categories.horizontalPress.history.length, 2);
  for (const p of [MONTH, 'all_time']) assert.equal(await entry(p, uid), undefined, p);
});

test('an excluded account keeps a monthly profile, and a failed update recovers without the board queue', async () => {
  const uid = await makeAthlete({}, EXCLUDED[0]);
  await log(uid, `${MONTH}-02`, bench(100));
  assert.ok((await snapshot(uid)).months[MONTH].totalPointsUnits > 0);
  assert.equal(await entry(MONTH, uid), undefined);

  await assert.rejects(lb.applyOrEnqueue(uid, { dateKeys: { filter: () => { throw new Error('boom'); } } }, 'test'), /boom/);
  assert.equal((await lb.queueRef(uid).get()).exists, false);
  assert.equal((await showcase.jobRef(uid).get()).data().status, 'queued');
  assert.equal((await showcase.runRebuildFor(uid)).job.status, 'done');
});

test('publishing never touches the lifetime showcase document, nor creates it', async () => {
  const uid = await makeAthlete();
  await log(uid, `${MONTH}-02`, bench(100));
  const publish = async () => {
    await lb.monthlyRef(uid).delete();
    await lb.applyForWorkout(uid, `${MONTH}-02`);
    assert.ok((await snapshot(uid)).months[MONTH].totalPointsUnits > 0);
  };
  const before = (await showcase.showcaseRef(uid).get()).updateTime;
  await publish();
  assert.ok((await showcase.showcaseRef(uid).get()).updateTime.isEqual(before));
  // Installed apps treat an existing document as the whole showcase, so
  // creating one would hide an unmigrated athlete's lifetime records.
  await showcase.showcaseRef(uid).delete();
  await publish();
  assert.equal((await showcase.showcaseRef(uid).get()).exists, false);
});

test('the daily roll-forward moves old snapshots on, in pages, and then matches nothing', async () => {
  const uids = [];
  for (let i = 0; i < 3; i += 1) {
    const uid = await makeAthlete();
    await log(uid, `${MONTH}-20`, bench(100 + i));
    uids.push(uid);
  }
  await log(uids[0], `${NEXT}-01`, bench(120));
  const at = during(NEXT);
  const first = await lb.rollMonthlySnapshots(at, 500, 2);
  assert.ok(first.rolled >= 3);
  assert.deepEqual(first.failures, []);
  for (const uid of uids) {
    const s = await snapshot(uid);
    assert.equal(s.currentPeriodKey, NEXT);
    assert.equal(MONTH in s.months, false, 'the finished month is dropped');
  }
  assert.ok((await assertMatchesEntry(uids[0], NEXT)).totalPointsUnits > 0);
  assert.equal((await snapshot(uids[1])).months[NEXT].totalPointsUnits, 0);
  assert.deepEqual(await lb.rollMonthlySnapshots(at, 500, 2), { rolled: 0, failures: [] });
});

test('backfill: dry run writes nothing; apply completes legacy days with unchanged scores; verify is clean', async () => {
  const uid = await makeAthlete();
  await log(uid, `${MONTH}-02`, workout([BENCH, { weight: 100, reps: 3 }], [CHIN, { weight: 20, reps: 3, setIndex: 0 }]));
  await log(uid, `${MONTH}-04`, bench(110));
  const expected = (await snapshot(uid)).months;
  const entryBefore = await entry(MONTH, uid);
  await makeLegacy(uid);
  const quiet = () => {};
  const run = (o) => backfill.run(Object.assign({ projectId: 'rules-test', uid }, o), quiet);

  assert.deepEqual((await run({})).counts, { athletes: 1, set: 1 });
  assert.equal(await snapshot(uid), undefined, 'dry run wrote nothing');
  assert.equal((await run({ verify: true })).counts.problem, 1);

  assert.deepEqual(await run({ apply: true }), { counts: { athletes: 1, set: 1 }, problems: [] });
  assert.deepEqual((await snapshot(uid)).months, expected);
  const entryAfter = await entry(MONTH, uid);
  delete entryBefore.updatedAt;
  delete entryAfter.updatedAt;
  assert.deepEqual(entryAfter, entryBefore);

  assert.deepEqual((await run({ apply: true })).counts, { athletes: 1, unchanged: 1 });
  assert.deepEqual(await run({ verify: true }), { counts: { athletes: 1, ok: 1 }, problems: [] });
});

test('backfill: never changes a score, mixes formulas, or runs beside a rebuild', async () => {
  const uid = await makeAthlete();
  await log(uid, `${MONTH}-02`, bench(100));
  const run = (o) => backfill.run(Object.assign({ projectId: 'rules-test', uid, apply: true }, o), () => {});

  // A day whose stored points no longer match its contributions.
  await makeLegacy(uid);
  const ref = lb.daysCol(uid).doc(`${MONTH}-02`);
  const day = (await ref.get()).data();
  day.categories.horizontalPress.pointsUnits += 1;
  day.totalPointsUnits += 1;
  await ref.set(day);
  const drift = await run();
  assert.equal(drift.counts.drift, 1);
  assert.match(drift.problems[0], /horizontalPress/);
  assert.equal(await snapshot(uid), undefined);
  assert.equal((await ref.get()).data().totalPointsUnits, day.totalPointsUnits, 'left as it was');

  await lb.stateRef(uid).set({ formulaVersion: 'lb2-agg2-re3-e1rm1' });
  assert.equal((await run()).counts['needs-rebuild'], 1);
  assert.notEqual(((await showcase.jobRef(uid).get()).data() || {}).status, 'queued', 'no rebuild was started');

  await showcase.requestRebuildFor(uid, { mode: 'full', reason: 'test' });
  assert.equal((await run()).counts['job-active'], 1);
  // The rebuild itself publishes the snapshot.
  assert.equal((await showcase.runRebuildFor(uid)).job.status, 'done');
  await assertMatchesEntry(uid, MONTH);
});
