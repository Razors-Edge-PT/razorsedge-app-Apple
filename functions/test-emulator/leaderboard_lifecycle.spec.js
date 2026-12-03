'use strict';

// The scoring lifecycle (docs/e1rm/LIFECYCLE.md) with real writes, against the
// Firestore emulator:
//   * only an approved authority can score, and a replaced release cannot;
//   * a month that has closed never changes again, except for privacy or a
//     named repair, however many month ends pass;
//   * an interrupted switch is finished by its closer, from what was saved
//     before noon, or lapses;
//   * one total never mixes formulas.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  BENCH, SQUAT, OLD, CLOSED, LIVE, NEXT, LATER, NEW,
  admin, db, showcase, lb, ageFs, medalsFs, cutover, guard, nextPeriodKey,
  reset, approveAll, retrying, workout, log, weighIn, athlete, setVisible,
  entriesOf, formulasOn, total, dayTotal, makeOld, dump, publicMonth, awards, runScript,
} = require('./helpers/world');
const baselines = require('../leaderboard/archive_baseline');
const archive = require('../leaderboard/archive');
const closer = require('../leaderboard/closer');

const V3 = 'lb2-agg2-re6-e1rm3';
const V3_RELEASE = path.join(__dirname, 'helpers', 'recovery_release.js');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PERIODS = [LIVE, NEXT, 'all_time'];

const realNow = guard.clock.now;
const realCommitMs = guard.clock.commitMs;
test.beforeEach(() => {
  guard.clock.now = realNow;
  guard.clock.commitMs = realCommitMs;
});
// Other specs share this emulator. Leave the real clock and no old boards.
test.after(async () => {
  guard.clock.now = realNow;
  await reset();
});

/** The moment [periodKey] starts in New Zealand. */
function startOf(periodKey) {
  let at = Date.parse(`${periodKey}-01T00:00:00Z`) - DAY;
  while (guard.currentMonthKey(at) < periodKey) at += HOUR;
  return at;
}
/** The moment [periodKey] closes: noon on the 1st, on the New Zealand clock. */
function closingTime(periodKey) {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Pacific/Auckland', hour: '2-digit', hourCycle: 'h23',
  });
  let at = startOf(nextPeriodKey(periodKey));
  while (Number(hour.format(at)) < 12) at += HOUR;
  return at;
}
const moveClock = (at) => {
  guard.clock.now = () => at;
};

/** Saves a weigh-in, then does what showcaseOnWeightWrite does. */
async function weighInAndScore(uid, dateKey, kg) {
  await weighIn(uid, dateKey, kg);
  const range = { sinceDateKey: dateKey };
  await retrying(() => showcase.refreshV2Transactionally(uid, { bodyweight: true, ...range }));
  await retrying(() => showcase.runRebuildFor(uid));
  await retrying(() => lb.applyForRange(uid, range, 'weigh-in'));
}

/** Three athletes on the old formula, rebuilt privately and ready to switch. */
async function ready() {
  await reset();
  for (const [uid, kg] of [['amy', 100], ['bea', 90], ['cat', 80]]) await athlete(uid, kg);
  await makeOld([LIVE, 'all_time', CLOSED]);
}

/** Approves, then does every step, as --apply does. */
async function switchAll(approvalOptions) {
  await approveAll(approvalOptions);
  for (const p of PERIODS) await cutover.switchBoard(p);
  for (const p of PERIODS) await cutover.settleBoard(p);
  await cutover.publishLive();
}

/** Puts this process's own code back in charge, whatever an earlier test did. */
async function setScoring({ authority, approval }) {
  const put = (ref, data) => (data ? ref.set(data) : ref.delete());
  await put(guard.authorityRef(), authority);
  await put(guard.activationRef(), approval);
}
const refused = (fn, why) => assert.rejects(fn, (err) => {
  assert.equal(err.refused, true, err.stack);
  assert.match(err.message, why);
  return true;
});

/** Runs the real script as the next release. It must succeed. */
function v3Script(name, ...args) {
  const r = runScript(name, args, V3_RELEASE);
  assert.equal(r.code, 0, `${name} ${args.join(' ')}: ${r.out}`);
  return r.out;
}

/** Does one thing as the next release's live functions. */
function v3(...args) {
  const r = spawnSync(
    process.execPath,
    ['--require', V3_RELEASE, path.join(__dirname, 'helpers', 'act.js'), ...args],
    { env: process.env, encoding: 'utf8', timeout: 120000 },
  );
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(JSON.parse(r.stdout.trim().split('\n').pop()).formula, V3);
}

// ── 1. Authority (CR01) ─────────────────────────────────────────────────────

test('a marker never opens a board without the whole authority, live or later', async () => {
  const authority = { generation: 1, formulaVersion: NEW(), previousFormula: guard.BASE_FORMULA };
  const approval = {
    ...authority, firstMonth: LIVE, periods: PERIODS, approvedOn: `${LIVE}-01`,
  };
  const marked = guard.markerFields(authority);
  const cases = {
    'a marker and nothing else': [{}, marked],
    // In these three, only the later board's marker is wrong.
    'a formula without a generation': [{ authority, approval }, { entryFormulaVersion: NEW() }, true],
    'a marker from another generation': [{ authority, approval }, { ...marked, entryGeneration: 2 }, true],
    'a marker from another release': [
      { authority, approval }, { entryFormulaVersion: V3, entryGeneration: 2 }, true],
    'an approval whose authority was lost': [{ approval }, marked],
    'an authority that was never approved': [{ authority }, marked],
    'an approval from another generation': [
      { authority: { ...authority, generation: 2 }, approval }, marked],
    'a damaged authority': [{ authority: { generation: 'x' }, approval }, marked],
    'a damaged approval': [{ authority, approval: { ...approval, periods: [] } }, marked],
  };
  await reset();
  await athlete('amy', 100);
  for (const [name, [scoring, marker, liveIsOpen]] of Object.entries(cases)) {
    await db().recursiveDelete(lb.periodRef(LATER));
    await setScoring(scoring);
    await lb.periodRef(LATER).set({ periodKey: LATER, kind: 'month', status: 'open', ...marker });
    const before = (await lb.periodRef(LATER).get()).data();
    const live = await publicMonth(LIVE);
    const was = await total(LIVE, 'amy');
    const daysBefore = await dayTotal('amy', LATER);

    if (liveIsOpen) {
      await log('amy', `${LATER}-03`, workout([BENCH, 110 + Math.random(), 5]));
      await log('amy', `${LIVE}-04`, workout([BENCH, 150 + Math.random(), 5]));
    } else {
      // CR01.a: an indeterminate authority writes nothing private and hands
      // nothing over. The workouts themselves are saved, so nothing is lost.
      for (const [dateKey, kg] of [[`${LATER}-03`, 110], [`${LIVE}-04`, 150]]) {
        await assert.rejects(() => log('amy', dateKey, workout([BENCH, kg + Math.random(), 5])),
          (err) => err.indeterminate === true, name);
        assert.ok((await db().doc(`users/amy/workouts/${dateKey}`).get()).exists, `${name}: the workout is saved`);
      }
    }
    assert.equal(await guard.openBoard(LATER), false, name);
    assert.equal((await entriesOf(LATER)).size, 0, `${name}: nothing was scored`);
    assert.deepEqual((await lb.periodRef(LATER).get()).data(), before, `${name}: its marker is the same`);
    if (liveIsOpen) {
      assert.notEqual(await total(LIVE, 'amy'), was, `${name}: a good board still updates`);
      assert.ok(await dayTotal('amy', LATER) > 0, `${name}: the training is scored privately`);
    } else {
      assert.deepEqual(await publicMonth(LIVE), live, `${name}: the live board is the same`);
      assert.equal(await dayTotal('amy', LATER), daysBefore, `${name}: no private score moved`);
    }
  }
});

test('with no positive authority, a queued rebuild step and every private writer advance nothing', async () => {
  // CR01.a, the register's interleaving: approve, lose only the authority,
  // keep the approval, open an unmarked next month, then replay the trigger
  // and the queued worker. Also a negative and a disagreeing generation.
  await reset();
  await athlete('amy', 100);
  const approval = (await guard.activationRef().get()).data();
  for (const [name, authority] of [
    ['authority removed, approval kept', null],
    ['negative generation', { generation: -1, formulaVersion: NEW() }],
    ['authority and approval disagree', { generation: approval.generation + 1, formulaVersion: NEW() }],
  ]) {
    await setScoring({ authority, approval });
    await lb.periodRef(LATER).set({ periodKey: LATER, kind: 'month', status: 'open' });
    const dateKey = `${LATER}-07`;
    const data = workout([BENCH, 130 + Math.random(), 5]);
    await db().doc(`users/amy/workouts/${dateKey}`).set(data);
    await db().doc('profileRebuildJobs/amy').set({
      ...((await db().doc('profileRebuildJobs/amy').get()).data() || {}),
      status: 'queued', mode: 'full', phase: 'days', cursor: '', step: 40, generation: 9,
    });
    const before = JSON.stringify(await dump());
    const job = (await db().doc('profileRebuildJobs/amy').get()).data();
    const privateState = async () => JSON.stringify([
      (await lb.daysCol('amy').get()).docs.map((d) => [d.id, d.data()]),
      (await showcase.daysV2Col('amy').get()).docs.map((d) => d.id),
      (await showcase.stateV2Ref('amy').get()).data(),
    ]);
    const privateBefore = await privateState();
    for (const fn of [
      () => showcase.applyWorkoutDayTransactionally('amy', dateKey, data),
      () => showcase.applyWorkoutDayV2Transactionally('amy', dateKey, data),
      () => showcase.refreshV2Transactionally('amy', { bodyweight: true, sinceDateKey: dateKey }),
      () => lb.applyRequestForUser('amy', { dateKeys: [dateKey] }),
      () => lb.refreshAllTimeForUser('amy', 'test'),
      () => showcase.runRebuildFor('amy'),
      () => lb.runDailyLeaderboardMaintenance(Date.now()),
    ]) {
      await assert.rejects(fn, (err) => err.indeterminate === true, `${name}: ${fn}`);
    }
    assert.equal(await guard.openBoard(LATER), false, name);
    assert.equal(JSON.stringify(await dump()), before, `${name}: no board, marker or award moved`);
    assert.equal(await privateState(), privateBefore, `${name}: no private score moved`);
    assert.deepEqual((await db().doc('profileRebuildJobs/amy').get()).data(), job,
      `${name}: the job did not advance and was not restarted`);
    await db().doc('profileRebuildJobs/amy').delete();
  }
});

test('once replaced, a release changes nothing: not its functions, worker or commands', async () => {
  await ready();
  await switchAll();

  // The next release is rebuilt, approved and switched, using its real commands.
  v3Script('backfill_profile_showcase_v2.js', '--apply', '--force');
  v3Script('cutover_leaderboard_formula.js', '--apply', '--periods', PERIODS.join(','));
  assert.deepEqual(
    (({ generation, formulaVersion, previousFormula }) => ({ generation, formulaVersion, previousFormula }))(
      (await guard.authorityRef().get()).data()),
    { generation: 2, formulaVersion: V3, previousFormula: NEW() });

  // Its later board has one athlete, who then leaves. It is empty again.
  v3('log', 'amy', `${LATER}-02`, JSON.stringify(workout([BENCH, 100, 5])));
  assert.deepEqual(await formulasOn(LATER), [V3]);
  await setVisible('amy', false);
  const board = (await lb.periodRef(LATER).get()).data();
  assert.deepEqual([board.entryFormulaVersion, board.entryGeneration], [V3, 2]);
  assert.equal((await entriesOf(LATER)).size, 0);

  // Another athlete now qualifies, and the replaced release gets their event.
  const before = JSON.stringify(await dump());
  const dateKey = `${LATER}-05`;
  const data = workout([BENCH, 95, 5]);
  await db().doc(`users/bea/workouts/${dateKey}`).set(data);
  const privateDays = async () => JSON.stringify(
    (await lb.daysCol('bea').get()).docs.map((d) => [d.id, d.get('formulaVersion')]));
  const days = await privateDays();

  let failure;
  for (const fn of [
    () => showcase.applyWorkoutDayTransactionally('bea', dateKey, data),
    () => showcase.applyWorkoutDayV2Transactionally('bea', dateKey, data),
    () => showcase.refreshV2Transactionally('bea', { bodyweight: true, sinceDateKey: dateKey }),
    () => lb.applyRequestForUser('bea', { dateKeys: [dateKey] }),
    () => lb.refreshAllTimeForUser('bea', 'test'),
    () => ageFs.recomputeAthleteBoard('bea', LIVE),
    () => lb.runDailyLeaderboardMaintenance(Date.now()),
  ]) {
    await assert.rejects(fn, (err) => {
      assert.equal(err.superseded, true, err.stack);
      failure = err;
      return true;
    });
  }
  for (const p of [LATER, LIVE, 'all_time']) {
    await db().runTransaction(async (tx) => {
      const store = lb.leaderboardStore('bea', showcase.transactionReader(tx));
      await store.getLeaderboardVisible();
      await store.setEntry(p, { uid: 'bea', totalPointsUnits: 999999, formulaVersion: NEW() });
      await store.flush();
    });
  }
  assert.equal(await guard.openBoard(LATER), false);
  for (const fn of [
    () => cutover.approve(PERIODS),
    () => cutover.approve([...PERIODS, LATER]),
    () => cutover.switchBoard(LIVE),
    () => cutover.settleBoard(LIVE),
    () => cutover.publishLive(),
    () => baselines.restoreMonth({ months: { [CLOSED]: {} }, choices: {}, saved: {} }, CLOSED),
  ]) await refused(fn, /was replaced by lb2-agg2-re6-e1rm3 \(generation 2\)/);
  const cli = runScript('cutover_leaderboard_formula.js', ['--apply']);
  assert.equal(cli.code, 1, cli.out);
  assert.match(cli.out, /This release: superseded/);
  assert.match(cli.out, /REFUSED\. Nothing was changed/);

  assert.equal(JSON.stringify(await dump()), before, 'every board, marker and award is the same');
  assert.equal(await privateDays(), days, 'their private scores are the same');

  // The training is handed over, even while a job had already read past it.
  await db().doc('profileRebuildJobs/bea').set({
    ...(await db().doc('profileRebuildJobs/bea').get()).data(),
    status: 'running', mode: 'full', cursor: '9999-12-31', step: 50, generation: 7,
  });
  await showcase.handOverIfSuperseded('bea', failure);
  const handed = (await db().doc('profileRebuildJobs/bea').get()).data();
  assert.deepEqual([handed.status, handed.mode, handed.cursor, handed.generation], ['queued', 'full', '', 8]);
  // This release's worker leaves that job exactly as it is.
  await assert.rejects(() => showcase.runRebuildFor('bea'), (err) => err.superseded === true);
  assert.deepEqual((await db().doc('profileRebuildJobs/bea').get()).data(), handed);

  // The current release's worker finishes it.
  v3('worker', 'bea');
  assert.deepEqual([...(await entriesOf(LATER)).keys()], ['bea']);
  assert.deepEqual(await formulasOn(LATER), [V3]);
  assert.equal(await total(LATER, 'bea'), await dayTotal('bea', LATER), 'nothing was lost');
  assert.deepEqual((({ entryFormulaVersion: f, entryGeneration: g }) => [f, g])(
    (await lb.periodRef(LATER).get()).data()), [V3, 2]);
});

test('privacy still works in a replaced release, and with no usable authority', async () => {
  for (const scoring of [
    { authority: { generation: 2, formulaVersion: V3 }, approval: { generation: 1 } },
    { authority: { generation: 'damaged' } },
    {},
  ]) {
    await reset();
    for (const [uid, kg] of [['amy', 100], ['bea', 90]]) await athlete(uid, kg);
    const entry = (await entriesOf(CLOSED)).get('amy');
    await setScoring(scoring);
    await setVisible('amy', false);
    for (const p of [CLOSED, LIVE, 'all_time']) {
      assert.deepEqual([...(await entriesOf(p)).keys()], ['bea'], `${p} ${JSON.stringify(scoring)}`);
      assert.ok(!(await awards(p)).includes('amy'), `${p}: the awards no longer name them`);
    }
    await setVisible('amy', true);
    assert.deepEqual((await entriesOf(CLOSED)).get('amy'), entry, 'the exact entry is back');
  }
});

test('an approval refuses while last month is settling, and if a new board has just appeared', async () => {
  await ready();
  moveClock(startOf(NEXT) + 11 * HOUR);
  const nowMs = guard.clock.now();
  await refused(() => approveAll({ nowMs }), new RegExp(`${LIVE} is still settling on ${OLD}`));
  assert.deepEqual(guard.authorityFrom((await guard.authorityRef().get()).data()),
    { generation: 0, formulaVersion: guard.BASE_FORMULA }, 'still the bootstrapped generation 0');
  assert.equal((await cutover.inventory({ nowMs })).settling, LIVE);

  guard.clock.now = realNow;
  // A board that appears after the list was read, but before the approval.
  const far = nextPeriodKey(LATER);
  const listed = cutover.proposedPeriods(await cutover.inventory());
  const get = admin.firestore.Transaction.prototype.get;
  let added = false;
  // Every decision reads the whole activation history with one query.
  const isHistory = (ref) => ref.path === guard.authorityRef().path ||
    (ref._queryOptions && ref._queryOptions.collectionId === guard.ACTIVATION_COLLECTION);
  admin.firestore.Transaction.prototype.get = async function patched(ref) {
    if (!added && isHistory(ref)) {
      added = true;
      await lb.periodRef(far).set({ periodKey: far, kind: 'month', status: 'open' });
    }
    return get.call(this, ref);
  };
  try {
    await refused(() => cutover.approve(listed), new RegExp(`just been created: ${far}`));
  } finally {
    admin.firestore.Transaction.prototype.get = get;
  }
  assert.equal(added, true);
  assert.deepEqual(guard.authorityFrom((await guard.authorityRef().get()).data()),
    { generation: 0, formulaVersion: guard.BASE_FORMULA }, 'nothing was approved');
  assert.equal((await guard.activationRef().get()).exists, false);
});

// ── 2. Closed months (CR02) ─────────────────────────────────────────────────

test('late work still counts until noon on the 1st, with its age score on the last day', async () => {
  const noon = closingTime(LIVE);
  await ready();
  await switchAll();
  await db().doc('users/amy').update({ dob: `${Number(NEXT.slice(0, 4)) - 60}-${NEXT.slice(5)}-01` });
  moveClock(noon - 1);
  assert.equal(guard.phaseOf(LIVE), guard.Phase.SETTLING);
  const before = await total(LIVE, 'amy');
  await log('amy', `${LIVE}-02`, workout([BENCH, 160, 5], [SQUAT, 220, 5]));
  assert.ok(await total(LIVE, 'amy') > before, 'it was saved just before midnight');
  assert.equal(await total(LIVE, 'amy'), await dayTotal('amy', LIVE));
  // Their 60th birthday is on the 1st, so it is too late for last month.
  await ageFs.recomputeAthleteBoard('amy', LIVE);
  const aged = (await ageFs.ageEntryRef(LIVE, 'amy').get()).data();
  assert.equal(aged.rawTotalPointsUnits, await total(LIVE, 'amy'), 'the age score followed');
  assert.equal(aged.silverEligible, false);

  // Anything still waiting is reported while it can still be fixed.
  const at = guard.clock.now();
  await showcase.requestRebuildFor('cat', { mode: 'full', reason: 'test' });
  const out = await lb.runDailyLeaderboardMaintenance(at, {
    raw: async () => ({ counts: {}, failures: [] }), age: async () => ({}),
    settling: (nowMs) => lb.unsettledWork(nowMs),
  });
  assert.deepEqual([out.unsettled.periodKey, out.unsettled.jobs >= 1], [LIVE, true]);
  moveClock(noon);
  assert.equal(guard.phaseOf(LIVE), guard.Phase.CLOSED);
  assert.equal(await lb.unsettledWork(guard.clock.now()), null);
  const final = await total(LIVE, 'amy');
  await log('amy', `${LIVE}-02`, workout([BENCH, 180, 5], [SQUAT, 240, 5]));
  assert.equal(await total(LIVE, 'amy'), final, 'from noon, it is too late');
  assert.ok(await dayTotal('amy', LIVE) > final, 'but the training is kept');
});

test('two month ends later, nothing but privacy can change a closed month', async () => {
  await ready();
  await switchAll();
  for (const uid of ['amy', 'bea', 'cat']) await ageFs.recomputeAthleteBoard(uid, LIVE);
  const result = await publicMonth(LIVE);
  const won = await awards(LIVE);
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);

  let kg = 170;
  for (const at of [
    closingTime(LIVE), // the moment it closes
    startOf(LATER) + 3 * HOUR, // the second month end, while the next one settles
    startOf(LATER) + 20 * DAY,
    startOf(nextPeriodKey(LATER)) + 2 * DAY, // the third
  ]) {
    moveClock(at);
    kg += 10;
    const days = await dayTotal('amy', LIVE);
    const allTime = await total('all_time', 'amy');
    // Backdated: an edit, a new day, a deletion, a weigh-in and a new sex.
    await log('amy', `${LIVE}-01`, workout([BENCH, kg, 5], [SQUAT, kg + 60, 3]));
    await log('bea', `${LIVE}-09`, workout([BENCH, kg, 3]));
    await log('cat', `${LIVE}-01`, null);
    await weighInAndScore('bea', `${LIVE}-01`, 60 + kg / 10);
    await db().doc('users/bea').update({ sex: kg % 20 ? 'F' : 'M' });
    await retrying(() => showcase.refreshV2Transactionally('bea', { sex: true }));
    await retrying(() => showcase.runRebuildFor('bea'));
    // Whole rebuilds, direct updates and the nightly job.
    for (const uid of ['amy', 'bea', 'cat']) {
      await showcase.requestRebuildFor(uid, { mode: 'full', reason: 'test' });
      await retrying(() => showcase.runRebuildFor(uid));
      await retrying(() => lb.applyRequestForUser(uid, { dateKeys: [`${LIVE}-01`] }, at));
      await ageFs.recomputeAthleteBoard(uid, LIVE, at);
    }
    await ageFs.refreshAthleteAge('amy', 'dob-change', at);
    await lb.runDailyLeaderboardMaintenance(at);
    await db().runTransaction(async (tx) => {
      const store = lb.leaderboardStore('cat', showcase.transactionReader(tx), at);
      await store.getLeaderboardVisible();
      await store.setEntry(LIVE, { uid: 'cat', totalPointsUnits: 9999999, formulaVersion: NEW() });
      await store.flush();
    });
    await db().runTransaction(async (tx) => {
      const store = lb.leaderboardStore('amy', showcase.transactionReader(tx), at);
      await store.deleteEntry(LIVE);
      await store.flush();
    });
    // The commands, again.
    assert.deepEqual(await cutover.switchBoard(LIVE, { nowMs: at }),
      { periodKey: LIVE, closed: true, applied: false });
    assert.equal((await cutover.settleBoard(LIVE, { nowMs: at })).closed, true);
    await refused(() => cutover.approve([...PERIODS, CLOSED], { nowMs: at }), /completed month/);

    assert.deepEqual(await publicMonth(LIVE), result, new Date(at).toISOString());
    assert.equal(await awards(LIVE), won);
    assert.equal((await lb.periodRef(LIVE).get()).get('status'), 'closed', 'the nightly job labelled it');
    // The training still counts everywhere else.
    assert.notEqual(await dayTotal('amy', LIVE), days);
    assert.ok(await total('all_time', 'amy') > allTime);
  }

  // Privacy removes them, and returns their exact entry, not one rebuilt from
  // the training that has changed since.
  for (const uid of ['amy', 'bea']) {
    await setVisible(uid, false);
    assert.equal((await entriesOf(LIVE)).has(uid), false);
    assert.ok(!(await awards(LIVE)).includes(`"${uid}"`));
    await setVisible(uid, true);
    await retrying(() => showcase.runRebuildFor(uid));
    assert.deepEqual(await publicMonth(LIVE), result, `${uid} is back exactly as before`);
    assert.equal(await awards(LIVE), won);
    assert.equal((await archive.savedRef(uid).get()).exists, false);
  }
  // Deleting the account is permanent.
  const before = (await db().doc('users/cat').get()).data();
  await db().doc('users/cat').delete();
  await lb.handleVisibilityWrite('cat', before, null);
  assert.deepEqual([...(await entriesOf(LIVE)).keys()].sort(), ['amy', 'bea']);
});

test('opting out while a month settles, and returning after it closes, restores it exactly', async () => {
  await ready();
  await switchAll();
  const result = await publicMonth(LIVE);
  moveClock(startOf(NEXT) + 2 * HOUR);
  await setVisible('amy', false, guard.clock.now());
  assert.equal((await entriesOf(LIVE)).has('amy'), false);
  moveClock(startOf(NEXT) + 5 * DAY);
  await log('amy', `${LIVE}-01`, workout([BENCH, 190, 5]));
  await setVisible('amy', true, guard.clock.now());
  await retrying(() => showcase.runRebuildFor('amy'));
  assert.deepEqual(await publicMonth(LIVE), result);
});

test('a month that closed after activation can be repaired, with privacy changes at the same time', async () => {
  await ready();
  // A pre-closer installation approved the formula while these boards were
  // future periods. Its archived marker is repaired from the observed copy.
  // A closer-era month with no capture is provisional and must refuse repair.
  await guard.boardRef(NEXT).set({ periodKey: NEXT, kind: 'month', status: 'open' });
  await switchAll({ nowMs: Date.parse('2026-07-15T00:00:00Z') });
  const nowMs = startOf(LATER) + 5 * DAY;
  moveClock(nowMs);
  const result = await publicMonth(LIVE);

  // CR05.a: the copy is ONE committed moment, read at one read time. A choice
  // changed between its two reads is not part of it: it describes the moment
  // it started, in one attempt.
  const seen = [];
  const atStart = await baselines.capture({
    nowMs,
    betweenReads: async (attempt) => {
      seen.push(attempt);
      if (attempt === 1) await setVisible('cat', false, nowMs);
    },
  });
  assert.deepEqual(seen, [1]);
  assert.ok(atStart.months[LIVE].entries.cat, 'still in the month at that moment');
  assert.equal(atStart.saved.cat, undefined);
  assert.equal(atStart.choices.cat, baselines.Choice.SHOWN);
  // Made after they left, the copy has their saved entry and not the month's.
  const first = await baselines.capture({ nowMs });
  assert.equal(first.months[LIVE].entries.cat, undefined, 'they are not in the month');
  assert.ok(first.saved.cat[LIVE].entry, 'but their saved entry is in the copy');
  assert.equal(first.choices.cat, baselines.Choice.HIDDEN);
  assert.equal(first.openFrom, LATER);
  assert.ok(first.months[NEXT] === undefined || first.openFrom > NEXT);
  // The same when they return part-way: the moment before, then after.
  const stillHidden = await baselines.capture({
    nowMs, betweenReads: async (attempt) => attempt === 1 && setVisible('cat', true, nowMs),
  });
  assert.equal(stillHidden.months[LIVE].entries.cat, undefined);
  assert.ok(stillHidden.saved.cat[LIVE].entry);
  const second = await baselines.capture({ nowMs });
  assert.ok(second.months[LIVE].entries.cat);
  assert.equal(second.saved.cat, undefined);
  assert.equal(second.classes[LIVE], baselines.MonthClass.LEGACY);
  // While a withdrawal is still being cleaned up, no copy is made.
  await archive.pendingRef('zed').set({ uid: 'zed', periods: [LIVE], token: 'pending' });
  await refused(() => baselines.capture({ nowMs }), /withdrawal is still being cleaned up/);
  await archive.pendingRef('zed').delete();
  await setVisible('cat', true, nowMs);
  assert.deepEqual(await publicMonth(LIVE), result);

  // Damage the month, then repair it from the saved file, as the command does.
  const baseline = baselines.parse(baselines.serialize(second));
  const damage = async () => {
    await lb.entryRef(LIVE, 'amy').update({ totalPointsUnits: 1 });
    await lb.entryRef(LIVE, 'bea').delete();
    await lb.entryRef(LIVE, 'zed').set({ uid: 'zed', totalPointsUnits: 5, formulaVersion: NEW() });
    await lb.periodRef(LIVE).update({ entryFormulaVersion: OLD, entryGeneration: 9 });
  };
  await damage();
  const found = (await baselines.compare(baseline)).find((r) => r.periodKey === LIVE);
  assert.ok(found.differences.some((d) => d.what === 'formula marker'));
  await baselines.restoreMonth(baseline, LIVE, { nowMs });
  assert.deepEqual(await publicMonth(LIVE), result, 'it is exactly as it was, marker included');

  // Someone who has opted out since is never brought back.
  await damage();
  await setVisible('cat', false, nowMs);
  await baselines.restoreMonth(baseline, LIVE, { nowMs });
  assert.deepEqual([...(await entriesOf(LIVE)).keys()].sort(), ['amy', 'bea']);
  assert.ok(!(await awards(LIVE)).includes('"cat"'));
  await setVisible('cat', true, nowMs);
  assert.deepEqual(await publicMonth(LIVE), result);

  // A month is never repaired while it is live or settling.
  for (const at of [realNow(), startOf(NEXT) + 11 * HOUR]) {
    await refused(() => baselines.restoreMonth(baseline, LIVE, { nowMs: at }), /not a closed month/);
  }
  await refused(() => baselines.restoreMonth(baseline, '2001-01', { nowMs }), /not in this file/);
});

test('a closed month that had no awards never gains any, even when someone leaves and returns', async () => {
  await reset();
  for (const [uid, kg] of [['amy', 100], ['bea', 90]]) await athlete(uid, kg);
  await medalsFs.medalsRef(CLOSED).delete();
  const result = await publicMonth(CLOSED);
  for (const visible of [false, true]) {
    await setVisible('bea', visible);
    assert.equal((await medalsFs.medalsRef(CLOSED).get()).exists, false, `visible: ${visible}`);
  }
  assert.deepEqual(await publicMonth(CLOSED), result);
  assert.equal((await medalsFs.refreshMedals(CLOSED)).path, 'unchanged');
  // A live board still gets its first medals.
  await medalsFs.medalsRef(LIVE).delete();
  assert.equal((await medalsFs.refreshMedals(LIVE)).path, 'written');
});

// ── 3. A switch that was interrupted ────────────────────────────────────────

test('an interrupted switch is left to its closer, which switches and finalises it in one commit', async () => {
  await ready();
  await approveAll();
  // Saved while the board was held.
  await log('amy', `${LIVE}-07`, workout([BENCH, 140, 5]));
  const held = await publicMonth(LIVE);
  // The month ends, then closes. Read times are real, so its deadlines are
  // mapped onto real instants (leaderboard_closer.spec.js).
  const serverNow = async () => {
    const t = (await db().collection('zz').limit(1).get()).readTime.toMillis() + 1;
    await new Promise((r) => setTimeout(r, 30));
    return t;
  };
  const E = await serverNow();
  const C = await serverNow();
  const at = startOf(NEXT) + 3 * DAY;
  moveClock(at);
  // CR02.a: a workout saved after noon, dated in the closed month. It counts
  // for Bea's profile and All Time, never for that month.
  const beaAtNoon = await dayTotal('bea', LIVE);
  await log('bea', `${LIVE}-08`, workout([BENCH, 120, 5]));
  assert.ok(await dayTotal('bea', LIVE) > beaAtNoon, 'her personal data has it');
  await lb.runDailyLeaderboardMaintenance(at);
  assert.deepEqual(await publicMonth(LIVE), held, 'nothing incremental touches a closed month');

  const inv = await cutover.inventory({ nowMs: at });
  assert.equal(inv.closedSteps[LIVE], 'interrupted');
  assert.ok(cutover.recoveryState(inv).waiting.includes(`switch ${LIVE}`));
  await refused(() => cutover.switchBoard(LIVE, { nowMs: at }), /closer switches and finalises it/);
  const real = { ...closer.timing };
  closer.timing.endOf = () => E;
  closer.timing.closeOf = () => C;
  try {
    assert.equal((await closer.advance(LIVE)).status, closer.Status.FINAL);
  } finally {
    Object.assign(closer.timing, real);
  }
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
  // Amy's training saved while the board was held counts. Bea's day-three
  // workout does not.
  for (const uid of ['amy', 'cat']) assert.equal(await total(LIVE, uid), await dayTotal(uid, LIVE), uid);
  assert.equal(await total(LIVE, 'bea'), beaAtNoon, 'only what was saved before noon on the 1st');
  assert.ok((await guard.activationRef().get()).get('phases').settled[LIVE], 'recorded in the same commit');

  // It is now final like any other month.
  const result = await publicMonth(LIVE);
  await log('amy', `${LIVE}-07`, workout([BENCH, 200, 5]));
  assert.equal((await cutover.switchBoard(LIVE, { nowMs: at })).closed, true);
  assert.equal((await cutover.settleBoard(LIVE, { nowMs: at })).closed, true);
  assert.deepEqual(await publicMonth(LIVE), result);

  for (const p of [NEXT, 'all_time']) await cutover.switchBoard(p, { nowMs: at });
  for (const p of PERIODS) await cutover.settleBoard(p, { nowMs: at });
  await cutover.publishLive({ nowMs: at });
  assert.equal(cutover.recoveryState(await cutover.inventory({ nowMs: at })).state, 'switched');
});

test('if the second month end passes first, it lapses: it keeps its result, and the rest can finish', async () => {
  await ready();
  await approveAll();
  const old = await publicMonth(LIVE);
  const at = startOf(LATER) + 2 * HOUR;
  moveClock(at);
  await refused(() => cutover.switchBoard(LIVE, { nowMs: at }), /its closer could not finish it/);
  for (const p of [NEXT, 'all_time']) {
    await cutover.switchBoard(p, { nowMs: at });
    await cutover.settleBoard(p, { nowMs: at });
  }
  await cutover.publishLive({ nowMs: at });
  const state = cutover.recoveryState(await cutover.inventory({ nowMs: at }));
  assert.deepEqual([state.state, state.lapsed, state.waiting], ['switched', [LIVE], []]);
  assert.deepEqual(await publicMonth(LIVE), old);
  assert.deepEqual(await formulasOn('all_time'), [NEW()]);
});

test('a month that switched before it closed is only recorded, never scored again', async () => {
  await ready();
  await approveAll();
  await cutover.switchBoard(LIVE); // then the command stopped
  const result = await publicMonth(LIVE);
  const at = startOf(LATER) + 5 * DAY; // even long after
  moveClock(at);
  await log('amy', `${LIVE}-01`, workout([BENCH, 210, 5]));
  assert.deepEqual(await cutover.switchBoard(LIVE, { nowMs: at }),
    { periodKey: LIVE, closed: true, applied: false });
  assert.ok((await guard.activationRef().get()).get('phases').settled[LIVE]);
  assert.deepEqual(await publicMonth(LIVE), result);
});

// ── 4. One formula per total ────────────────────────────────────────────────

test('a total that would mix formulas is not published, and a rebuild puts it right', async () => {
  await reset();
  await athlete('amy', 100);
  const before = await publicMonth(LIVE);
  // Another release scored one of their days.
  await lb.daysCol('amy').doc(`${LIVE}-01`).update({ formulaVersion: OLD, totalPointsUnits: 5 });
  const data = workout([BENCH, 130, 5]);
  await db().doc(`users/amy/workouts/${LIVE}-06`).set(data);
  await retrying(() => showcase.applyWorkoutDayV2Transactionally('amy', `${LIVE}-06`, data));
  const r = await retrying(() => lb.applyForWorkout('amy', `${LIVE}-06`));
  assert.equal(r.path, 'queued');
  assert.deepEqual(await publicMonth(LIVE), before, 'nothing was published');
  assert.equal((await db().doc('profileRebuildJobs/amy').get()).get('mode'), 'full');

  await retrying(() => showcase.runRebuildFor('amy'));
  const days = (await lb.daysCol('amy').where('periodKey', '==', LIVE).get()).docs;
  assert.deepEqual([...new Set(days.map((d) => d.get('formulaVersion')))], [NEW()]);
  assert.equal(days.length, 2);
  assert.equal(await total(LIVE, 'amy'), await dayTotal('amy', LIVE), 'both days count');
});
