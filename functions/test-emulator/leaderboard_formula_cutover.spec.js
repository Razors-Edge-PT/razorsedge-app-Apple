'use strict';

// One formula per board, against the Firestore emulator.
//
// Deploying a new formula must publish nothing, never mix formulas on a board
// and never change a completed month. Only the authorised cut-over may approve
// a formula and switch a board to it: the whole board at once, with its age
// entries, silver and medals.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const admin = require('firebase-admin');

const { activateScoring } = require('./helpers/activation');
const { nextPeriodKey } = require('../leaderboard/monthly_performance');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const SQUAT = 'heeBViVINHO6tUScSd6y';
const OLD = 'lb2-agg2-re4-e1rm1';
const OLDER = 'lb2-agg2-re3-e1rm1';
const CLOSED = '2026-08';

let showcase;
let lb;
let ageFs;
let medalsFs;
let cutover;
let guard;
let reducer;
let archive;
let LIVE;
let NEXT;
let LATER;

test.before(() => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'run through `npm run test:emulator`');
  if (!admin.apps.length) {
    admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'rules-test' });
  }
  showcase = require('../showcase/firestore_store');
  lb = require('../leaderboard/firestore_store');
  ageFs = require('../leaderboard/age_firestore');
  medalsFs = require('../leaderboard/medals_firestore');
  cutover = require('../leaderboard/cutover');
  guard = require('../leaderboard/board_formula');
  reducer = require('../leaderboard/reducer');
  archive = require('../leaderboard/archive');
  LIVE = lb.currentPeriodKey();
  NEXT = nextPeriodKey(LIVE);
  LATER = nextPeriodKey(NEXT);
});

const db = () => admin.firestore();
const NEW = () => reducer.LEADERBOARD_FORMULA_VERSION;

/**
 * The cut-over reads every account, so each test starts with none. Scoring is
 * live, so the athletes it creates have entries. makeOld() then turns that
 * into what the last release left behind.
 */
async function reset() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.GCLOUD_PROJECT || 'rules-test';
  const res = await fetch(
    `http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.equal(res.status, 200, 'emulator data cleared');
  await activateScoring();
}

/** Approves the proposed boards, as the first --apply does. */
async function approveAll(options) {
  return cutover.approve(cutover.proposedPeriods(await cutover.inventory(options)), options);
}

/** The emulator can close a transaction under contention. Production retries. */
async function retrying(fn) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const closed = /Transaction is invalid or closed|Transaction lock timeout|ABORTED|contention/i
        .test(String(err && err.message));
      if (!closed || attempt >= 6) throw err;
    }
  }
}

const workout = (...rows) => ({
  exercises: rows.map(([exerciseId, weight, reps]) => ({
    exerciseId, name: 'x', sets: [{ weight, reps }],
  })),
});

/** What showcaseOnWorkoutWrite and the rebuild worker do for one write. */
async function log(uid, dateKey, data) {
  await db().collection('users').doc(uid).collection('workouts').doc(dateKey).set(data);
  const v2 = await retrying(() => showcase.applyWorkoutDayV2Transactionally(uid, dateKey, data));
  if (v2.changed && v2.path !== 'queued') await retrying(() => lb.applyForWorkout(uid, dateKey));
  await retrying(() => showcase.runRebuildFor(uid));
  await retrying(() => lb.refreshAllTimeForUser(uid, 'test'));
}

async function athlete(uid, bench, extra) {
  await db().collection('users').doc(uid).set({ sex: 'M', dob: '1980-05-01', ...extra });
  await db().collection('users_public').doc(uid).set({ username: uid });
  await db().collection('users').doc(uid).collection('weights').add({
    weight: 90, unit: 'kg', tod: 'am',
    // Before every workout here: a set with no earlier weigh-in scores nothing.
    timestamp: admin.firestore.Timestamp.fromMillis(Date.UTC(2024, 0, 1)),
  });
  await log(uid, `${CLOSED}-05`, workout([BENCH, bench, 5]));
  await log(uid, `${LIVE}-01`, workout([BENCH, bench, 5], [SQUAT, bench + 40, 3]));
}

const entriesOf = async (p) => {
  const q = await lb.periodRef(p).collection('entries').get();
  return new Map(q.docs.map((d) => [d.id, d.data()]));
};
const formulasOn = async (p) =>
  [...new Set([...(await entriesOf(p)).values()].map((e) => e.formulaVersion))].sort();

/**
 * Puts [periods] back to how the last release left them, with nothing approved
 * for this formula: the moment after a deploy.
 */
async function makeOld(periods) {
  for (const p of periods) {
    for (const [uid, e] of await entriesOf(p)) {
      const scale = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, Math.round(v * 1.05)]));
      const field = p === 'all_time' ? 'categoryBestUnits' : 'categoryTotalsUnits';
      const units = scale(e[field]);
      const { medalRankKeysOf } = require('../leaderboard/medals');
      await lb.entryRef(p, uid).update({
        formulaVersion: OLD,
        [field]: units,
        totalPointsUnits: Object.values(units).reduce((s, v) => s + v, 0),
        medalRankKeys: medalRankKeysOf(uid, units, e.categoryDateKeys),
      });
    }
    await lb.periodRef(p).set({
      periodKey: p,
      kind: p === 'all_time' ? 'allTime' : 'month',
      status: p === CLOSED ? 'closed' : 'open',
      formulaVersion: OLD,
      [guard.BOARD_FORMULA_FIELD]: admin.firestore.FieldValue.delete(),
    }, { merge: true });
  }
  await guard.activationRef().delete();
  for (const p of periods) {
    assert.deepEqual(await formulasOn(p), [OLD]);
    await medalsFs.refreshMedals(p);
  }
}

/** Every document under the paths a cut-over could touch. */
async function dump() {
  const out = {};
  const add = async (q) => {
    for (const d of (await q.get()).docs) out[d.ref.path] = d.data();
  };
  for (const c of ['leaderboards', 'leaderboardsAge', 'leaderboardMedals']) await add(db().collection(c));
  await add(db().collectionGroup('entries'));
  return JSON.parse(JSON.stringify(out));
}

/** Midday in Auckland on [day] ('01' to '28') of the live month. */
const liveDay = (day) => Date.parse(`${LIVE}-${day}T00:00:00Z`);

const pointerOf = async (p) => (await lb.periodRef(p).get()).get(guard.BOARD_FORMULA_FIELD);
const total = async (p, uid) => (await lb.entryRef(p, uid).get()).get('totalPointsUnits');

/** The athlete's monthly total, straight from their day scores. */
async function dayTotal(uid, p) {
  const days = (await lb.daysCol(uid).where('periodKey', '==', p).get()).docs.map((d) => d.data());
  return days.reduce((s, d) => s + d.totalPointsUnits, 0);
}

// ── Holding ─────────────────────────────────────────────────────────────────

test('after a deploy, training and rebuilds change no standing, live or completed', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  const boards = [LIVE, 'all_time', CLOSED];
  await makeOld(boards);
  const before = new Map();
  for (const p of boards) before.set(p, JSON.stringify([...(await entriesOf(p))]));

  // An edit to a completed month, a new session, then a full rebuild: each one
  // re-sums months and all time for this one athlete.
  await log('amy', `${CLOSED}-05`, workout([BENCH, 140, 5]));
  await log('amy', `${LIVE}-02`, workout([BENCH, 150, 5]));
  await showcase.requestRebuildFor('amy', { mode: 'full', reason: 'test' });
  await showcase.runRebuildFor('amy');
  await lb.refreshAllTimeForUser('amy', 'test');

  for (const p of boards) {
    assert.equal(JSON.stringify([...(await entriesOf(p))]), before.get(p), `${p} is unchanged`);
    assert.deepEqual(await formulasOn(p), [OLD]);
  }
  // The private scores did move on, so the athlete is ready for the cut-over.
  const day = (await lb.daysCol('amy').doc(`${LIVE}-02`).get()).data();
  assert.equal(day.formulaVersion, NEW());
  assert.equal((await lb.stateRef('amy').get()).get('formulaVersion'), NEW());
});

test('a deploy opens nothing: not a new month, an old one, an emptied board or an unlabelled one', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await makeOld([LIVE, 'all_time', CLOSED]);

  // Months that never had a board: one long over, and one still to come.
  for (const p of ['2025-11', NEXT]) {
    await log('amy', `${p}-03`, workout([BENCH, 120, 5]));
    assert.ok((await dayTotal('amy', p)) > 0, `${p}: the private score is kept`);
    assert.equal((await entriesOf(p)).size, 0, p);
    assert.equal((await lb.periodRef(p).get()).exists, false, `${p}: no board is created`);
  }

  // An entry with no formula version, on a board whose document is missing.
  await lb.entryRef(LATER, 'zed').set({ uid: 'zed', totalPointsUnits: 5 });
  await log('amy', `${LATER}-04`, workout([BENCH, 120, 5]));
  assert.deepEqual([...(await entriesOf(LATER)).keys()], ['zed']);
  assert.equal((await lb.periodRef(LATER).get()).exists, false);

  // The last athlete leaves both live boards, then one returns and trains.
  for (const uid of ['amy', 'bea']) await setVisible(uid, false);
  for (const p of [LIVE, 'all_time']) assert.equal((await entriesOf(p)).size, 0, `${p} is empty`);
  await setVisible('amy', true);
  await showcase.runRebuildFor('amy');
  await log('amy', `${LIVE}-04`, workout([BENCH, 130, 5]));
  await lb.reconcileDeps(Date.now()).openLiveBoards();
  for (const p of [LIVE, 'all_time']) {
    assert.equal((await entriesOf(p)).size, 0, `${p}: coming back adds nothing`);
    assert.equal(await pointerOf(p), undefined, `${p} stays unmarked`);
    await medalsFs.refreshMedals(p);
    const medals = (await medalsFs.medalsRef(p).get()).data();
    assert.equal(medals.formulaVersion, OLD, `${p}: an empty board keeps its medals' formula`);
  }
  assert.equal((await lb.stateRef('amy').get()).get('formulaVersion'), NEW(), 'and she is ready');

  // Nothing here looks like a switch, and the cut-over still includes her.
  const inv = await cutover.inventory();
  assert.equal(cutover.recoveryState(inv).state, 'not-started');
  await approveAll();
  for (const p of [LIVE, NEXT, LATER, 'all_time']) {
    assert.equal((await cutover.switchBoard(p)).applied, true, p);
    assert.deepEqual([...(await entriesOf(p)).keys()], ['amy'], p);
    assert.deepEqual(await formulasOn(p), [NEW()], p);
  }
  assert.equal((await entriesOf('2025-11')).size, 0, 'a completed month gains nothing');
});

test('a damaged approval opens nothing', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE, 'all_time']);
  const good = { formulaVersion: NEW(), firstMonth: LIVE, periods: [LIVE, 'all_time'] };
  for (const bad of [
    { ...good, formulaVersion: OLD },
    { ...good, firstMonth: 'all_time' },
    { ...good, periods: 'all_time' },
    { ...good, periods: [LIVE] },
    { ...good, periods: ['all_time'] },
    { ...good, periods: [CLOSED, LIVE, 'all_time'] },
  ]) {
    await guard.activationRef().set(bad);
    assert.equal((await guard.boardStateOf(LATER)).state, 'held', JSON.stringify(bad));
    await assert.rejects(() => cutover.switchBoard(LIVE), /not approved/);
    await assert.rejects(() => cutover.approve([LIVE, NEXT, 'all_time']), /damaged/);
    assert.equal(cutover.recoveryState(await cutover.inventory()).state, 'unclear');
  }
  assert.deepEqual(await formulasOn(LIVE), [OLD]);
});

test('nothing is remembered between transactions, so a later switch stops this code at once', async () => {
  await reset();
  await athlete('amy', 100);
  assert.equal((await guard.boardStateOf(LIVE)).state, 'open');
  const before = JSON.stringify([...(await entriesOf(LIVE))]);
  // A later release switches the board while this instance is still running.
  await lb.periodRef(LIVE).update({ [guard.BOARD_FORMULA_FIELD]: 'lb2-agg2-re6-e1rm3' });
  await guard.activationRef().set({
    formulaVersion: NEW(), firstMonth: '2000-01', periods: ['2000-01', LIVE, 'all_time'],
  });
  await log('amy', `${LIVE}-02`, workout([BENCH, 160, 5]));
  assert.equal(JSON.stringify([...(await entriesOf(LIVE))]), before);
});

// ── Completed months ────────────────────────────────────────────────────────

/** Saves the choice, then runs what leaderboardOnVisibilityWrite does. */
async function setVisible(uid, visible, nowMs) {
  const ref = db().collection('users').doc(uid);
  const before = (await ref.get()).data();
  await ref.update({ leaderboardVisible: visible });
  return lb.handleVisibilityWrite(uid, before, (await ref.get()).data(), nowMs || Date.now());
}

/** Everything public about the completed month. */
async function completedMonth() {
  const all = await dump();
  return Object.fromEntries(Object.entries(all).filter(([k]) => k.split('/')[1] === CLOSED));
}

/** The awards alone: a refresh may renumber and restamp the snapshot. */
async function awards(p) {
  return JSON.stringify((await medalsFs.medalsRef(p).get()).get('categories'));
}

test('a completed month never changes with training, on either side of the switch', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await makeOld([LIVE, 'all_time', CLOSED]);
  const before = await completedMonth();

  const changeHistory = async (kg) => {
    await log('bea', `${CLOSED}-05`, workout([BENCH, kg, 5])); // edited
    await log('bea', `${CLOSED}-06`, workout([SQUAT, 200, 5])); // added late
    await log('amy', `${CLOSED}-05`, workout()); // her only workout, deleted
    assert.equal(await dayTotal('amy', CLOSED), 0, 'she has nothing left to score there');
    for (const uid of ['amy', 'bea']) {
      await showcase.requestRebuildFor(uid, { mode: 'full', reason: 'test' });
      await showcase.runRebuildFor(uid);
    }
    await medalsFs.refreshMedals(CLOSED);
  };
  await changeHistory(150);
  assert.deepEqual(await completedMonth(), before, 'after the deploy');

  await approveAll();
  for (const p of [LIVE, NEXT, 'all_time']) await cutover.switchBoard(p);
  await changeHistory(170);
  assert.deepEqual(await completedMonth(), before, 'after the switch');
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
});

test('opting out leaves a completed month, and opting back in restores exactly what was there', async () => {
  for (const stage of ['before the switch', 'after the switch']) {
    await reset();
    await athlete('amy', 100);
    await athlete('bea', 90);
    await makeOld([LIVE, 'all_time', CLOSED]);
    // Her age score and silver, as that month ended.
    await ageFs.ageEntryRef(CLOSED, 'amy').set({ uid: 'amy', adjustedTotalUnits: 777, silverEligible: true });
    await ageFs.ageBoardRef(CLOSED).set({ silverUids: ['amy'] });
    if (stage === 'after the switch') {
      await approveAll();
      for (const p of [LIVE, NEXT, 'all_time']) await cutover.switchBoard(p);
    }
    const before = await completedMonth();
    const won = await awards(CLOSED);
    assert.match(won, /amy/);

    await setVisible('amy', false);
    assert.deepEqual([...(await entriesOf(CLOSED)).keys()], ['bea'], stage);
    assert.equal((await ageFs.ageEntryRef(CLOSED, 'amy').get()).exists, false);
    assert.deepEqual((await ageFs.ageBoardRef(CLOSED).get()).get('silverUids'), []);
    assert.doesNotMatch(JSON.stringify(await dump()), /amy/, `${stage}: nothing public names her`);

    // While hidden she edits that month. Her original result still comes back.
    await log('amy', `${CLOSED}-05`, workout([BENCH, 200, 5]));
    assert.equal((await entriesOf(CLOSED)).has('amy'), false, 'hidden stays hidden');

    await setVisible('amy', true);
    await showcase.runRebuildFor('amy');
    const after = await completedMonth();
    const medals = `leaderboardMedals/${CLOSED}`;
    assert.equal(await awards(CLOSED), won, `${stage}: the awards are the same`);
    assert.equal(after[medals].formulaVersion, OLD);
    delete after[medals];
    delete before[medals];
    assert.deepEqual(after, before, `${stage}: entry, age score and silver`);
    assert.equal((await archive.savedRef('amy').get()).exists, false, 'the copy is gone');
  }
});

test('a copy is never restored for someone hidden, or onto a board that has changed formula', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE, 'all_time', CLOSED]);
  await setVisible('amy', false);
  assert.ok((await archive.savedRef('amy').get()).exists);
  assert.deepEqual(await archive.restoreArchivedEntries('amy'), []);
  assert.equal((await entriesOf(CLOSED)).size, 0);
  assert.ok((await archive.savedRef('amy').get()).exists, 'and it is kept for later');

  await lb.periodRef(CLOSED).update({ [guard.BOARD_FORMULA_FIELD]: OLDER });
  await setVisible('amy', true);
  assert.equal((await entriesOf(CLOSED)).size, 0);
});

test('a late opt-out or deletion event never undoes a newer choice', async () => {
  await reset();
  await athlete('amy', 100);
  const before = await dump();
  assert.equal(await lb.withdrawUser('amy', Date.now(), { skipPublish: true }), null);
  const user = (await db().collection('users').doc('amy').get()).data();
  assert.equal(await lb.handleVisibilityWrite('amy', user, null, Date.now()), 'ignored');
  assert.deepEqual(await dump(), before);
});

test('deleting an account removes it from completed months too, and keeps no copy', async () => {
  // The app deletes the workouts, then users/{uid}, then users_public/{uid}.
  // Either of the last two events can be the first to arrive.
  for (const first of ['private', 'public']) {
    await reset();
    await athlete('amy', 100);
    await athlete('bea', 90);
    await makeOld([LIVE, 'all_time', CLOSED]);
    await archive.savedRef('amy').set({ boards: { '2026-07': { entry: { uid: 'amy' } } } });

    const ref = db().collection('users').doc('amy');
    for (const d of (await ref.collection('workouts').get()).docs) {
      await d.ref.delete();
      await showcase.applyWorkoutDayV2Transactionally('amy', d.id, null);
      await lb.applyForWorkout('amy', d.id);
    }
    assert.ok((await entriesOf(CLOSED)).has('amy'), 'deleting workouts alone changes nothing there');
    const user = (await ref.get()).data();
    await ref.delete();
    await db().collection('users_public').doc('amy').delete();

    const result = first === 'private'
      ? await lb.handleVisibilityWrite('amy', user, null, Date.now())
      : await lb.handlePublicProfileWrite('amy', { username: 'amy' }, null);
    assert.equal(result, 'deleted', first);
    for (const p of [LIVE, 'all_time', CLOSED]) {
      assert.deepEqual([...(await entriesOf(p)).keys()], ['bea'], `${first}: ${p}`);
    }
    assert.doesNotMatch(JSON.stringify(await dump()), /amy/, first);
    assert.equal((await archive.savedRef('amy').get()).exists, false, `${first}: no copy`);
  }
});

// ── Other effects of a held board ───────────────────────────────────────────

test('opting out still removes every entry, and keeps everyone else\'s medals', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  const boards = [LIVE, 'all_time', CLOSED];
  await makeOld(boards);

  await db().collection('users').doc('amy').update({ leaderboardVisible: false });
  await lb.withdrawUser('amy', Date.now(), { skipPublish: true });

  for (const p of boards) {
    assert.deepEqual([...(await entriesOf(p)).keys()], ['bea'], p);
    const medals = (await medalsFs.medalsRef(p).get()).data();
    assert.equal(medals.formulaVersion, OLD, `${p} medals stay on the board's formula`);
    assert.equal(medals.rePointsFormulaVersion, 4);
    assert.deepEqual(medals.categories.horizontalPress.map((m) => m.uid), ['bea']);
  }
  // Coming back cannot put a new-formula entry on an old board.
  await db().collection('users').doc('amy').update({ leaderboardVisible: true });
  await showcase.requestRebuildFor('amy', { mode: 'leaderboard', reason: 'visible' });
  await showcase.runRebuildFor('amy');
  for (const p of boards) assert.deepEqual([...(await entriesOf(p)).keys()], ['bea'], p);
});

test('an entry left on an even older formula does not change which medals are kept', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([CLOSED]);
  await lb.entryRef(CLOSED, 'gone').set({ uid: 'gone', totalPointsUnits: 1, formulaVersion: OLDER });
  await medalsFs.refreshMedals(CLOSED);
  const medals = (await medalsFs.medalsRef(CLOSED).get()).data();
  assert.equal(medals.formulaVersion, OLD);
  assert.deepEqual(medals.categories.horizontalPress.map((m) => m.uid), ['amy']);
});

test('a held month keeps its age score, name updates included', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE]);
  const total0 = await total(LIVE, 'amy');
  // The age entry as the last release left it: in step with the old entry.
  await ageFs.ageEntryRef(LIVE, 'amy').set({
    uid: 'amy', periodKey: LIVE, username: 'amy', photoURL: null,
    ageModelVersion: require('../leaderboard/age').AGE_MODEL_VERSION,
    leaderboardFormulaVersion: OLD, ageComplete: true,
    adjustedTotalUnits: 1234567, adjustedCategoryUnits: { horizontalPress: 1234567 },
    rawTotalPointsUnits: total0, tieBreakDateKey: `${LIVE}-01`, silverEligible: false,
  });
  await lb.entryRef(LIVE, 'amy').update({ username: 'amy2' });
  await ageFs.recomputeAthleteBoard('amy', LIVE);
  const a = (await ageFs.ageEntryRef(LIVE, 'amy').get()).data();
  assert.equal(a.ageComplete, true, 'still on the age board');
  assert.equal(a.adjustedTotalUnits, 1234567);
  assert.equal(a.username, 'amy2');

  // It must never protect a result that no longer describes the entry.
  await lb.entryRef(LIVE, 'amy').update({ totalPointsUnits: total0 + 1 });
  await ageFs.recomputeAthleteBoard('amy', LIVE);
  assert.equal((await ageFs.ageEntryRef(LIVE, 'amy').get()).get('ageComplete'), false);
});

test('the nightly job prepares athletes on a held board once, not every night', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await makeOld([LIVE, 'all_time']);
  await lb.stateRef('bea').set({ formulaVersion: OLD });
  // An entry that names no formula must be found as well.
  await lb.entryRef(LIVE, 'bea').update({ formulaVersion: admin.firestore.FieldValue.delete() });
  await lb.entryRef('all_time', 'bea').update({ formulaVersion: admin.firestore.FieldValue.delete() });
  const stale = () => lb.reconcileDeps(Date.now()).listStaleUids(100);
  assert.deepEqual(await stale(), ['bea'], 'amy is already built');
  assert.deepEqual(
    (await guard.heldBoards([LIVE, 'all_time', '2025-11'])).map((b) => b.periodKey),
    [LIVE, 'all_time'],
    'a completed month is never waiting',
  );
  await showcase.requestRebuildFor('bea', { mode: 'full', reason: 'stale-formula' });
  await showcase.runRebuildFor('bea');
  assert.deepEqual(await stale(), []);
  assert.equal((await entriesOf(LIVE)).get('amy').formulaVersion, OLD, 'being ready changes no standing');
});

// ── The cut-over ────────────────────────────────────────────────────────────

test('one athlete who is not ready blocks the whole board, and nothing is written', async () => {
  const cases = {
    'not rebuilt on': (uid) => lb.stateRef(uid).set({ formulaVersion: OLD }),
    'a rebuild is still running': (uid) => showcase.requestRebuildFor(uid, { mode: 'full', reason: 't' }),
    'the last rebuild failed': (uid) => showcase.jobRef(uid).set({ status: 'error', generation: 9, step: 9 }),
    [`the score for ${LIVE}-01 is on`]: (uid) => lb.daysCol(uid).doc(`${LIVE}-01`).update({ formulaVersion: OLD }),
  };
  for (const [reason, breakIt] of Object.entries(cases)) {
    await reset();
    await athlete('amy', 100);
    await athlete('idle', 80);
    await makeOld([LIVE, 'all_time']);
    await approveAll();
    await breakIt('idle');
    const before = await dump();

    const preview = await cutover.previewBoard(LIVE);
    assert.equal(preview.blockers.length, 1, reason);
    assert.equal(preview.blockers[0].uid, 'idle');
    assert.ok(preview.blockers[0].reason.startsWith(reason), preview.blockers[0].reason);
    assert.equal((await cutover.switchBoard(LIVE)).applied, false);
    assert.deepEqual(await dump(), before, `${reason}: nothing written`);
  }
});

test('a profile still on another formula blocks all time', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE, 'all_time']);
  await db().collection('users_showcase').doc('amy').update({ 'profileShowcaseV2.e1rmFormulaVersion': 1 });
  const plan = await cutover.previewBoard('all_time');
  assert.deepEqual(plan.blockers, [{ uid: 'amy', reason: 'the profile is on another formula' }]);
  assert.deepEqual((await cutover.previewBoard(LIVE)).blockers, [], 'the month does not need it');
});

test('a switch replaces entries, age, silver, medals and marker; a second run does nothing', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await athlete('idle', 60); // inactive since, and still included
  await athlete('hidden', 200);
  await db().collection('users').doc('newbie').set({ sex: 'M' }); // never trained
  await makeOld([LIVE, 'all_time', CLOSED]);
  await approveAll();
  // Opted out, but something left their entries behind.
  await db().collection('users').doc('hidden').update({ leaderboardVisible: false });
  // On the board, but their training is gone.
  await lb.entryRef(LIVE, 'ghost').set({ uid: 'ghost', totalPointsUnits: 9, formulaVersion: OLDER });
  const closedBefore = JSON.stringify([...(await entriesOf(CLOSED))]);
  const daysBefore = JSON.stringify((await lb.daysCol('amy').get()).docs.map((d) => d.data()));
  const dry = await dump();
  assert.equal((await cutover.previewBoard(LIVE)).applied, undefined);
  assert.deepEqual(await dump(), dry, 'a dry run writes nothing');

  for (const p of [LIVE, 'all_time']) {
    const plan = await cutover.switchBoard(p);
    assert.equal(plan.applied, true);
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.none.hidden, 1);
    assert.equal(plan.none['no-training'], 1);

    const entries = await entriesOf(p);
    assert.deepEqual([...entries.keys()].sort(), ['amy', 'bea', 'idle']);
    assert.deepEqual(await formulasOn(p), [NEW()]);
    assert.equal(await pointerOf(p), NEW());
    const board = (await lb.periodRef(p).get()).data();
    assert.ok(board.previousEntryFormulas.includes(OLD));
    assert.equal(board.status, 'open');

    const medals = (await medalsFs.medalsRef(p).get()).data();
    assert.equal(medals.formulaVersion, NEW());
    assert.deepEqual(medals.categories.horizontalPress.map((m) => m.uid), ['amy', 'bea', 'idle']);
    assert.equal((await medalsFs.refreshMedals(p)).path, 'unchanged', 'the trigger agrees');

    const ages = (await ageFs.ageBoardRef(p).collection('entries').get()).docs.map((d) => d.data());
    assert.deepEqual(ages.map((a) => a.uid).sort(), ['amy', 'bea', 'idle']);
    for (const a of ages) {
      assert.equal(a.ageComplete, true);
      assert.equal(a.leaderboardFormulaVersion, NEW());
      assert.equal(a.rawTotalPointsUnits, entries.get(a.uid).totalPointsUnits);
      assert.equal(await ageFs.recomputeAthleteBoard(a.uid, p), 'unchanged', 'the trigger agrees');
    }
    assert.equal((await ageFs.ageBoardRef(p).get()).get('rankedCount'), 3);
  }
  for (const uid of ['amy', 'bea', 'idle']) {
    assert.equal(await total(LIVE, uid), await dayTotal(uid, LIVE), `${uid} matches their day scores`);
  }

  // A completed month is untouched, and so is everything private.
  assert.equal(JSON.stringify([...(await entriesOf(CLOSED))]), closedBefore);
  assert.equal(await pointerOf(CLOSED), undefined);
  assert.equal(JSON.stringify((await lb.daysCol('amy').get()).docs.map((d) => d.data())), daysBefore);

  const settled = await dump();
  for (const p of [LIVE, 'all_time']) {
    const again = await cutover.switchBoard(p);
    assert.equal(again.applied, false);
    assert.equal(cutover.isSettled(again), true);
  }
  assert.deepEqual(await dump(), settled);

  // Ordinary training works again.
  const was = await total(LIVE, 'amy');
  await log('amy', `${LIVE}-02`, workout([BENCH, 110, 5]));
  assert.ok((await total(LIVE, 'amy')) > was);
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
});

test('silver and age stay correct for an athlete over 60', async () => {
  await reset();
  await athlete('sage', 230, { dob: '1950-01-01' });
  for (let d = 2; d <= 9; d += 1) await log('sage', `${LIVE}-0${d}`, workout([BENCH, 230, 5], [SQUAT, 300, 5]));
  await makeOld([LIVE, 'all_time']);
  await approveAll();
  // A set day. An age score is incomplete while any of its workouts is dated
  // after today, so on the real date this would fail until the 9th.
  const nowMs = liveDay('28');
  for (const p of [LIVE, 'all_time']) {
    await cutover.switchBoard(p, { nowMs });
    const a = (await ageFs.ageEntryRef(p, 'sage').get()).data();
    const expected = require('../leaderboard/age')
      .silverEligible('1950-01-01', ageFs.todayKeyOf(nowMs), p, await total(p, 'sage'));
    assert.equal(expected, true, 'this athlete earns silver');
    assert.equal(a.silverEligible, expected);
    assert.deepEqual((await ageFs.ageBoardRef(p).get()).get('silverUids'), ['sage']);
    assert.ok(a.adjustedTotalUnits > a.rawTotalPointsUnits, 'the age factor applies');
    assert.equal(await ageFs.recomputeAthleteBoard('sage', p, nowMs), 'unchanged', 'live scoring agrees');
  }
});

test('a workout dated in the future leaves only the age score incomplete, as live scoring does', async () => {
  await reset();
  await athlete('sage', 230, { dob: '1950-01-01' });
  await log('sage', `${LIVE}-09`, workout([BENCH, 240, 5]));
  await makeOld([LIVE, 'all_time']);
  await approveAll();
  for (const p of [LIVE, 'all_time']) {
    const plan = await cutover.switchBoard(p, { nowMs: liveDay('05') });
    assert.equal(plan.applied, true, 'it does not block the switch');
    assert.deepEqual(await formulasOn(p), [NEW()]);
    assert.ok((await total(p, 'sage')) > 0);

    const age = async () => (await ageFs.ageEntryRef(p, 'sage').get()).data();
    assert.equal((await age()).ageComplete, false);
    assert.equal((await age()).adjustedTotalUnits, null);
    assert.equal(await ageFs.recomputeAthleteBoard('sage', p, liveDay('05')), 'unchanged', 'live scoring agrees');

    // It completes once that day arrives.
    assert.equal(await ageFs.recomputeAthleteBoard('sage', p, liveDay('09')), 'set');
    assert.equal((await age()).ageComplete, true);
  }
});

test('nobody reading a board during its switch ever sees two formulas', async () => {
  await reset();
  for (let i = 0; i < 12; i += 1) await athlete(`r${i}`, 60 + i * 5);
  await makeOld([LIVE]);
  await approveAll();

  const seen = new Set();
  const mixed = [];
  const check = (docs, how) => {
    const f = [...new Set(docs.map((d) => d.get('formulaVersion')))];
    if (f.length > 1) mixed.push(`${how}: ${f.join(' + ')}`);
    if (f.length === 1) seen.add(f[0]);
  };
  const query = lb.periodRef(LIVE).collection('entries')
    .where('totalPointsUnits', '>', 0).orderBy('totalPointsUnits', 'desc');
  const stop = query.onSnapshot((s) => check(s.docs, 'listener'));
  let running = true;
  const poll = (async () => {
    while (running) check((await query.get()).docs, 'query');
  })();
  try {
    await new Promise((r) => setTimeout(r, 150));
    const plan = await retrying(() => cutover.switchBoard(LIVE));
    assert.equal(plan.applied, true);
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    running = false;
    await poll;
    stop();
  }
  assert.deepEqual(mixed, []);
  assert.deepEqual([...seen].sort(), [OLD, NEW()].sort(), 'readers saw it before and after');
});

test('training saved during the switch is never lost, with no settling pass', async () => {
  for (let round = 0; round < 4; round += 1) {
    await reset();
    const uids = ['amy', 'bea', 'cat'];
    for (const [i, uid] of uids.entries()) await athlete(uid, 80 + i * 10);
    await makeOld([LIVE]);
    await approveAll();
    const [plan] = await Promise.all([
      (async () => {
        await new Promise((r) => setTimeout(r, round * 40));
        return retrying(() => cutover.switchBoard(LIVE));
      })(),
      ...uids.map((uid, i) => log(uid, `${LIVE}-0${i + 2}`, workout([SQUAT, 200 + i, 5]))),
    ]);
    // A running rebuild may block that attempt. It must then be all or nothing.
    if (!plan.applied) {
      assert.deepEqual(await formulasOn(LIVE), [OLD]);
      assert.equal((await retrying(() => cutover.switchBoard(LIVE))).applied, true);
    }
    assert.deepEqual(await formulasOn(LIVE), [NEW()], `round ${round}`);
    for (const uid of uids) {
      assert.equal(await total(LIVE, uid), await dayTotal(uid, LIVE), `round ${round}: ${uid}`);
    }
  }
});

// The test above depends on timing. These two force each order that could lose
// a day's training, so neither can pass by luck.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Saves a workout's profile data, but not its day score yet. */
async function logWithoutScoring(uid, dateKey, data) {
  await db().collection('users').doc(uid).collection('workouts').doc(dateKey).set(data);
  const v2 = await showcase.applyWorkoutDayV2Transactionally(uid, dateKey, data);
  assert.notEqual(v2.path, 'queued', 'no rebuild is involved');
}

test('an update that found the board held, then commits after the switch, is not lost', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE]);
  await approveAll();
  await logWithoutScoring('amy', `${LIVE}-02`, workout([SQUAT, 210, 5]));
  const { applyRequest } = require('../leaderboard/store');

  let attempts = 0;
  let decided;
  let release;
  const hasDecided = new Promise((r) => { decided = r; });
  const released = new Promise((r) => { release = r; });
  const update = retrying(() => db().runTransaction(async (tx) => {
    attempts += 1;
    const store = lb.leaderboardStore('amy', showcase.transactionReader(tx));
    await applyRequest(store, { dateKeys: [`${LIVE}-02`] });
    if (attempts === 1) {
      decided(); // it saw a held board and dropped its entry
      await released;
    }
    await store.flush();
  }));
  await hasDecided;
  const switching = retrying(() => cutover.switchBoard(LIVE));
  await Promise.race([switching, sleep(2000)]);
  release();
  const [, plan] = await Promise.all([update, switching]);

  assert.equal(plan.applied, true);
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
  assert.ok((await lb.daysCol('amy').doc(`${LIVE}-02`).get()).exists, 'the day was saved');
  assert.equal(await total(LIVE, 'amy'), await dayTotal('amy', LIVE), 'and it counts');
});

test('training saved after the switch has read it, but before it commits, is not lost', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE]);
  await approveAll();
  await logWithoutScoring('amy', `${LIVE}-02`, workout([SQUAT, 210, 5]));

  let update = null;
  const plan = await retrying(() => cutover.switchBoard(LIVE, {
    beforeCommit: async () => {
      if (update) return;
      update = retrying(() => lb.applyForWorkout('amy', `${LIVE}-02`));
      update.catch(() => {}); // reported by the await below
      await Promise.race([update, sleep(2000)]);
    },
  }));
  await update;

  assert.equal(plan.applied, true);
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
  assert.ok((await lb.daysCol('amy').doc(`${LIVE}-02`).get()).exists, 'the day was saved');
  assert.equal(await total(LIVE, 'amy'), await dayTotal('amy', LIVE), 'and it counts');
});

test('setEntry itself still removes a hidden or excluded athlete from a held board', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE]);
  const { EXCLUDED_LEADERBOARD_UIDS } = require('../leaderboard/eligibility');
  const excluded = EXCLUDED_LEADERBOARD_UIDS[0];
  await lb.entryRef(LIVE, excluded).set({ uid: excluded, totalPointsUnits: 9, formulaVersion: OLD });
  await db().collection('users').doc('amy').update({ leaderboardVisible: false });

  // The reducers return no entry for either, so this is the second safeguard.
  for (const uid of ['amy', excluded]) {
    assert.equal((await lb.entryRef(LIVE, uid).get()).exists, true);
    const store = lb.leaderboardStore(uid, showcase.plainReader());
    await store.getLeaderboardVisible();
    await store.setEntry(LIVE, { uid, totalPointsUnits: 1, formulaVersion: NEW() });
    await store.flush();
    assert.equal((await lb.entryRef(LIVE, uid).get()).exists, false, uid);
  }
});

test('someone who joins during the switch is added by the settling pass', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE]);
  await approveAll();
  await athlete('joined', 95); // the board was still held
  assert.equal((await lb.entryRef(LIVE, 'joined').get()).exists, false);
  // Switch as if they had signed up after the accounts were listed.
  await db().collection('users').doc('joined').delete();
  await db().collection('users_public').doc('joined').delete();
  await cutover.switchBoard(LIVE);
  await db().collection('users').doc('joined').set({ sex: 'M', dob: '1990-01-01' });
  await db().collection('users_public').doc('joined').set({ username: 'joined' });

  const res = await cutover.settleBoard(LIVE);
  assert.equal(res.refreshed, 2);
  assert.equal(await total(LIVE, 'joined'), await dayTotal('joined', LIVE));
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
});

test('one late old entry cannot hold a switched board, and the nightly job finds it', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await makeOld([LIVE, 'all_time']);
  await approveAll();
  for (const p of [LIVE, 'all_time']) await cutover.switchBoard(p);
  await lb.entryRef(LIVE, 'bea').update({ formulaVersion: OLD });

  const was = await total(LIVE, 'amy');
  await log('amy', `${LIVE}-03`, workout([SQUAT, 190, 5]));
  assert.ok((await total(LIVE, 'amy')) > was, 'the board is still open');
  assert.deepEqual(await lb.reconcileDeps(Date.now()).listStaleUids(100), ['bea']);
  await showcase.requestRebuildFor('bea', { mode: 'full', reason: 'stale-formula' });
  await showcase.runRebuildFor('bea');
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
});

// ── Approval, future months and midnight ────────────────────────────────────

test('only the proposed boards can be approved, and never a completed month', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE, 'all_time', CLOSED]);
  const before = await dump();
  const right = [LIVE, NEXT, 'all_time'];
  assert.deepEqual(cutover.proposedPeriods(await cutover.inventory()), right);

  for (const wrong of [[LIVE, 'all_time'], [LIVE, NEXT], [...right, LATER], [...right, CLOSED], [CLOSED]]) {
    await assert.rejects(() => cutover.approve(wrong), /the boards to approve are/, wrong.join());
  }
  await assert.rejects(() => cutover.approve([...right, `${LIVE}_male`]), /not a leaderboard board/);
  for (const p of [...right, CLOSED]) await assert.rejects(() => cutover.switchBoard(p), /not approved/);
  assert.equal((await guard.activationRef().get()).exists, false);

  assert.equal((await cutover.approve(right)).created, true);
  assert.deepEqual(await dump(), before, 'approving changes no board');
  assert.equal((await cutover.approve(right)).created, false, 'approving again changes nothing');
  await assert.rejects(() => cutover.approve([LIVE, 'all_time']), /cannot be left out/);
  await assert.rejects(() => cutover.approve([...right, CLOSED]), /completed month cannot be approved/);
  await assert.rejects(() => cutover.switchBoard(CLOSED), /not approved/);
  assert.deepEqual((await cutover.approve([...right, LATER])).added, [LATER], 'a later month can be added');
  assert.deepEqual(await dump(), before);
});

/** Compares every monthly profile with the boards, as the runbook does. */
async function monthlyProfileProblems(nowMs) {
  const { run: verify } = require('../scripts/backfill_profile_monthly');
  return (await verify({ verify: true, projectId: 'rules-test', nowMs }, () => {})).problems;
}

test('future months switch too, and a retry after midnight keeps to the approved list', async () => {
  // Noon on the 10th, then just after midnight on the 1st, New Zealand time.
  const during = Date.parse(`${LIVE}-10T00:00:00Z`);
  const midnight = Date.parse(`${NEXT}-01T00:00:00Z`);
  for (const stoppedAfter of [0, 1]) {
    await reset();
    await athlete('amy', 100);
    await athlete('bea', 90);
    // Devices ahead of New Zealand, and a wrong date, already scored here.
    await log('amy', `${NEXT}-01`, workout([BENCH, 105, 5]));
    await log('bea', `${LATER}-07`, workout([BENCH, 95, 5]));
    await makeOld([LIVE, NEXT, LATER, 'all_time', CLOSED]);
    const closed = await completedMonth();

    const list = [LIVE, NEXT, LATER, 'all_time'];
    assert.deepEqual((await approveAll({ nowMs: during })).approval.periods, list);
    for (const p of list.slice(0, stoppedAfter)) await cutover.switchBoard(p, { nowMs: during });

    // Interrupted. The month ends, and the run is repeated.
    const inv = await cutover.inventory({ nowMs: midnight });
    assert.equal(inv.boards.find((b) => b.periodKey === LIVE).kind, 'completed');
    assert.equal(cutover.recoveryState(inv).state, 'part-way');
    assert.deepEqual(cutover.recoveryState(inv).waiting, list.slice(stoppedAfter));
    assert.deepEqual(inv.approval.periods, list, 'the list is the same');
    assert.equal(inv.approval.firstMonth, LIVE);
    await assert.rejects(() => cutover.approve([...list, CLOSED], { nowMs: midnight }), /completed month/);
    for (const p of inv.approval.periods) {
      const plan = await cutover.switchBoard(p, { nowMs: midnight });
      assert.deepEqual(plan.blockers, [], p);
      await cutover.settleBoard(p, { nowMs: midnight });
    }

    for (const p of list) {
      assert.deepEqual(await formulasOn(p), [NEW()], p);
      assert.equal(await pointerOf(p), NEW(), p);
    }
    for (const [p, uid] of [[LIVE, 'amy'], [LIVE, 'bea'], [NEXT, 'amy'], [LATER, 'bea']]) {
      assert.equal(await total(p, uid), await dayTotal(uid, p), `${p} ${uid}`);
    }
    assert.deepEqual(await completedMonth(), closed, 'no completed month joined in');
    const after = await cutover.inventory({ nowMs: midnight });
    assert.equal(cutover.recoveryState(after).state, 'switched');
    assert.deepEqual(after.boards.map((b) => b.periodKey).sort(), [CLOSED, ...list].sort(), 'no new boards');

    // The new month is live. Its profile and board agree, and training counts.
    for (const uid of ['amy', 'bea']) await lb.applyRequestForUser(uid, { monthly: true }, midnight);
    assert.deepEqual(await monthlyProfileProblems(midnight), []);
    const was = await total(NEXT, 'amy');
    await log('amy', `${NEXT}-02`, workout([SQUAT, 190, 5]));
    assert.ok((await total(NEXT, 'amy')) > was);
  }
});

test('a later empty month opens by itself, and is marked with its very first score', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await makeOld([LIVE, 'all_time']);
  await approveAll();
  for (const p of [LIVE, NEXT, 'all_time']) await cutover.switchBoard(p);

  // Two athletes open the same month at once.
  await Promise.all(['amy', 'bea'].map((uid) =>
    retrying(() => log(uid, `${LATER}-01`, workout([BENCH, 100, 5])))));
  assert.deepEqual([...(await entriesOf(LATER)).keys()].sort(), ['amy', 'bea']);
  assert.deepEqual(await formulasOn(LATER), [NEW()]);
  const board = (await lb.periodRef(LATER).get()).data();
  assert.equal(board[guard.BOARD_FORMULA_FIELD], NEW());
  assert.equal(board.status, 'open');
  assert.equal(board.kind, 'month');

  // One that already has an entry nobody approved waits, whatever it says.
  for (const [i, entry] of [{ formulaVersion: OLD }, {}, { formulaVersion: NEW() }].entries()) {
    let p = LATER;
    for (let n = 0; n <= i; n += 1) p = nextPeriodKey(p);
    await lb.entryRef(p, 'zed').set({ uid: 'zed', totalPointsUnits: 5, ...entry });
    await log('amy', `${p}-01`, workout([BENCH, 100, 5]));
    assert.deepEqual([...(await entriesOf(p)).keys()], ['zed'], p);
    assert.equal((await guard.boardStateOf(p)).state, 'held');
  }
});

test('the nightly job opens an approved empty month, and nothing that is not approved', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE, 'all_time']);
  const open = (nowMs) => lb.reconcileDeps(nowMs).openLiveBoards();
  assert.equal(await open(Date.now()), 0, 'nothing is approved yet');
  await approveAll();
  assert.equal(await open(Date.now()), 0, 'the approved boards wait for their switch');
  for (const p of [LIVE, NEXT, 'all_time']) await cutover.switchBoard(p);
  assert.equal(await open(Date.now()), 0, 'both live months are already open');

  const next = Date.parse(`${NEXT}-05T00:00:00Z`);
  assert.equal(await open(next), 1);
  assert.equal(await pointerOf(LATER), NEW());
  assert.equal(await open(next), 0);
});

// ── Recovery ────────────────────────────────────────────────────────────────

test('the inventory trusts the entries, so a missing marker never makes a rollback look safe', async () => {
  const stateOf = async () => cutover.recoveryState(await cutover.inventory());
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE, 'all_time', CLOSED]);
  await lb.entryRef(CLOSED, 'old').set({ uid: 'old', totalPointsUnits: 1, formulaVersion: OLDER });
  await lb.entryRef(CLOSED, 'none').set({ uid: 'none', totalPointsUnits: 1 });

  const start = await stateOf();
  assert.equal(start.state, 'not-started', 'a mixture of earlier formulas is not a problem');
  assert.deepEqual(start.problems, []);
  assert.deepEqual(start.refusals, [
    'they publish new scores without an approval',
    'they could change 1 completed month(s)',
  ]);

  // One new-formula score is enough: unmarked, or with no board document.
  for (const p of [LIVE, CLOSED, '2025-01', LATER]) {
    const ref = lb.entryRef(p, 'stray');
    await ref.set({ uid: 'stray', totalPointsUnits: 1, formulaVersion: NEW() });
    const s = await stateOf();
    assert.equal(s.state, 'unclear', p);
    assert.ok(s.problems.some((x) => x.periodKey === p), p);
    assert.ok(s.refusals.some((r) => r.includes('mix formulas') && r.includes(p)), p);
    await ref.delete();
  }
  // The same goes for its medals or its age scores.
  await ageFs.ageEntryRef(LIVE, 'stray').set({ uid: 'stray', leaderboardFormulaVersion: NEW() });
  assert.equal((await stateOf()).state, 'unclear');
  await ageFs.ageEntryRef(LIVE, 'stray').delete();
  assert.equal((await stateOf()).state, 'not-started');

  await approveAll();
  assert.equal((await stateOf()).state, 'part-way');
  for (const p of [LIVE, NEXT]) await cutover.switchBoard(p);
  assert.deepEqual((await stateOf()).waiting, ['all_time']);
  await cutover.switchBoard('all_time');
  assert.equal((await stateOf()).state, 'switched');
});

// ── The command an operator runs ────────────────────────────────────────────

/** Runs the real script against this emulator. */
function run(...args) {
  const project = process.env.GCLOUD_PROJECT || 'rules-test';
  const res = spawnSync(
    process.execPath,
    [path.join(__dirname, '..', 'scripts', 'cutover_leaderboard_formula.js'), '--project', project, ...args],
    { env: process.env, encoding: 'utf8', timeout: 120000 },
  );
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

test('the script: inventory, dry run, blocked, approval, apply and verify, with no identities', async () => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'never against a real project');
  await reset();
  await athlete('uid-amy-secret', 100);
  await athlete('uid-idle-secret', 80);
  await makeOld([LIVE, 'all_time', CLOSED]);
  const secrets = /uid-amy-secret|uid-idle-secret|1980-05-01/;
  const list = `${LIVE},${NEXT},all_time`;

  const inv = run('--inventory');
  assert.equal(inv.code, 0, inv.out);
  assert.match(inv.out, /State: not-started/);
  assert.match(inv.out, /before the formula guard: REFUSED\n {2}they publish/);
  assert.match(inv.out, /they could change 1 completed month/);
  assert.doesNotMatch(inv.out, secrets);

  await lb.stateRef('uid-idle-secret').set({ formulaVersion: OLD });
  const before = await dump();
  const blocked = run('--apply', '--periods', list);
  assert.equal(blocked.code, 1, blocked.out);
  assert.match(blocked.out, /NOT READY\. Nothing was changed/);
  assert.match(blocked.out, /[0-9a-f]{8}: not rebuilt on/);
  assert.doesNotMatch(blocked.out, secrets);
  assert.deepEqual(await dump(), before);
  assert.equal((await guard.activationRef().get()).exists, false, 'and nothing was approved');

  await lb.stateRef('uid-idle-secret').set({ formulaVersion: NEW() });
  const dry = run();
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /READY\. This was a dry run/);
  assert.match(dry.out, new RegExp(`entries now:\\s+{"${OLD}":2}`));
  assert.ok(dry.out.includes(`--apply --periods "${list}"`), dry.out);
  assert.deepEqual(await dump(), before);
  const early = run('--verify');
  assert.equal(early.code, 1);
  assert.match(early.out, /NOT CLEAN \(this formula is not approved\)/);

  // The first run must name exactly the boards in the dry run.
  for (const [args, why] of [
    [[], /The first run must name the boards/],
    [['--periods', `${LIVE},all_time`], /the boards to approve are/],
    [['--periods', `${CLOSED},${list}`], /the boards to approve are/],
  ]) {
    const refused = run('--apply', ...args);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /NOT APPROVED\. Nothing was changed/);
    assert.match(refused.out, why);
  }
  assert.deepEqual(await dump(), before);
  assert.equal((await guard.activationRef().get()).exists, false);

  const applied = run('--apply', '--periods', list);
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /APPROVED/);
  assert.match(applied.out, /Verification: CLEAN/);
  assert.doesNotMatch(applied.out, secrets);
  for (const p of [LIVE, 'all_time']) assert.deepEqual(await formulasOn(p), [NEW()]);
  assert.equal(await pointerOf(NEXT), NEW(), 'the empty next month is ready');
  assert.deepEqual(await formulasOn(CLOSED), [OLD], 'the completed month is untouched');
  const site = (await db().collection('leaderboardPublic').get()).docs;
  assert.ok(site.length > 0, 'the website boards were republished');

  assert.equal(run('--verify').code, 0);
  assert.match(run('--inventory').out, /State: switched/);
  const again = run('--apply');
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /Using the list approved on/);
  assert.match(again.out, /already on this formula, nothing to change/);

  // A problem on a board that is not being switched stops everything.
  await lb.entryRef(CLOSED, 'stray').set({ uid: 'stray', totalPointsUnits: 1, formulaVersion: NEW() });
  const unclear = run('--inventory');
  assert.equal(unclear.code, 1, unclear.out);
  assert.match(unclear.out, /STOP and treat this as switched/);
  const stopped = run('--apply');
  assert.equal(stopped.code, 1);
  assert.match(stopped.out, /NOT READY\. Nothing was changed\. Settle the problems above/);
  assert.equal(run('--verify').code, 1);
});
