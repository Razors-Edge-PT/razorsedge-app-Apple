'use strict';

// CR04.a: delivered events never decide what private training is. The real
// showcaseOnWorkoutWrite handler gets events in any order, any number of times,
// and the stored workout is changed only by the "app", never by delivery:
//
//   save A (80 kg), save B (120 kg)       nothing delivered yet
//   deliver B, deliver A, deliver A        a delayed and a duplicate old event
//   delete the workout, deliver deletion
//   deliver A again                        an old event after the deletion
//
// V1, V2, rePointDays, the monthly profile, the current board and All Time
// must all follow the latest committed workout, and the deletion must hold.
// On 66ebe0d0 the delayed event put 80 kg back, and the late one after the
// deletion brought the workout back.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BENCH, LIVE, db, showcase, lb, reset, retrying, workout, athlete, total, dayTotal,
} = require('./helpers/world');
const { checkV1, checkV2 } = require('../showcase/replay_check');

const realNow = require('../leaderboard/board_formula').clock.now;
test.after(async () => {
  require('../leaderboard/board_formula').clock.now = realNow;
  await reset();
});

/** A Firestore event side, as the trigger gets it. */
const side = (data, updateTime) => ({
  exists: data !== null,
  data: () => (data === null ? undefined : JSON.parse(JSON.stringify(data))),
  updateTime,
});

/**
 * Runs the deployed handler for one delivery, exactly as Cloud Functions
 * would. The stored workout is not touched. Contention retries, as production.
 */
async function deliver(uid, dateKey, before, after, time) {
  const event = {
    params: { uid, workoutId: dateKey },
    data: { before: side(before, time), after: side(after, time) },
    time: new Date(time ? time.toMillis() : Date.now()).toISOString(),
  };
  await retrying(() => showcase.showcaseOnWorkoutWrite.run(event));
}

/** What the rest of the system does after a delivery: worker and All Time. */
async function settle(uid) {
  await retrying(() => showcase.runRebuildFor(uid));
  await retrying(() => lb.refreshAllTimeForUser(uid, 'test'));
}

async function snapshot(uid, dateKey) {
  const v1Days = (await showcase.daysCol(uid).get()).docs
    .filter((d) => d.id.endsWith(dateKey)).map((d) => d.data().bestE1rm && d.data().bestE1rm.weight);
  const v2Days = (await showcase.daysV2Col(uid).get()).docs
    .filter((d) => d.id.endsWith(dateKey)).map((d) => d.data().bestE1rm && d.data().bestE1rm.weight);
  const day = await lb.daysCol(uid).doc(dateKey).get();
  const monthly = (await db().doc(`users_showcase_monthly/${uid}`).get()).data();
  return {
    v1: v1Days,
    v2: v2Days,
    dayScore: day.exists ? day.get('totalPointsUnits') : null,
    board: await total(LIVE, uid),
    allTime: await total('all_time', uid),
    monthlyHasDate: JSON.stringify(monthly || {}).includes(dateKey),
  };
}

test('every delivery order converges on the latest committed workout, and a deletion holds', async () => {
  await reset();
  await athlete('amy', 100);
  const uid = 'amy';
  const dateKey = `${LIVE}-12`;
  const ref = db().doc(`users/${uid}/workouts/${dateKey}`);
  const A = workout([BENCH, 80, 5]);
  const B = workout([BENCH, 120, 5]);

  // The app saves A, then B. Nothing has been delivered yet.
  const tA = (await ref.set(A)).writeTime;
  const tB = (await ref.set(B)).writeTime;

  await deliver(uid, dateKey, A, B, tB);
  await settle(uid);
  const latest = await snapshot(uid, dateKey);
  assert.deepEqual([latest.v1, latest.v2], [[120], [120]], 'B is scored');
  assert.ok(latest.dayScore > 0);

  // A delayed delivery of A, then a duplicate of it. The workout is B.
  await deliver(uid, dateKey, null, A, tA);
  await deliver(uid, dateKey, null, A, tA);
  await settle(uid);
  assert.deepEqual(await snapshot(uid, dateKey), latest, 'a delayed or duplicate event changes nothing');

  // The app deletes it, and the deletion is delivered.
  const tDelete = (await ref.delete()).writeTime;
  await deliver(uid, dateKey, B, null, tDelete);
  await settle(uid);
  const deleted = await snapshot(uid, dateKey);
  assert.deepEqual([deleted.v1, deleted.v2, deleted.dayScore, deleted.monthlyHasDate],
    [[], [], null, false], 'the deletion removes it everywhere');

  // An old event after the deletion, twice. It must not come back.
  await deliver(uid, dateKey, null, A, tA);
  await deliver(uid, dateKey, A, B, tB);
  await settle(uid);
  assert.deepEqual(await snapshot(uid, dateKey), deleted, 'a deleted workout never comes back');

  // Everything agrees with a fresh replay of the stored workouts.
  const v1 = await checkV1(uid);
  const v2 = await checkV2(uid, { nowMs: Date.now() });
  assert.deepEqual(v1.problems, [], 'V1 matches the workouts');
  assert.deepEqual(v2.problems, [], 'V2, day scores and monthly profile match the workouts');
  assert.equal(await total(LIVE, uid), await dayTotal(uid, LIVE), 'the board equals the day scores');
});
