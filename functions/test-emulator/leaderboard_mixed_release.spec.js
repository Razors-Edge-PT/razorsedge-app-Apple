'use strict';

// Rehearses the rollout in docs/e1rm/ROLLOUT.md with different releases running
// at the same time, each in its own process (helpers/releases.js):
//   OLD  the real 1.7.61 code from git, which has no guards
//   P    the guard release: every guard, with 1.7.61's exact scoring
//   G    the GoodLift release: this code
//
// Every board is checked after every step, because a board that is wrong for
// a moment is already wrong. Needs the full git history.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BENCH, SQUAT, OLD, CLOSED, LIVE, NEXT, NEW,
  db, showcase, cutover, guard,
  reset, approveAll, retrying, workout, entriesOf, formulasOn, total, dayTotal,
  publicMonth, awards,
} = require('./helpers/world');
const baselines = require('../leaderboard/archive_baseline');
const { exactArtifacts, REFS, removeOldRelease, runAs, scriptAs } = require('./helpers/releases');

const PERIODS = [LIVE, NEXT, 'all_time'];
/** Two closed months: one with an award for everyone, and one that stays empty. */
const EMPTY_CLOSED = '2026-07';

test.before(() => {
  // eslint-disable-next-line no-console
  console.log(exactArtifacts()
    ? `EXACT ARTIFACTS: P ${REFS.P}, G ${REFS.G}, OLD ${REFS.OLD}`
    : 'DEVELOPMENT STAND-IN for P and G. Set GOODLIFT_P_REF and GOODLIFT_G_REF to verify the artifacts');
});
test.after(async () => {
  removeOldRelease();
  await reset();
});

const sets = (...rows) => JSON.stringify(workout(...rows));

/** One workout, then its worker and all-time update, each by its own release. */
function train(uid, dateKey, json, { trigger, worker = trigger }) {
  const r = runAs(trigger, 'workout', uid, dateKey, json);
  runAs(worker, 'worker', uid);
  runAs(trigger, 'all-time', uid);
  return r;
}

/** Production before any of this: 1.7.61 alone, with no authority. */
async function production() {
  await reset();
  await db().recursiveDelete(db().collection('leaderboardActivation'));
  await db().recursiveDelete(db().collection('leaderboards'));
  for (const [uid, kg] of [['amy', 100], ['bea', 90], ['cat', 80]]) {
    await db().doc(`users/${uid}`).set({ sex: 'M', dob: '1980-05-01' });
    await db().doc(`users_public/${uid}`).set({ username: uid });
    runAs('OLD', 'weight', uid, '2024-01-01', 90);
    train(uid, `${CLOSED}-05`, sets([BENCH, kg, 5], [SQUAT, kg + 50, 5]), { trigger: 'OLD' });
    train(uid, `${LIVE}-01`, sets([BENCH, kg, 8]), { trigger: 'OLD' });
  }
  for (const p of [CLOSED, LIVE, 'all_time']) {
    assert.deepEqual([...(await entriesOf(p)).keys()].sort(), ['amy', 'bea', 'cat'], p);
    assert.deepEqual(await formulasOn(p), [OLD], p);
    assert.equal(runAs('OLD', 'medals', p).path, 'written');
    for (const uid of ['amy', 'bea', 'cat']) assert.ok((await awards(p)).includes(`"${uid}"`), `${p} ${uid}`);
  }
  // ROLLOUT.md step 3a: the authority is bootstrapped, from P, before P is
  // deployed. 1.7.61 never reads it. (The reviewed P predates the command.)
  const r = scriptAs('P', 'cutover_leaderboard_formula.js', ['--bootstrap', '--apply']);
  if (!/Unknown option: --bootstrap/.test(r.out)) {
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /CREATED the legacy authority/);
  }
}

/** No board may ever hold two formulas, or take a month that is not its own. */
async function noMixing(step) {
  for (const ref of await db().collection('leaderboards').listDocuments()) {
    if (!guard.isBoardPeriod(ref.id)) continue;
    const formulas = await formulasOn(ref.id);
    assert.ok(formulas.length <= 1, `${step}: ${ref.id} has ${formulas}`);
    const board = (await ref.get()).data() || {};
    if (board.entryFormulaVersion && formulas.length) {
      assert.deepEqual(formulas, [board.entryFormulaVersion], `${step}: ${ref.id} matches its marker`);
    }
  }
}

test('the guard release gives exactly the scores of 1.7.61, bit for bit', async () => {
  const old = runAs('OLD', 'e1rm');
  assert.ok(old.results > 200000);
  assert.deepEqual(runAs('P', 'e1rm'), old);
  assert.notEqual(runAs('G', 'e1rm').sha256, old.sha256, 'the check can tell curves apart');

  // The same training, one athlete on each release.
  await production();
  for (const [uid, release] of [['old', 'OLD'], ['new', 'P']]) {
    await db().doc(`users/${uid}`).set({ sex: 'F', dob: '1962-05-01' });
    await db().doc(`users_public/${uid}`).set({ username: 'same' });
    runAs(release, 'weight', uid, '2024-01-01', 64.5);
    train(uid, `${LIVE}-01`, sets([BENCH, 61.25, 12], [SQUAT, 80, 30]), { trigger: release });
    train(uid, `${LIVE}-02`, sets([BENCH, 70, 3], [SQUAT, 92.5, 8]), { trigger: release });
    train(uid, `${LIVE}-01`, sets([BENCH, 62.5, 26], [SQUAT, 80, 25]), { trigger: release }); // an edit
    train(uid, `${LIVE}-03`, sets([SQUAT, 140, 1]), { trigger: release });
    runAs(release, 'weight', uid, `${LIVE}-02`, 66);
    runAs(release, 'worker', uid);
    train(uid, `${LIVE}-03`, 'null', { trigger: release }); // a deletion
  }
  const bare = (entry) => JSON.stringify({ ...entry, uid: null, updatedAt: null, medalRankKeys: null });
  for (const p of [LIVE, 'all_time']) {
    const entries = await entriesOf(p);
    assert.ok(entries.get('old').totalPointsUnits > 0);
    assert.equal(bare(entries.get('new')), bare(entries.get('old')), p);
  }
  await noMixing('parity');
});

test('1.7.61 can rescore a closed month from its own workout trigger. P and G cannot (CR04)', async () => {
  for (const release of ['OLD', 'P', 'G']) {
    await production();
    const before = await publicMonth(CLOSED);
    const was = await total(CLOSED, 'amy');
    // Amy is up to date, so 1.7.61 updates the board itself. No worker runs.
    const r = runAs(release, 'workout', 'amy', `${CLOSED}-05`, sets([BENCH, 125, 5], [SQUAT, 150, 5]));
    if (release === 'OLD') {
      assert.notEqual(r.path, 'queued', 'the trigger did it, not the worker');
      assert.ok(await total(CLOSED, 'amy') > was, 'this is the defect');
      continue;
    }
    runAs(release, 'worker', 'amy');
    assert.equal(await total(CLOSED, 'amy'), was, release);
    assert.deepEqual(await publicMonth(CLOSED), before, release);
  }
});

test('1.7.61 and P can run together: live boards keep updating, and nothing is held or rebuilt', async () => {
  await production();
  let day = 2;
  const step = async (trigger, worker) => {
    const name = `${trigger} trigger, ${worker} worker`;
    const before = await total(LIVE, 'amy');
    const r = train('amy', `${LIVE}-${String((day += 1)).padStart(2, '0')}`,
      sets([BENCH, 100 + day, 5]), { trigger, worker });
    assert.notEqual(r.path, 'queued', `${name}: the same formula, so no rebuild starts`);
    assert.ok(await total(LIVE, 'amy') > before, `${name}: the live board is not held`);
    assert.equal(await total(LIVE, 'amy'), await dayTotal('amy', LIVE), name);
    runAs(trigger, 'weight', 'bea', `${LIVE}-01`, 90 + day / 10);
    runAs(worker, 'worker', 'bea');
    assert.equal(await total(LIVE, 'bea'), await dayTotal('bea', LIVE), `${name}: the weigh-in counts`);
    runAs(trigger, 'visible', 'cat', false);
    runAs(worker, 'worker', 'cat');
    for (const p of [CLOSED, LIVE, 'all_time']) {
      assert.equal((await entriesOf(p)).has('cat'), false, `${name}: ${p} opt-out`);
    }
    runAs(worker, 'visible', 'cat', true);
    runAs(worker, 'worker', 'cat');
    runAs(worker, 'all-time', 'cat');
    for (const p of [LIVE, 'all_time']) assert.ok((await entriesOf(p)).has('cat'), `${name}: ${p} opt-in`);
    runAs(worker, 'nightly');
    for (const p of [LIVE, 'all_time']) assert.deepEqual(await formulasOn(p), [OLD], name);
    await noMixing(name);
  };
  for (const trigger of ['OLD', 'P']) for (const worker of ['OLD', 'P']) await step(trigger, worker);
  assert.deepEqual(guard.authorityFrom((await guard.authorityRef().get()).data()),
    { generation: 0, formulaVersion: guard.BASE_FORMULA }, 'still the bootstrapped generation 0');
});

test('from the protected copy on, every mix of P and G keeps closed months, privacy and training', async () => {
  await production();
  // P has replaced every old writer, so this is now the protected result.
  const baseline = await retrying(() => baselines.capture());
  const closed = await publicMonth(CLOSED);
  const won = await awards(CLOSED);
  const protectedMonths = async (step) => {
    assert.deepEqual(await publicMonth(CLOSED), closed, step);
    assert.equal(await awards(CLOSED), won, step);
    assert.equal((await entriesOf(EMPTY_CLOSED)).size, 0, `${step}: no closed month gains an entry`);
    for (const r of await retrying(() => baselines.compare(baseline))) {
      assert.deepEqual(r.differences, [], `${step}: ${r.periodKey}`);
    }
  };

  let n = 0;
  const everyChange = async (trigger, worker, label) => {
    n += 1;
    const name = `${label}: ${trigger} trigger, ${worker} worker`;
    const after = async (what) => {
      await protectedMonths(`${name}, ${what}`);
      await noMixing(`${name}, ${what}`);
    };
    const by = { trigger, worker };
    train('amy', `${CLOSED}-05`, sets([BENCH, 125 + n, 5], [SQUAT, 190, 5]), by);
    await after('a backdated edit');
    train('bea', `${CLOSED}-05`, n % 2 ? 'null' : sets([BENCH, 60, 5]), by);
    await after('a backdated deletion or new workout');
    train('bea', `${EMPTY_CLOSED}-0${n % 9 + 1}`, sets([SQUAT, 200, 2]), by);
    await after('a first workout in a month that is over');
    runAs(trigger, 'weight', 'amy', `${CLOSED}-01`, 60 + n);
    runAs(worker, 'worker', 'amy');
    await after('a backdated weigh-in');
    train('amy', `${LIVE}-${String(n + 2).padStart(2, '0')}`, sets([BENCH, 110 + n, 6]), by);
    await after('new training');
    runAs(trigger, 'all-time', 'bea');

    for (const [out, back] of [[trigger, worker], [worker, trigger]]) {
      runAs(out, 'visible', 'cat', false);
      runAs(worker, 'worker', 'cat');
      for (const p of [CLOSED, LIVE, 'all_time']) {
        assert.equal((await entriesOf(p)).has('cat'), false, `${name}: ${out} opts out of ${p}`);
        assert.ok(!(await awards(p) || '').includes('"cat"'), `${name}: ${p} awards`);
      }
      const during = (await retrying(() => baselines.compare(baseline))).find((r) => r.periodKey === CLOSED);
      assert.deepEqual([during.differences, during.removed], [[], ['cat']], `${name}: only privacy`);
      runAs(back, 'visible', 'cat', true);
      runAs(worker, 'worker', 'cat');
      await after(`${out} opts out, ${back} opts back in`);
    }
    runAs(trigger, 'nightly');
    runAs(worker, 'nightly');
    await after('the nightly jobs');
  };

  for (const trigger of ['P', 'G']) {
    for (const worker of ['P', 'G']) await everyChange(trigger, worker, 'deploying G');
  }
  for (const p of [LIVE, 'all_time']) {
    assert.deepEqual(await formulasOn(p), [OLD], `${p}: G scores nothing before its approval`);
  }

  // The deployment failed, so go back to P. It rebuilds and catches up.
  await everyChange('P', 'P', 'back to P');
  for (const uid of ['amy', 'bea', 'cat']) {
    await retrying(() => showcase.requestRebuildFor(uid, { mode: 'full', reason: 'test' }));
    assert.equal(runAs('P', 'worker', uid).status, 'done');
    runAs('P', 'all-time', uid);
    assert.equal(await total(LIVE, uid), await dayTotal(uid, LIVE), `${uid}: no training was lost`);
  }
  assert.deepEqual(await formulasOn(LIVE), [OLD]);
  await noMixing('back to P');

  // Deploy G again, rebuild everyone, and approve it.
  for (const uid of ['amy', 'bea', 'cat']) {
    await retrying(() => showcase.requestRebuildFor(uid, { mode: 'full', reason: 'test' }));
    assert.equal(runAs('G', 'worker', uid).status, 'done');
  }
  await protectedMonths('after the rebuild');
  await retrying(() => approveAll());
  assert.equal((await guard.authorityRef().get()).get('generation'), 1);

  // One old P function is still running. Its training is handed over.
  const straggle = async (dateKey, kg, step) => {
    const boards = {};
    for (const p of PERIODS) boards[p] = JSON.stringify([...(await entriesOf(p))]);
    assert.deepEqual(runAs('P', 'workout', 'amy', dateKey, sets([BENCH, kg, 5])), { superseded: true });
    assert.deepEqual(runAs('P', 'worker', 'amy'), { superseded: true });
    assert.deepEqual(runAs('P', 'all-time', 'amy'), { superseded: true });
    assert.deepEqual(runAs('P', 'nightly'), { superseded: true });
    const job = (await db().doc('profileRebuildJobs/amy').get()).data();
    assert.deepEqual([job.status, job.mode], ['queued', 'full'], step);
    for (const p of PERIODS) assert.equal(JSON.stringify([...(await entriesOf(p))]), boards[p], `${step} ${p}`);
    assert.equal(runAs('G', 'worker', 'amy').status, 'done');
    runAs('G', 'all-time', 'amy');
    await protectedMonths(step);
    await noMixing(step);
  };
  await straggle(`${LIVE}-20`, 141, 'P after the approval');
  runAs('P', 'visible', 'cat', false);
  assert.equal((await entriesOf(LIVE)).has('cat'), false, 'P can still remove someone who opts out');
  runAs('P', 'visible', 'cat', true);
  assert.equal(runAs('G', 'worker', 'cat').status, 'done');

  for (const p of PERIODS) {
    const plan = await retrying(() => cutover.switchBoard(p));
    assert.deepEqual(plan.blockers, [], p);
    await protectedMonths(`switching ${p}`);
    await noMixing(`switching ${p}`);
  }
  await straggle(`${LIVE}-21`, 142, 'P after the switch');
  for (const p of PERIODS) await retrying(() => cutover.settleBoard(p));
  await retrying(() => cutover.publishLive());

  // Everything anyone saved is on the boards, and matches the workouts.
  const check = await cutover.checkAgainstWorkouts(PERIODS, { delaysMs: [] });
  assert.deepEqual(check.problems, []);
  assert.ok(check.checked >= 3);
  for (const uid of ['amy', 'bea', 'cat']) {
    assert.equal(await total(LIVE, uid), await dayTotal(uid, LIVE), uid);
  }
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
  assert.deepEqual(await formulasOn('all_time'), [NEW()]);
  await protectedMonths('the end');
  assert.equal(cutover.recoveryState(await cutover.inventory()).state, 'switched');
});
