'use strict';

// R4 (CR05.a/enumeration, CR05.a/finality): the protected copy lists the
// months at the same read time as everything else, and labels each closed
// month by what its reference can be:
//   final-records  finalised by its closer: compared with, and repaired from,
//                  its closing records and everyone's current choice;
//   legacy         closed before the closer's first month: the copy;
//   provisional    closing, unprovable, or never closed: never judged or
//                  repaired.
// The 1.7.61 backdate is the real 1.7.61 code, from git (helpers/releases.js).
//
//   npm run test:emulator   (needs the full git history)

const test = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'run through `npm run test:emulator`');
const PROJECT = process.env.GCLOUD_PROJECT || 'rules-test';
if (!admin.apps.length) admin.initializeApp({ projectId: PROJECT });

const { activateScoring } = require('./helpers/activation');
const { removeReleases, runAs } = require('./helpers/releases');
const guard = require('../leaderboard/board_formula');
const closing = require('../leaderboard/closing');
const closer = require('../leaderboard/closer');
const baselines = require('../leaderboard/archive_baseline');
const lb = require('../leaderboard/firestore_store');
const showcase = require('../showcase/firestore_store');
const { LEADERBOARD_FORMULA_VERSION: MINE } = require('../leaderboard/reducer');

const db = () => admin.firestore();
const M = '2031-01';
const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const nz = (local) => Date.parse(`${local}+13:00`);
const IN_MONTH = nz('2031-01-20T12:00:00');
const AFTER_NOON = nz('2031-02-01T12:01:00');
const LATER = nz('2031-02-10T10:00:00');

const realNow = guard.clock.now;
const realTiming = { ...closer.timing };
const at = (ms) => {
  guard.clock.now = () => ms;
};
test.afterEach(() => {
  guard.clock.now = realNow;
  Object.assign(closer.timing, realTiming);
});
test.after(() => removeReleases());

async function reset() {
  const clear = () => fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  let res = await clear();
  for (let attempt = 1; res.status === 409 && attempt < 60; attempt += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    res = await clear();
  }
  assert.equal(res.status, 200);
  await activateScoring();
}
async function retrying(fn) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!/Transaction is invalid or closed|lock timeout|ABORTED|contention/i.test(String(err && err.message))
        || attempt >= 6) throw err;
    }
  }
}
async function serverInstant() {
  const t = (await db().collection('zz').limit(1).get()).readTime;
  await new Promise((r) => setTimeout(r, 30));
  return t.toMillis() + 1;
}
const workout = (kg, reps) => ({ exercises: [{ exerciseId: BENCH, name: 'x', sets: [{ weight: kg, reps }] }] });
async function logWorkout(uid, dateKey, data) {
  await db().doc(`users/${uid}/workouts/${dateKey}`).set(data);
  await processWorkout(uid, dateKey);
}
async function processWorkout(uid, dateKey) {
  const snap = await db().doc(`users/${uid}/workouts/${dateKey}`).get();
  const data = snap.exists ? snap.data() : null;
  const v2 = await retrying(() => showcase.applyWorkoutDayV2Transactionally(uid, dateKey, data));
  if (v2.changed && v2.path !== 'queued') await retrying(() => lb.applyForWorkout(uid, dateKey));
  await retrying(() => showcase.runRebuildFor(uid));
}
const bare = (doc) => {
  const copy = Object.assign({}, doc);
  delete copy.updatedAt;
  return copy;
};
const entries = async (p) => Object.fromEntries((await guard.boardRef(p).collection('entries').get()).docs
  .map((d) => [d.id, bare(d.data())]));

test('T5.1: the copy lists exactly the months that existed at its read time, boards without a document included', async () => {
  await reset();
  at(nz('2031-03-10T10:00:00'));
  // Two closed months that exist only as entries, with no board document.
  await db().doc('leaderboards/2030-11/entries/amy').set({ uid: 'amy', totalPointsUnits: 5, formulaVersion: MINE });
  await db().doc('leaderboardsAge/2030-12/entries/amy').set({ uid: 'amy', ageComplete: false });
  await db().doc('users/amy').set({});
  // Something else's entries are never taken for a board.
  await db().doc('other/2030-10/entries/x').set({ v: 1 });
  let changed = false;
  const copy = await baselines.capture({
    nowMs: guard.clock.now(),
    during: async (attempt, read, step) => {
      if (step !== 'listed' || changed) return;
      changed = true;
      // After the read time: one board appears, another goes.
      await db().doc('leaderboards/2030-09/entries/bea').set({ uid: 'bea', totalPointsUnits: 7, formulaVersion: MINE });
      await db().doc('leaderboards/2030-11/entries/amy').delete();
    },
  });
  assert.equal(changed, true);
  assert.deepEqual(Object.keys(copy.months).sort(), ['2030-11', '2030-12'], 'exactly the T0 membership');
  assert.deepEqual(Object.keys(copy.months['2030-11'].entries), ['amy'], 'as it was at T0');
  assert.deepEqual(copy.classes, { '2030-11': 'legacy', '2030-12': 'legacy' });
});

/** Month M, closed by its closer up to [stop] ('end' | 'close' | 'final'). */
async function closedMonth(stop) {
  await reset();
  at(IN_MONTH);
  for (const uid of ['amy', 'bea']) {
    await db().doc(`users/${uid}`).set({ sex: 'M', dob: '1980-01-01' });
    await db().doc(`users_public/${uid}`).set({ username: uid });
    await db().doc(`users/${uid}/weights/w`).set({ weight: 80, unit: 'kg', tod: 'am',
      timestamp: admin.firestore.Timestamp.fromMillis(Date.parse('2030-12-01T00:00:00Z')) });
  }
  await logWorkout('amy', `${M}-05`, workout(100, 5));
  await logWorkout('bea', `${M}-06`, workout(90, 5));
  const E = await serverInstant();
  // An earned edit, saved just before noon. Its trigger is late.
  await db().doc(`users/amy/workouts/${M}-05`).set(workout(110, 5));
  const C = await serverInstant();
  closer.timing.endOf = () => E;
  closer.timing.closeOf = () => C;
  at(AFTER_NOON);
  await closer.start(M);
  await closer.acquireLease(M, 'test');
  for (const phase of stop === 'end' ? ['end'] : ['end', 'close']) {
    for (;;) {
      const r = await closer.capturePage(M, phase, 'test');
      assert.ok(!r.stopped, JSON.stringify(r));
      if (r.complete) break;
    }
  }
  if (stop === 'final') await closer.finalise(M);
}

test('T5.2: a month still closing is provisional: never judged, never repaired from the copy', async () => {
  await closedMonth('end');
  at(AFTER_NOON);
  const copy = await baselines.capture({ nowMs: AFTER_NOON });
  assert.equal(copy.classes[M], 'provisional');
  assert.deepEqual([copy.latestClosed, copy.latestClass], [M, 'provisional']);
  const [r] = (await baselines.compare(copy)).filter((x) => x.periodKey === M);
  assert.equal(r.provisional, true);
  await assert.rejects(() => baselines.restoreMonth(copy, M, { nowMs: AFTER_NOON }), /provisional: it is never repaired/);
});

test('T5.2: once final from its records, a 1.7.61 backdate is DIFFERENT and repaired; an earned pre-noon edit is kept', async () => {
  await closedMonth('end');
  at(AFTER_NOON);
  // The copy taken at 12:01, while the month is still closing.
  const copy = await baselines.capture({ nowMs: AFTER_NOON });
  assert.equal(copy.classes[M], 'provisional');
  // The closer finishes. The earned edit is in the records.
  for (;;) {
    const r = await closer.capturePage(M, 'close', 'test');
    if (r.complete) break;
  }
  await closer.finalise(M);
  const final = await entries(M);
  const amy = (await closing.closingRef('amy', M).get()).data();
  assert.ok(Object.values(amy.days).length === 1);
  // Its trigger arrives late: nothing changes.
  await processWorkout('amy', `${M}-05`);
  assert.deepEqual(await entries(M), final);
  // A real 1.7.61 function rescoring the closed month after a save at 12:10.
  at(LATER);
  // Bea is not built on 1.7.61's formula, so its trigger queues her rebuild,
  // and its worker rescores every month she has, the closed one included.
  runAs('OLD', 'workout', 'bea', `${M}-07`, JSON.stringify(workout(200, 5)));
  runAs('OLD', 'worker', 'bea');
  const damaged = await entries(M);
  assert.notDeepEqual(damaged.bea, final.bea, '1.7.61 changed the closed month');
  assert.deepEqual(damaged.amy, final.amy);

  // A later capture replaces the provisional label: the month is compared with its records.
  const [r] = (await baselines.compare(copy)).filter((x) => x.periodKey === M);
  assert.equal(r.cls, 'final-records');
  assert.deepEqual(r.differences.map((d) => [d.what, d.uid]), [['entry', 'bea']]);
  // Repaired twice: the backdate goes, the earned edit stays.
  for (let i = 0; i < 2; i += 1) await baselines.restoreMonth(copy, M, { nowMs: LATER });
  assert.deepEqual(await entries(M), final);
  const [again] = (await baselines.compare(copy)).filter((x) => x.periodKey === M);
  assert.deepEqual(again.differences, []);
  // And a copy made now has it as final-records, so the transition may go on.
  const now = await baselines.capture({ nowMs: LATER });
  assert.deepEqual([now.latestClosed, now.latestClass], [M, 'final-records']);
});

test('AV4: an award-only holder and a status-only unresolved preceding month survive enumeration', async () => {
  await reset();
  at(nz('2031-03-10T10:00:00'));
  const awards = db().doc('leaderboardMedals/2030-10');
  const user = db().doc('users/medalOnly');
  await user.set({ leaderboardVisible: true });
  await awards.set({ formulaVersion: MINE, categories: { horizontalPress: [{ uid: 'medalOnly' }] } });
  await closer.docRef('2031-02').set({ status: 'unprovable' });
  const copy = await baselines.capture();
  assert.deepEqual([copy.latestClosed, copy.latestClass], ['2031-02', 'provisional']);
  assert.ok(copy.months['2030-10'].medals);
  assert.ok(copy.accounts.medalOnly);
  await user.update({ leaderboardVisible: false });
  const row = (await baselines.compare(copy)).find(r => r.periodKey === '2030-10');
  assert.deepEqual(row.removed, ['medalOnly']);
  assert.equal(row.unsure, true);
  await assert.rejects(() => baselines.restoreMonth(copy, '2030-10'), /decide the medals/);
});
