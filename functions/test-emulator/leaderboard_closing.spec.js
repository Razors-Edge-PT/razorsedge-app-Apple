'use strict';

// CR02.a and CR02.b: a competition closes by when each change was SAVED, at
// noon on the New Zealand clock on the 1st (docs/e1rm/LIFECYCLE.md).
//
//   * A change saved just before noon counts, even if its trigger arrives
//     after noon, before or after later changes.
//   * Nothing saved at or after noon ever counts for that month: not through
//     a trigger, a rebuild, an interrupted switch, a retry, or after a lapse.
//   * Personal data and All Time still follow every change.
//   * Each transaction attempt decides with the time it runs at.
//
// The real showcaseOnWorkoutWrite handler gets real events. Saves are given
// the instant they model through board_formula.clock.commitMs, so "saved at
// 11:59" and "delivered at 12:01" can both be true.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BENCH, SQUAT, LIVE, NEXT, NEW, admin, db, showcase, lb, cutover, guard, nextPeriodKey,
  reset, approveAll, retrying, workout, athlete, entriesOf, makeOld, publicMonth, total,
} = require('./helpers/world');
const reducer = require('../leaderboard/reducer');
const { summarizeWorkoutDayV2 } = require('../showcase/reducer_v2');
const { scoringSexOf } = require('../showcase/re_points');
const { checkV2 } = require('../showcase/replay_check');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/** Noon on the New Zealand clock on the 1st after [periodKey], worked out here. */
function deadline(periodKey) {
  const first = `${nextPeriodKey(periodKey)}-01`;
  const clockIn = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Pacific/Auckland', dateStyle: 'short', timeStyle: 'medium',
  });
  return [0, 1].map((h) => Date.parse(`${first}T00:00:00Z`) - h * 60 * MINUTE)
    .find((at) => clockIn.format(at) === `${first} 12:00:00`);
}
const C = deadline(LIVE);

const realNow = guard.clock.now;
const realCommitMs = guard.clock.commitMs;
/** Real commit time (ms) → the instant the test says it was saved at. */
const savedAt = new Map();
test.beforeEach(() => {
  guard.clock.now = realNow;
  savedAt.clear();
  guard.clock.commitMs = (ts) => {
    const real = typeof ts === 'number' ? ts : ts.toMillis();
    return savedAt.has(real) ? savedAt.get(real) : real;
  };
});
test.after(async () => {
  guard.clock.now = realNow;
  guard.clock.commitMs = realCommitMs;
  await reset();
});

const at = (ms) => {
  guard.clock.now = () => ms;
};

/** The app saves (or deletes) a workout at [ms]. Nothing is delivered. */
async function save(uid, dateKey, data, ms) {
  at(ms);
  const ref = db().doc(`users/${uid}/workouts/${dateKey}`);
  const before = await ref.get();
  const result = data ? await ref.set(data) : await ref.delete();
  savedAt.set(result.writeTime.toMillis(), ms);
  return {
    uid,
    dateKey,
    timeMs: ms,
    before: before.exists ? { data: before.data(), updateTime: before.updateTime } : null,
    after: data ? { data, updateTime: result.writeTime } : null,
  };
}

/** Delivers [change] to the deployed handler, as Cloud Functions would, at [ms]. */
async function deliver(change, ms) {
  at(ms);
  const side = (s) => (s
    ? { exists: true, data: () => JSON.parse(JSON.stringify(s.data)), updateTime: s.updateTime }
    : { exists: false, data: () => undefined });
  const event = {
    params: { uid: change.uid, workoutId: change.dateKey },
    data: { before: side(change.before), after: side(change.after) },
    time: new Date(change.timeMs).toISOString(),
  };
  await retrying(() => showcase.showcaseOnWorkoutWrite.run(event));
  await retrying(() => showcase.runRebuildFor(change.uid));
  await retrying(() => lb.refreshAllTimeForUser(change.uid, 'test'));
}

const BW = { weightKg: 90, dateKey: '2024-01-01' };
/** The entry [days] (dateKey → workout) give, worked out independently. */
function expectedEntry(uid, days) {
  const sex = scoringSexOf('M');
  const scores = Object.entries(days).map(([d, data]) =>
    reducer.scoreDay(d, Object.values(summarizeWorkoutDayV2(d, data, { bodyweight: BW, sex })), BW, sex))
    .filter(Boolean);
  return reducer.monthEntryFromDays(uid, LIVE, scores, { username: uid });
}
const first = (kg) => workout([BENCH, kg, 5], [SQUAT, kg + 40, 3]);

/** Three athletes, approved for GoodLift; every board but [unswitched] switched. */
async function approvedWorld(unswitched) {
  await reset();
  for (const [uid, kg] of [['amy', 100], ['bea', 90], ['cat', 80]]) await athlete(uid, kg);
  await makeOld([LIVE, 'all_time']);
  const approved = await approveAll();
  for (const p of approved.approval.periods.filter((x) => x !== unswitched)) {
    await cutover.switchBoard(p);
    await cutover.settleBoard(p);
  }
  return approved.approval;
}

async function assertBoardIs(expected) {
  const entries = await entriesOf(LIVE);
  assert.deepEqual([...entries.keys()].sort(), Object.keys(expected).sort(), 'exactly these athletes');
  for (const [uid, e] of Object.entries(expected)) {
    const have = entries.get(uid);
    assert.equal(have.formulaVersion, NEW(), uid);
    assert.equal(have.totalPointsUnits, e.totalPointsUnits, `${uid}: the pre-close total`);
    assert.deepEqual(have.categoryTotalsUnits, e.categoryTotalsUnits, `${uid}: the pre-close categories`);
  }
}

test('an interrupted switch uses exactly what was saved before noon, whenever it arrives', async () => {
  const approval = await approvedWorld(LIVE);
  assert.ok(approval.periods.includes(LIVE));
  const generation = approval.generation;

  // Before noon on the 1st. Nothing is delivered yet.
  const amyLate = await save('amy', `${LIVE}-20`, workout([BENCH, 140, 5]), C - 2 * MINUTE);
  const beaLate = await save('bea', `${LIVE}-01`, workout([BENCH, 95, 5]), C - MINUTE);

  // After noon. Amy's late save arrives first, before anything later.
  await deliver(amyLate, C + MINUTE);
  // Then changes saved after noon: an insert, a second edit of the date Bea
  // edited before noon (delivered before her earlier one), an edit and a
  // deletion of dates saved long before, and an edit of Amy's late date.
  await deliver(await save('bea', `${LIVE}-21`, workout([SQUAT, 150, 3]), C + 2 * MINUTE), C + 2 * MINUTE);
  await deliver(await save('bea', `${LIVE}-01`, workout([BENCH, 200, 5]), C + 3 * MINUTE), C + 3 * MINUTE);
  await deliver(beaLate, C + 4 * MINUTE);
  await deliver(beaLate, C + 4 * MINUTE); // and its duplicate
  await deliver(await save('cat', `${LIVE}-01`, workout([BENCH, 300, 5]), C + 5 * MINUTE), C + 5 * MINUTE);
  await deliver(await save('amy', `${LIVE}-01`, null, C + 6 * MINUTE), C + 6 * MINUTE);
  await deliver(await save('amy', `${LIVE}-20`, workout([BENCH, 160, 5]), C + 7 * MINUTE), C + 7 * MINUTE);

  // What the month held at noon, enumerated independently of the system.
  const preClose = {
    amy: expectedEntry('amy', { [`${LIVE}-01`]: first(100), [`${LIVE}-20`]: workout([BENCH, 140, 5]) }),
    bea: expectedEntry('bea', { [`${LIVE}-01`]: workout([BENCH, 95, 5]) }),
    cat: expectedEntry('cat', { [`${LIVE}-01`]: first(80) }),
  };
  const beforeSwitch = await publicMonth(LIVE);

  // Day three: the interrupted switch resumes.
  at(C + 2 * DAY);
  const plan = await cutover.switchBoard(LIVE);
  assert.equal(plan.applied, true, JSON.stringify(plan.blockers));
  await assertBoardIs(preClose);
  const switched = await publicMonth(LIVE);
  assert.notDeepEqual(switched, beforeSwitch);

  // Personal data and All Time follow every change, before and after noon.
  // (The nightly job first moves each monthly profile on to the new month.)
  await lb.runDailyLeaderboardMaintenance(C + 2 * DAY);
  assert.deepEqual(await publicMonth(LIVE), switched, 'the nightly job never changes it');
  for (const uid of ['amy', 'bea', 'cat']) {
    const r = await checkV2(uid, { nowMs: C + 2 * DAY });
    assert.deepEqual(r.problems, [], `${uid}: private data matches every saved workout`);
  }
  const allTime = await cutover.checkAgainstWorkouts(['all_time'], { nowMs: C + 2 * DAY });
  assert.deepEqual(allTime.problems, [], 'All Time follows every change');
  assert.ok(await total('all_time', 'bea') > 0);

  // Retried twice: nothing changes, and there is no second switch.
  for (let i = 0; i < 2; i += 1) {
    const again = await cutover.switchBoard(LIVE);
    assert.deepEqual([again.closed, again.applied], [true, false]);
  }
  // An ordinary rebuild of everyone, and the nightly job, change nothing.
  for (const uid of ['amy', 'bea', 'cat']) {
    await db().doc(`profileRebuildJobs/${uid}`).set({ status: 'done', generation: 99, step: 1 });
    await retrying(() => showcase.requestRebuildFor(uid, { mode: 'full', reason: 'test' }));
    await retrying(() => showcase.runRebuildFor(uid));
  }
  await lb.runDailyLeaderboardMaintenance(C + 2 * DAY);
  assert.deepEqual(await publicMonth(LIVE), switched, 'a rebuild never changes it');
  // After the window: still the same, and still no second switch.
  at(deadline(NEXT) + DAY);
  const lapsed = await cutover.switchBoard(LIVE);
  assert.deepEqual([lapsed.closed, lapsed.applied], [true, false]);
  assert.deepEqual(await publicMonth(LIVE), switched);
  const authority = (await guard.authorityRef().get()).data();
  assert.deepEqual([authority.generation, authority.formulaVersion], [generation, NEW()], 'no new authority');
});

test('a switch refuses while a change saved after noon is still waiting to be processed', async () => {
  await approvedWorld(LIVE);
  // Saved after noon, and not processed yet: it would create the record.
  await save('cat', `${LIVE}-01`, workout([BENCH, 300, 5]), C + MINUTE);
  at(C + 2 * DAY);
  const plan = await cutover.switchBoard(LIVE);
  assert.equal(plan.applied, false);
  assert.match(plan.blockers.map((b) => b.reason).join('; '), /still being processed/);
  // Once it is processed, the switch can finish, from what was saved before noon.
  const change = { uid: 'cat', dateKey: `${LIVE}-01`, timeMs: C + MINUTE };
  const stored = await db().doc(`users/cat/workouts/${LIVE}-01`).get();
  await deliver(Object.assign(change, {
    before: { data: first(80), updateTime: admin.firestore.Timestamp.fromMillis(C - DAY) },
    after: { data: stored.data(), updateTime: stored.updateTime },
  }), C + 2 * DAY);
  const done = await cutover.switchBoard(LIVE);
  assert.equal(done.applied, true, JSON.stringify(done.blockers));
  assert.equal((await entriesOf(LIVE)).get('cat').totalPointsUnits,
    expectedEntry('cat', { [`${LIVE}-01`]: first(80) }).totalPointsUnits);
});

test('an ordinary closed month still takes a change saved before noon that arrives after it', async () => {
  await approvedWorld(null);
  const amyLate = await save('amy', `${LIVE}-22`, workout([BENCH, 150, 5]), C - MINUTE);
  await deliver(amyLate, C + MINUTE);
  await deliver(await save('bea', `${LIVE}-23`, workout([BENCH, 180, 5]), C + 2 * MINUTE), C + 2 * MINUTE);
  await deliver(await save('cat', `${LIVE}-01`, null, C + 3 * MINUTE), C + 3 * MINUTE);
  await assertBoardIs({
    amy: expectedEntry('amy', { [`${LIVE}-01`]: first(100), [`${LIVE}-22`]: workout([BENCH, 150, 5]) }),
    bea: expectedEntry('bea', { [`${LIVE}-01`]: first(90) }),
    cat: expectedEntry('cat', { [`${LIVE}-01`]: first(80) }),
  });
  // After the window ends, nothing reaches it, not even a late pre-close save.
  const window = await publicMonth(LIVE);
  const tooLate = await save('bea', `${LIVE}-24`, workout([BENCH, 190, 5]), C - MINUTE);
  await deliver(tooLate, deadline(NEXT) + DAY);
  assert.deepEqual(await publicMonth(LIVE), window);
});

/**
 * The next transaction runs its whole attempt, is rolled back as if its
 * commit had been aborted, then [between] runs (the time moves on), and
 * Firestore retries it. That is what a contended commit does.
 */
function abortFirstAttempt(between) {
  const Firestore = admin.firestore.Firestore;
  const real = Firestore.prototype.runTransaction;
  const ROLLBACK = new Error('first attempt rolled back');
  Firestore.prototype.runTransaction = async function once(fn, options) {
    Firestore.prototype.runTransaction = real;
    await real.call(this, async (tx) => {
      await fn(tx);
      throw ROLLBACK;
    }, options).catch((err) => {
      if (err !== ROLLBACK) throw err;
    });
    await between();
    return real.call(this, fn, options);
  };
}

test('CR02.b: a switch retried after noon decides with the time of its retry', async () => {
  await approvedWorld(LIVE);
  // A change saved and processed after noon is already in Cat's private data.
  await deliver(await save('cat', `${LIVE}-01`, workout([BENCH, 300, 5]), C + MINUTE), C + MINUTE);
  // The switch starts a second before noon, and its commit is retried after it.
  at(C - 1000);
  abortFirstAttempt(async () => at(C + 2 * MINUTE));
  const plan = await cutover.switchBoard(LIVE);
  assert.equal(plan.applied, true, JSON.stringify(plan.blockers));
  assert.equal((await entriesOf(LIVE)).get('cat').totalPointsUnits,
    expectedEntry('cat', { [`${LIVE}-01`]: first(80) }).totalPointsUnits,
    'the retry used the deadline: nothing saved after noon');
});

test('CR02.b: an approval retried after midnight on the 1st refuses', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE, 'all_time']);
  const midnight = Date.parse(`${NEXT}-01T00:00:00Z`) - 14 * 60 * MINUTE;
  let start = midnight;
  while (guard.currentMonthKey(start) !== NEXT) start += MINUTE;
  at(start - 1000);
  const periods = cutover.proposedPeriods(await cutover.inventory());
  abortFirstAttempt(async () => at(start + MINUTE));
  await assert.rejects(() => cutover.approve(periods), (err) => {
    assert.equal(err.refused, true, err.stack);
    assert.match(err.message, /month changed|still settling/);
    return true;
  });
  assert.equal((await guard.activationRef().get()).exists, false, 'nothing was approved');
});
