'use strict';

// Rebuilding and checking private data while athletes train, against the
// Firestore emulator. The rebuild must never undo a live update, and the
// check must compare everything with the original workouts.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BENCH, SQUAT, CHIN, CLOSED, LIVE, NEXT,
  admin, db, showcase, lb, cutover, guard,
  reset, retrying, workout, log, weighIn, athlete, makeOld, runScript, prepareStandardApproval,
} = require('./helpers/world');
const {
  checkAll, checkV1, checkV2, classifyLegacyWorkouts, describeProblem,
} = require('../showcase/replay_check');

const v1Days = async (uid) =>
  new Map((await showcase.daysCol(uid).get()).docs.map((d) => [d.id, d.data()]));
const v1State = (uid) => db().collection('users').doc(uid).collection('showcase').doc('state');

/** V1 as the previous release left it: complete, but on the previous curve. */
async function makeV1Old(uid) {
  await v1State(uid).update({ formulaVersion: 1 });
  await showcase.showcaseRef(uid).update({ 'profileShowcaseV1.formulaVersion': 1 });
}

async function assertV1Clean(uid, message) {
  assert.deepEqual((await checkV1(uid)).problems.map(describeProblem), [], message);
}

/** Five bench days, one of them with chin-ups, all on the previous formula. */
async function lifter(uid) {
  await db().collection('users').doc(uid).set({ sex: 'M', dob: '1980-05-01' });
  await db().collection('users_public').doc(uid).set({ username: uid });
  await weighIn(uid, '2024-01-01', 90);
  await log(uid, '2026-09-01', workout([BENCH, 100, 5], [CHIN, 100, 5]));
  for (const [day, kg] of [['02', 140], ['03', 130], ['04', 110], ['05', 120]]) {
    await log(uid, `2026-09-${day}`, workout([BENCH, kg, 5]));
  }
  await makeV1Old(uid);
}

// Other specs share this emulator. An approval or an old board left behind would
// rightly make the guard hold theirs.
test.after(() => reset());

// ── The V1 rebuild ──────────────────────────────────────────────────────────

test('a V1 rebuild keeps every insert, edit and delete, whenever it is saved', async () => {
  // One change after each transaction of the first two passes (three pages,
  // then the publish), to dates both before and after the one being rebuilt.
  const changes = [
    () => log('amy', '2026-09-09', workout([BENCH, 90, 5])), // newer than everything
    () => log('amy', '2026-09-01', workout([BENCH, 95, 5], [CHIN, 100, 5])), // edits a finished page
    () => log('amy', '2026-09-03', null), // deletes
    () => log('amy', '2026-08-20', workout([SQUAT, 150, 5])), // older than everything
    () => log('amy', '2026-09-04', workout([SQUAT, 160, 5])), // swaps the lift
    () => log('amy', '2026-09-09', null), // deletes the insert
    () => log('amy', '2026-09-10', workout([BENCH, 91, 5])),
  ];
  for (let first = 0; first < 3; first += 1) {
    await reset();
    await lifter('amy');
    await db().collection('users').doc('amy').collection('proofs').doc('proof1').set({ fingerprint: 'f' });
    const queue = [...changes.slice(first), ...changes.slice(0, first)];
    await showcase.rebuildV1('amy', {
      pageSize: 2,
      onStep: async () => {
        if (queue.length) await queue.shift()();
      },
    });
    assert.equal(queue.length, 0, 'every change was made while it ran');
    await assertV1Clean('amy', `starting with change ${first}`);

    const again = await showcase.rebuildV1('amy', { pageSize: 2 });
    assert.deepEqual([again.changed, again.passes], [0, 2], 'running it again changes nothing');
    const proof = await db().collection('users').doc('amy').collection('proofs').get();
    assert.deepEqual(proof.docs.map((d) => [d.id, d.data()]), [['proof1', { fingerprint: 'f' }]]);
  }
});

test('a day saved after the scan survives, and becomes the record when the winner goes', async () => {
  await reset();
  await lifter('amy');
  // The new runner-up, saved once the first page has already been read.
  let saved = false;
  await showcase.rebuildV1('amy', {
    pageSize: 2,
    onStep: async () => {
      if (saved) return;
      saved = true;
      await log('amy', '2026-09-20', workout([BENCH, 139, 5]));
    },
  });
  assert.equal((await v1Days('amy')).size, 7, 'six bench days and one of chin-ups');
  const best = async () => (await showcase.readPublishedSnapshot('amy')).lifts.bench.e1rm;
  assert.deepEqual([(await best()).weight, (await best()).dateKey], [140, '2026-09-02']);
  await log('amy', '2026-09-02', null);
  assert.deepEqual([(await best()).weight, (await best()).dateKey], [139, '2026-09-20']);
  await assertV1Clean('amy');
});

test('a weigh-in that the trigger skips during the rebuild is still used', async () => {
  await reset();
  await lifter('amy');
  let skipped;
  await showcase.rebuildV1('amy', {
    pageSize: 2,
    onStep: async (name, pass) => {
      if (skipped || pass !== 1) return;
      // Page one, which holds the chin-ups, is done. This is for an older date.
      await weighIn('amy', '2026-08-30', 80);
      skipped = await showcase.refreshBodyweightTransactionally('amy', { sinceDateKey: '2026-08-30' });
    },
  });
  assert.equal(skipped.reason, 'stale-version', 'the trigger leaves a profile on the previous formula alone');
  const chin = (await v1Days('amy')).get('chinUp__2026-09-01');
  assert.deepEqual(chin.bodyweight, { weightKg: 80, dateKey: '2026-08-30' });
  await assertV1Clean('amy');
});

test('an interrupted V1 rebuild never looks finished, and running it again completes it', async () => {
  for (const stopAt of [1, 2, 3, 4]) {
    await reset();
    await lifter('amy');
    // A leftover day whose workout is long gone.
    const days = await v1Days('amy');
    await showcase.daysCol('amy').doc('bench__2026-07-01').set({
      ...days.get('bench__2026-09-02'), dateKey: '2026-07-01',
    });
    let step = 0;
    await assert.rejects(() => showcase.rebuildV1('amy', {
      pageSize: 2,
      onStep: async () => {
        step += 1;
        if (step === stopAt) throw new Error('interrupted');
      },
    }), /interrupted/);
    await log('amy', '2026-09-08', workout([BENCH, 150, 5]));
    await showcase.rebuildV1('amy', { pageSize: 2 });
    assert.equal((await v1Days('amy')).has('bench__2026-07-01'), false);
    await assertV1Clean('amy', `stopped after step ${stopAt}`);
  }
});

test('a V1 rebuild and many simultaneous workouts all end up agreeing', async () => {
  await reset();
  await lifter('amy');
  await Promise.all([
    retrying(() => showcase.rebuildV1('amy', { pageSize: 1, maxPasses: 20 })),
    (async () => {
      for (let d = 10; d < 22; d += 1) await log('amy', `2026-09-${d}`, workout([BENCH, 100 + d, 5]));
      await log('amy', '2026-09-12', null);
      await log('amy', '2026-09-02', workout([SQUAT, 180, 5]));
    })(),
  ]);
  await assertV1Clean('amy');
});

test('the V1 script rebuilds and verifies, and a wrong runner-up fails verification', async () => {
  await reset();
  await lifter('amy');
  await lifter('bea');
  await db().collection('users').doc('newbie').set({ sex: 'F' });
  const v1 = (...args) => runScript('backfill_profile_showcase.js', args);
  assert.match(v1('--verify').out, /V1 state is not on this formula/);

  const applied = v1('--apply', '--force');
  assert.equal(applied.code, 0, applied.out);
  const clean = v1('--verify');
  assert.equal(clean.code, 0, clean.out);
  assert.match(clean.out, /verifiedOk: 3/);

  // The record is still right, so only checking every day can find this.
  const before = await showcase.readPublishedSnapshot('amy');
  await showcase.daysCol('amy').doc('bench__2026-09-03').delete();
  await showcase.daysCol('bea').doc('bench__2026-09-04').update({ 'bestE1rm.weight': 111 });
  const wrong = v1('--verify');
  assert.equal(wrong.code, 1, wrong.out);
  assert.match(wrong.out, /amy: 2026-09-03 bench: V1 day is missing/);
  assert.match(wrong.out, /bea: 2026-09-04 bench: V1 day differs from the workouts/);
  assert.deepEqual(await showcase.readPublishedSnapshot('amy'), before);
  assert.equal(v1('--verify', '--selection-only').code, 0, 'the record alone looks right');

  assert.equal(v1('--apply', '--force').code, 0);
  assert.equal(v1('--verify').code, 0);
});

// ── Checking V2, day scores, months and planned entries ─────────────────────

/** Enough days that most are nobody's record, plus the awkward accounts. */
async function team() {
  await athlete('amy', 100);
  await log('amy', `${LIVE}-02`, workout([BENCH, 80, 5], [SQUAT, 120, 5])); // beats no record
  await log('amy', `${LIVE}-03`, workout([BENCH, 85, 5]));
  await athlete('hidden', 120);
  await db().collection('users').doc('hidden').update({ leaderboardVisible: false });
  await lb.withdrawUser('hidden', Date.now(), { skipPublish: true });
  await db().collection('users').doc('newbie').set({ sex: 'F' });
  // Trained before, but has nothing this month.
  await db().collection('users').doc('resting').set({ sex: 'M', dob: '1990-01-01' });
  await db().collection('users_public').doc('resting').set({ username: 'resting' });
  await weighIn('resting', '2024-01-01', 80);
  await log('resting', `${CLOSED}-07`, workout([BENCH, 90, 5]));
}

const problemsOf = async (uid) => (await checkV2(uid)).problems.map(describeProblem);
const FAST = { delaysMs: [1] };

test('everything clean passes: hidden, resting and new athletes, and empty months', async () => {
  await reset();
  await team();
  for (const uid of ['amy', 'hidden', 'newbie', 'resting']) {
    assert.deepEqual(await problemsOf(uid), [], uid);
  }
  const { checked, problems } = await cutover.checkAgainstWorkouts([LIVE, NEXT, 'all_time'], FAST);
  assert.deepEqual(problems, []);
  assert.equal(checked, 4);
});

test('one wrong day that changes no record is found, by date and category', async () => {
  await reset();
  await team();
  const score = (d) => lb.daysCol('amy').doc(`${LIVE}-${d}`);
  const v2Day = showcase.daysV2Col('amy').doc(`horizontalPress__bench__${LIVE}-02`);
  assert.ok((await v2Day.get()).exists);
  const original = (await score('02').get()).data();
  const contribution = (await v2Day.get()).data();
  const monthly = lb.monthlyRef('amy');
  const snapshot = (await monthly.get()).data();
  const benchUnits = original.categories.horizontalPress.pointsUnits;
  const { horizontalPress, ...otherCategories } = original.categories;

  const cases = {
    'day score removed': [
      () => score('02').delete(),
      new RegExp(`^${LIVE}-02 horizontalPress: day score is nothing, but the workouts give ${BENCH} with ${benchUnits}$`),
    ],
    'day score added': [
      () => score('08').set({ ...original, dateKey: `${LIVE}-08` }),
      new RegExp(`^${LIVE}-08 horizontalPress: day score is ${BENCH} with ${benchUnits}, but the workouts give nothing$`),
    ],
    'one category removed': [
      () => score('02').update({
        categories: otherCategories, totalPointsUnits: original.totalPointsUnits - benchUnits,
      }),
      new RegExp(`^${LIVE}-02 horizontalPress: day score is nothing`),
    ],
    'units changed': [
      () => score('02').update({ 'categories.horizontalPress.pointsUnits': benchUnits + 1 }),
      new RegExp(`^${LIVE}-02 horizontalPress: day score is ${BENCH} with ${benchUnits + 1}`),
    ],
    'only the total changed': [
      () => score('02').update({ totalPointsUnits: 1 }),
      new RegExp(`^${LIVE}-02: day score differs from the workouts$`),
    ],
    'contribution removed': [() => v2Day.delete(), new RegExp(`^${LIVE}-02 bench: V2 day is missing$`)],
    'contribution changed': [
      () => v2Day.update({ 'bestPoints.weight': 81 }),
      new RegExp(`^${LIVE}-02 bench: V2 day differs`),
    ],
    'monthly profile changed': [
      () => monthly.update({ [`months.${LIVE}.categories.squatPattern.totalPointsUnits`]: 1 }),
      new RegExp(`^${LIVE} squatPattern: monthly profile differs`),
    ],
  };
  const restoreAll = async () => {
    await score('02').set(original);
    await score('08').delete();
    await v2Day.set(contribution);
    await monthly.set(snapshot);
  };
  for (const [name, [breakIt, expected]] of Object.entries(cases)) {
    await breakIt();
    const found = await problemsOf('amy');
    assert.ok(found.some((p) => expected.test(p)), `${name}: ${found.join('; ')}`);
    const cut = await cutover.checkAgainstWorkouts([LIVE], FAST);
    assert.ok(cut.problems.some((p) => p.uid === 'amy'), `${name}: the cut-over finds it too`);
    await restoreAll();
    assert.deepEqual(await problemsOf('amy'), [], `${name}: clean again`);
  }

  // Not ready for other reasons.
  await lb.stateRef('amy').update({ formulaVersion: 'other' });
  assert.deepEqual(await problemsOf('amy'), ['leaderboard state is not on this formula']);
});

test('a wrong day is reported even when the month, the board and the profile all agree', async () => {
  await reset();
  await team();
  await makeOld([LIVE, 'all_time', CLOSED]);
  // The day never made it: everything built from it is consistently wrong.
  await showcase.daysV2Col('amy').doc(`horizontalPress__bench__${LIVE}-03`).delete();
  await lb.applyRequestForUser('amy', { dateKeys: [`${LIVE}-03`] });
  assert.equal((await lb.daysCol('amy').doc(`${LIVE}-03`).get()).exists, false);
  assert.deepEqual((await cutover.previewBoard(LIVE)).blockers, [], 'the board alone looks ready');

  const { problems } = await cutover.checkAgainstWorkouts([LIVE], FAST);
  assert.ok(problems.some((p) => p.uid === 'amy' && p.reason.startsWith(`${LIVE}-03 horizontalPress:`)));
  assert.ok(problems.some((p) => p.uid === 'amy' && /^\d{4}-\d{2}: planned entry has \d+ for horizontalPress/.test(p.reason)));

  const list = `${LIVE},${NEXT},all_time`;
  const refused = runScript('cutover_leaderboard_formula.js', ['--apply', '--periods', list]);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /NOT READY\. Nothing was changed\. Rebuild the athletes above/);
  assert.match(refused.out, new RegExp(`[0-9a-f]{8}: ${LIVE}-03 horizontalPress:`));
  assert.doesNotMatch(refused.out, /amy/);
  assert.equal((await guard.activationRef().get()).exists, false);

  // This release is a candidate, verifying its own data (ROLLOUT.md step 6).
  const verify = runScript('backfill_profile_showcase_v2.js', ['--verify', '--candidate']);
  assert.equal(verify.code, 1, verify.out);
  assert.match(verify.out, new RegExp(`amy: ${LIVE}-03 horizontalPress: day score is nothing`));

  const rebuilt = runScript('backfill_profile_showcase_v2.js', ['--apply', '--force']);
  assert.equal(rebuilt.code, 0, rebuilt.out);
  assert.equal(runScript('backfill_profile_showcase_v2.js', ['--verify', '--candidate']).code, 0);
  // In December 2026 an ordinary first activation needs a records-final
  // November (or the observed reference, tested in observed_legacy_cli).
  await prepareStandardApproval();
  const applied = runScript('cutover_leaderboard_formula.js', ['--apply', '--periods', list]);
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /Replayed 4 accounts from their workouts: everything matches/);
});

test('a workout still being processed is checked again, not reported', async () => {
  await reset();
  await team();
  let calls = 0;
  const check = async (uid) => {
    calls += 1;
    const r = await checkV2(uid);
    if (uid === 'amy' && calls === 1) {
      assert.ok(r.problems.length, 'the trigger has not run yet');
      await log('amy', `${LIVE}-04`, workout([BENCH, 82, 5]));
    }
    return r;
  };
  await db().collection('users').doc('amy').collection('workouts').doc(`${LIVE}-04`)
    .set(workout([BENCH, 82, 5]));
  const [result] = await checkAll(['amy'], check, { delaysMs: [1] });
  assert.deepEqual(result.problems, []);
  assert.equal(calls, 2);

  const [failed] = await checkAll(['x'], async () => { throw new Error('offline'); }, { delaysMs: [] });
  assert.deepEqual(failed.problems.map(describeProblem), ['check failed: offline'], 'never looks clean');
});

test('workouts not saved under a date are counted, and never scored', async () => {
  await reset();
  await athlete('amy', 100);
  const col = db().collection('users').doc('amy').collection('workouts');
  const before = JSON.stringify((await lb.daysCol('amy').get()).docs.map((d) => d.data()));
  // Amy's own records: bench 100 x 5 and squat 140 x 3 on the 1st of the live
  // month, and bench 100 x 5 on the 5th of the closed one.
  const date = `${LIVE}-01T00:00:00.000`;
  const { exercises: [bench, squat] } = workout([BENCH, 100, 5], [SQUAT, 140, 3]);
  const { exerciseId, ...squatWithNoId } = squat;
  const legacy = {
    a_exact: { date, exercises: [squat, bench] },
    b_bestSetsAndOneMore: { date, ...workout([BENCH, 100, 5], [SQUAT, 140, 3], [BENCH, 52.5, 10]) },
    c_byName: { date, exercises: [bench, squatWithNoId] },
    d_newSet: { date, ...workout([BENCH, 190, 5]) },
    e_otherDay: {
      date: admin.firestore.Timestamp.fromMillis(Date.UTC(2025, 4, 6)), ...workout([SQUAT, 99, 5]),
    },
    f_noDate: workout([BENCH, 100, 5]),
    g_nonScoring: { date, exercises: [{ exerciseId: 'other', name: 'Plank', sets: [] }] },
    h_dayAfter: { date: `${CLOSED}-06T00:00:00.000`, ...workout([BENCH, 100, 5]) },
  };
  for (const [id, data] of Object.entries(legacy)) await col.doc(id).set(data);
  const saved = JSON.stringify((await col.get()).docs.map((d) => [d.id, d.data()]));
  const { legacy: counts, problems } = await checkV2('amy');
  assert.deepEqual(counts, {
    total: 8, nonScoring: 1, noDate: 1, exact: 1, ambiguous: 1, wrongDay: 1, similar: 1, unique: 2,
  });
  assert.deepEqual(problems, [], 'and they change nothing');
  assert.equal(JSON.stringify((await lb.daysCol('amy').get()).docs.map((d) => d.data())), before);
  assert.deepEqual(classifyLegacyWorkouts([], null), {
    total: 0, nonScoring: 0, noDate: 0, exact: 0, ambiguous: 0, wrongDay: 0, similar: 0, unique: 0,
  });
  const out = runScript('backfill_profile_showcase_v2.js', ['--verify']).out;
  assert.match(out, /never scored\)\n {2}total: 8/);
  assert.match(out, /never\n {2}show that a workout can be changed or deleted/);
  for (const id of Object.keys(legacy)) assert.ok(!out.includes(id), 'counts only');
  assert.equal(JSON.stringify((await col.get()).docs.map((d) => [d.id, d.data()])), saved,
    'no workout was changed');
});
