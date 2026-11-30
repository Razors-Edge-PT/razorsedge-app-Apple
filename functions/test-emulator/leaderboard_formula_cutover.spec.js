'use strict';

// One formula per board, against the Firestore emulator.
//
// Deploying a new formula must never mix formulas on a board, or change a
// completed month. Only the authorised cut-over may change a board's formula:
// the whole board at once, with its age entries, silver and medals.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const admin = require('firebase-admin');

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
let LIVE;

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
  LIVE = lb.currentPeriodKey();
});

const db = () => admin.firestore();
const NEW = () => reducer.LEADERBOARD_FORMULA_VERSION;

/** The cut-over reads every account, so each test starts with none. */
async function reset() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.GCLOUD_PROJECT || 'rules-test';
  const res = await fetch(
    `http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.equal(res.status, 200, 'emulator data cleared');
  guard.resetBoardFormulaCache();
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

/** Puts [periods] back to how the last release left them. */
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
    // Merged, not updated: reset() removed the board document, but this
    // process still remembers creating it. Production never deletes one.
    await lb.periodRef(p).set({
      periodKey: p,
      kind: p === 'all_time' ? 'allTime' : 'month',
      status: p === CLOSED ? 'closed' : 'open',
      formulaVersion: OLD,
      [guard.BOARD_FORMULA_FIELD]: admin.firestore.FieldValue.delete(),
    }, { merge: true });
  }
  guard.resetBoardFormulaCache();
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

test('a new board starts on this formula and is marked', async () => {
  await reset();
  await athlete('amy', 100);
  await makeOld([LIVE, 'all_time', CLOSED]);
  await log('amy', '2025-11-03', workout([BENCH, 100, 5]));
  assert.deepEqual(await formulasOn('2025-11'), [NEW()]);
  assert.equal(await pointerOf('2025-11'), NEW());
});

test('a held board whose document is missing is never marked as switched', async () => {
  await reset();
  await athlete('amy', 100);
  // Never used by another test, so this instance has not created it yet.
  const p = '2024-07';
  await lb.entryRef(p, 'zed').set({ uid: 'zed', totalPointsUnits: 5, formulaVersion: OLD });
  await log('amy', `${p}-04`, workout([BENCH, 100, 5]));
  assert.equal((await lb.periodRef(p).get()).exists, true);
  assert.equal(await pointerOf(p), undefined);
  assert.ok((await dayTotal('amy', p)) > 0, 'this workout does score');
  assert.deepEqual([...(await entriesOf(p)).keys()], ['zed'], 'but the board is held');
});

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
  const stale = () => lb.reconcileDeps(Date.now()).listStaleUids(100);
  assert.deepEqual(await stale(), ['bea'], 'amy is already built');
  assert.deepEqual(
    (await guard.heldBoards([LIVE, 'all_time', '2025-11'])).map((b) => b.periodKey),
    [LIVE, 'all_time'],
  );
  await showcase.requestRebuildFor('bea', { mode: 'full', reason: 'stale-formula' });
  await showcase.runRebuildFor('bea');
  assert.deepEqual(await stale(), []);
  assert.deepEqual(await formulasOn(LIVE), [OLD], 'being ready changes no standing');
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
  for (const p of [LIVE, 'all_time']) await cutover.switchBoard(p);
  await lb.entryRef(LIVE, 'bea').update({ formulaVersion: OLD });
  guard.resetBoardFormulaCache(); // a new instance

  const was = await total(LIVE, 'amy');
  await log('amy', `${LIVE}-03`, workout([SQUAT, 190, 5]));
  assert.ok((await total(LIVE, 'amy')) > was, 'the board is still open');
  assert.deepEqual(await lb.reconcileDeps(Date.now()).listStaleUids(100), ['bea']);
  await showcase.requestRebuildFor('bea', { mode: 'full', reason: 'stale-formula' });
  await showcase.runRebuildFor('bea');
  assert.deepEqual(await formulasOn(LIVE), [NEW()]);
});

test('a completed month switches only when named; a deleted account\'s entry needs a choice', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await makeOld([CLOSED]);
  await lb.entryRef(CLOSED, 'deleted').set({
    uid: 'deleted', periodKey: CLOSED, totalPointsUnits: 999, formulaVersion: OLDER,
  });
  const before = await dump();

  const blocked = await cutover.switchBoard(CLOSED);
  assert.equal(blocked.closed, true);
  assert.equal(blocked.applied, false);
  assert.deepEqual(blocked.blockers.map((b) => b.uid), ['deleted']);
  assert.deepEqual(await dump(), before);

  const plan = await cutover.switchBoard(CLOSED, { dropUnscorable: true });
  assert.equal(plan.applied, true);
  assert.deepEqual([...(await entriesOf(CLOSED)).keys()].sort(), ['amy', 'bea']);
  assert.deepEqual(await formulasOn(CLOSED), [NEW()]);
  assert.equal((await lb.periodRef(CLOSED).get()).get('status'), 'closed');
  assert.equal(
    (await ageFs.ageBoardRef(CLOSED).collection('entries').get()).size, 0,
    'a month with no age board does not gain one',
  );
  await assert.rejects(() => cutover.switchBoard(`${CLOSED}_male`), /not a leaderboard board/);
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

test('the script: dry run, blocked, apply, verify and completed months, with no identities', async () => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'never against a real project');
  await reset();
  await athlete('uid-amy-secret', 100);
  await athlete('uid-idle-secret', 80);
  await makeOld([LIVE, 'all_time', CLOSED]);
  const secrets = /uid-amy-secret|uid-idle-secret|1980-05-01/;

  await lb.stateRef('uid-idle-secret').set({ formulaVersion: OLD });
  const before = await dump();
  const blocked = run('--apply');
  assert.equal(blocked.code, 1, blocked.out);
  assert.match(blocked.out, /NOT READY\. Nothing was changed/);
  assert.match(blocked.out, /[0-9a-f]{8}: not rebuilt on/);
  assert.doesNotMatch(blocked.out, secrets);
  assert.deepEqual(await dump(), before);

  await lb.stateRef('uid-idle-secret').set({ formulaVersion: NEW() });
  const dry = run();
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /READY\. This was a dry run/);
  assert.match(dry.out, new RegExp(`entries now:\\s+{"${OLD}":2}`));
  assert.deepEqual(await dump(), before);
  const early = run('--verify');
  assert.equal(early.code, 1);
  assert.match(early.out, /NOT CLEAN/);

  const refused = run('--apply', '--period', CLOSED);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /need --include-closed/);
  assert.deepEqual(await dump(), before);

  const applied = run('--apply');
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /Verification: CLEAN/);
  assert.doesNotMatch(applied.out, secrets);
  guard.resetBoardFormulaCache();
  for (const p of [LIVE, 'all_time']) assert.deepEqual(await formulasOn(p), [NEW()]);
  assert.deepEqual(await formulasOn(CLOSED), [OLD], 'the completed month is untouched');
  const site = (await db().collection('leaderboardPublic').get()).docs;
  assert.ok(site.length > 0, 'the website boards were republished');

  assert.equal(run('--verify').code, 0);
  assert.match(run('--apply').out, /already on this formula, nothing to change/);

  const closed = run('--apply', '--period', CLOSED, '--include-closed');
  assert.equal(closed.code, 0, closed.out);
  assert.match(closed.out, /COMPLETED MONTH/);
  assert.deepEqual(await formulasOn(CLOSED), [NEW()]);
});
