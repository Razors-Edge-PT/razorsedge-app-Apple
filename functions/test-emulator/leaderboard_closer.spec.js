'use strict';

// R2 (CR02.a/profile, CR02.a/pending): a month is closed from the database as
// it was COMMITTED before its deadlines (leaderboard/closer.js), never from
// events. The emulator keeps every committed version, and serves it at a read
// time like Firestore does (checked below). Whether managed Firestore serves
// microsecond read times within the hour is a managed-rehearsal check (V03).
//
// THE ORACLE IS A SECOND WORLD. World W gets the pre-deadline inputs plus late,
// held and post-deadline operations, and is closed by the closer. World W*
// gets ONLY the versions committed before the deadline, with each athlete's
// month-end choice, and is scored as an ordinary live month by the accepted
// live pipeline. No closer runs in W*. The final month of W must equal the live
// month of W*: entries, age entries, silver and medals. Literal facts are
// checked as well.
//
// Modelled time: the month is M = 2031-01. Phases come from
// board_formula.clock.now (the model). Read times are real time, so the
// closer's deadlines are mapped onto real instants taken during the test.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'run through `npm run test:emulator`');
const PROJECT = process.env.GCLOUD_PROJECT || 'rules-test';
if (!admin.apps.length) admin.initializeApp({ projectId: PROJECT });

const { activateScoring } = require('./helpers/activation');
const guard = require('../leaderboard/board_formula');
const closing = require('../leaderboard/closing');
const closer = require('../leaderboard/closer');
const cutover = require('../leaderboard/cutover');
const lb = require('../leaderboard/firestore_store');
const ageFs = require('../leaderboard/age_firestore');
const medalsFs = require('../leaderboard/medals_firestore');
const archive = require('../leaderboard/archive');
const showcase = require('../showcase/firestore_store');
const { LEADERBOARD_FORMULA_VERSION: MINE } = require('../leaderboard/reducer');
const { canonicalJson } = require('../showcase/store');

const db = () => admin.firestore();
const M = '2031-01';
const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const SQUAT = 'heeBViVINHO6tUScSd6y';
const nz = (local) => {
  // A New Zealand wall-clock time in 2031 (daylight saving: UTC+13).
  return Date.parse(`${local}+13:00`);
};
const IN_MONTH = nz('2031-01-31T12:00:00'); // the last day: ages are taken on it
const SETTLING = nz('2031-02-01T06:00:00');
const AFTER_NOON = nz('2031-02-01T12:10:00');
const LATER = nz('2031-02-03T10:00:00');

const realClock = { now: guard.clock.now };
const realTiming = { ...closer.timing };
const realReadAt = closer.io.readAt;
const at = (ms) => {
  guard.clock.now = () => ms;
};
test.afterEach(() => {
  guard.clock.now = realClock.now;
  Object.assign(closer.timing, realTiming);
  closer.io.readAt = realReadAt;
});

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

/** The emulator can close a transaction under contention. Production retries. */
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The server's time now, as an instant every earlier commit is before. */
async function serverInstant() {
  const t = (await db().collection('zz').limit(1).get()).readTime;
  await sleep(30);
  return t.toMillis() + 1;
}

const workout = (...rows) => ({
  exercises: rows.map(([exerciseId, weight, reps]) => ({ exerciseId, name: 'x', sets: [{ weight, reps }] })),
});
const user = (uid) => db().collection('users').doc(uid);

async function account(uid, data) {
  await user(uid).set(data);
  await db().collection('users_public').doc(uid).set({ username: uid });
}

/** What the triggers of one workout save do, at the model time. */
async function processWorkout(uid, dateKey) {
  const snap = await user(uid).collection('workouts').doc(dateKey).get();
  const data = snap.exists ? snap.data() : null;
  await retrying(() => showcase.applyWorkoutDayTransactionally(uid, dateKey, data));
  const v2 = await retrying(() => showcase.applyWorkoutDayV2Transactionally(uid, dateKey, data));
  if (v2.changed && v2.path !== 'queued') await retrying(() => lb.applyForWorkout(uid, dateKey));
  await retrying(() => showcase.runRebuildFor(uid));
  await retrying(() => lb.refreshAllTimeForUser(uid, 'test'));
}
async function saveWorkout(uid, dateKey, data) {
  const ref = user(uid).collection('workouts').doc(dateKey);
  if (data) await ref.set(data);
  else await ref.delete();
}
async function logWorkout(uid, dateKey, data) {
  await saveWorkout(uid, dateKey, data);
  await processWorkout(uid, dateKey);
}
async function weighIn(uid, id, dateKey, kg) {
  await user(uid).collection('weights').doc(id).set({
    weight: kg, unit: 'kg', tod: 'am',
    timestamp: admin.firestore.Timestamp.fromMillis(Date.parse(`${dateKey}T00:00:00Z`)),
  });
}
async function processWeighIn(uid, dateKey) {
  const range = { sinceDateKey: dateKey };
  await retrying(() => showcase.refreshBodyweightTransactionally(uid, range));
  const v2 = await retrying(() => showcase.refreshV2Transactionally(uid, { bodyweight: true, ...range }));
  if (v2.path !== 'queued') await retrying(() => lb.applyForRange(uid, range, 'weigh-in'));
  await retrying(() => showcase.runRebuildFor(uid));
}
/** The athlete changes their leaderboard choice; its trigger runs. */
async function setVisible(uid, visible) {
  const before = (await user(uid).get()).data();
  await user(uid).update({ leaderboardVisible: visible });
  const after = (await user(uid).get()).data();
  await retrying(() => lb.handleVisibilityWrite(uid, before, after, guard.clock.now()));
  await retrying(() => showcase.runRebuildFor(uid));
}
/** showcaseOnSexChange for one users/{uid} save, as Cloud Functions runs it. */
async function saveProfile(uid, patch) {
  const before = await user(uid).get();
  await user(uid).update(patch);
  const after = await user(uid).get();
  const side = (s) => ({ exists: s.exists, data: () => s.data() });
  await retrying(() => showcase.showcaseOnSexChange.run({
    params: { uid }, data: { before: side(before), after: side(after) },
  }));
  await retrying(() => showcase.runRebuildFor(uid));
}

const bare = (doc) => {
  if (!doc) return null;
  const copy = Object.assign({}, doc);
  delete copy.updatedAt;
  return copy;
};
/** Board M as readers see it, without write stamps. */
async function boardOf(periodKey) {
  const entries = await guard.boardRef(periodKey).collection('entries').get();
  const ages = await ageFs.ageBoardRef(periodKey).collection('entries').get();
  const ageBoard = await ageFs.ageBoardRef(periodKey).get();
  const medals = await medalsFs.medalsRef(periodKey).get();
  return {
    entries: Object.fromEntries(entries.docs.map((d) => [d.id, bare(d.data())])),
    ages: Object.fromEntries(ages.docs.map((d) => [d.id, bare(d.data())])),
    silver: [...((ageBoard.exists && ageBoard.get('silverUids')) || [])].sort(),
    medals: medals.exists ? medals.get('categories') : null,
  };
}

/** Maps M's deadlines onto real instants, and closes it. */
async function closeMonth(endMs, closeMs, options) {
  closer.timing.endOf = () => endMs;
  closer.timing.closeOf = () => closeMs;
  closer.timing.now = () => Date.now();
  at(AFTER_NOON);
  return closer.advance(M, options);
}

// ── The two worlds ──────────────────────────────────────────────────────────

const OLD_SEX = 'Female';
const OLD_DOB = '1990-01-01';

/**
 * World W, up to and including the closer. Returns { E, C, before } and
 * leaves the late trigger of `late` undelivered.
 */
async function worldW() {
  await reset();
  at(nz('2031-01-10T12:00:00'));
  for (const [uid, data] of [
    ['amy', { sex: OLD_SEX, dob: OLD_DOB }],
    ['bea', { sex: 'Male', dob: '1985-06-01' }],
    ['cat', { sex: 'Male', dob: '1970-03-03' }],
    ['opt', { sex: 'Male', dob: '1992-02-02' }],
    ['hid', { sex: 'Female', dob: '1993-03-03' }],
    ['late', { sex: 'Male', dob: '1995-05-05' }],
    ['rec', { sex: 'Male', dob: '1988-08-08' }],
  ]) {
    await account(uid, data);
    await weighIn(uid, `w-${uid}`, '2030-12-01', 80);
  }
  await logWorkout('amy', `${M}-05`, workout([BENCH, 60, 5]));
  await logWorkout('amy', `${M}-20`, workout([SQUAT, 90, 3]));
  await logWorkout('bea', `${M}-06`, workout([BENCH, 100, 5]));
  await logWorkout('bea', `${M}-07`, workout([SQUAT, 140, 5]));
  await logWorkout('cat', `${M}-08`, workout([BENCH, 110, 3]));
  await weighIn('cat', 'w-cat-jan', `${M}-02`, 95);
  await processWeighIn('cat', `${M}-02`);
  await logWorkout('opt', `${M}-09`, workout([BENCH, 90, 5]));
  await logWorkout('hid', `${M}-10`, workout([BENCH, 50, 5]));
  await logWorkout('late', `${M}-11`, workout([BENCH, 70, 5]));
  await logWorkout('rec', `${M}-12`, workout([BENCH, 85, 5]));
  await setVisible('hid', false); // hidden before the month ends

  const E = await serverInstant();
  at(SETTLING);
  await setVisible('opt', false); // shown when it ended, hidden at 06:00
  await setVisible('hid', true); // hidden when it ended, shown at 01:00
  // CR02.a/pending: an edit saved just before noon whose trigger has not
  // arrived. No job, no queue entry.
  await saveWorkout('late', `${M}-11`, workout([BENCH, 75, 5]));

  const C = await serverInstant();
  at(AFTER_NOON);
  const before = await boardOf(M);
  // CR02.a/profile: ONE save after noon changes sex and birth date together.
  await saveProfile('amy', { sex: 'Male', dob: '1950-01-01' });
  // Training after noon: an edit, a deletion and a new workout, all dated in M.
  await logWorkout('bea', `${M}-06`, workout([BENCH, 200, 5]));
  await logWorkout('bea', `${M}-07`, null);
  await logWorkout('bea', `${M}-30`, workout([BENCH, 300, 1]));
  // A historical weigh-in corrected after noon.
  await weighIn('cat', 'w-cat-jan', `${M}-02`, 60);
  await processWeighIn('cat', `${M}-02`);
  // Nothing incremental has touched the closed month.
  assert.deepEqual(await boardOf(M), before, 'a closed month never changes before its closer');
  // An account deleted and created again after noon. Its deletion removes it
  // from every board, closed months included (privacy).
  const was = (await user('rec').get()).data();
  await user('rec').delete();
  await lb.handleVisibilityWrite('rec', was, null, AFTER_NOON);
  await account('rec', { sex: 'Male', dob: '1988-08-08' });
  return { E, C, before: await boardOf(M) };
}

/** World W*: only what was committed before the deadline, scored live. */
async function worldStar() {
  await reset();
  at(nz('2031-01-10T12:00:00'));
  for (const [uid, data] of [
    ['amy', { sex: OLD_SEX, dob: OLD_DOB }],
    ['bea', { sex: 'Male', dob: '1985-06-01' }],
    ['cat', { sex: 'Male', dob: '1970-03-03' }],
    ['opt', { sex: 'Male', dob: '1992-02-02' }],
    // Hidden when the month ended, or not the account that existed then.
    ['hid', { sex: 'Female', dob: '1993-03-03', leaderboardVisible: false }],
    ['late', { sex: 'Male', dob: '1995-05-05' }],
    ['rec', { sex: 'Male', dob: '1988-08-08', leaderboardVisible: false }],
  ]) {
    await account(uid, data);
    await weighIn(uid, `w-${uid}`, '2030-12-01', 80);
  }
  await weighIn('cat', 'w-cat-jan', `${M}-02`, 95);
  at(IN_MONTH);
  for (const [uid, dateKey, data] of [
    ['amy', `${M}-05`, workout([BENCH, 60, 5])],
    ['amy', `${M}-20`, workout([SQUAT, 90, 3])],
    ['bea', `${M}-06`, workout([BENCH, 100, 5])],
    ['bea', `${M}-07`, workout([SQUAT, 140, 5])],
    ['cat', `${M}-08`, workout([BENCH, 110, 3])],
    ['opt', `${M}-09`, workout([BENCH, 90, 5])],
    ['hid', `${M}-10`, workout([BENCH, 50, 5])],
    ['late', `${M}-11`, workout([BENCH, 75, 5])],
    ['rec', `${M}-12`, workout([BENCH, 85, 5])],
  ]) await logWorkout(uid, dateKey, data);
  for (const uid of ['amy', 'bea', 'cat', 'opt', 'late']) {
    await retrying(() => ageFs.recomputeAthleteBoard(uid, M, IN_MONTH));
  }
  await retrying(() => medalsFs.refreshMedals(M));
  return boardOf(M);
}

test('the emulator serves a document and a query as they were at a read time', async () => {
  await reset();
  const ref = db().doc('zz/a');
  await ref.set({ v: 1 });
  const t = await serverInstant();
  await ref.set({ v: 2 });
  await db().doc('zz/b').set({ v: 1 });
  await ref.delete();
  const seen = await db().runTransaction(async (tx) => ({
    a: (await tx.get(ref)).get('v'),
    ids: (await tx.get(db().collection('zz'))).docs.map((d) => d.id),
  }), { readOnly: true, readTime: closing.justBefore(t) });
  assert.deepEqual(seen, { a: 1, ids: ['a'] }, 'the version then, a later create absent, a later delete undone');
});

test('T2.1–T2.4 and participation: FINAL(M) in W equals LIVE(M) in W*', async () => {
  const star = await worldStar();
  const { E, C, before } = await worldW();
  // At noon the board still had the version of late's workout that was
  // processed, the account deleted after noon was gone, and hid had been
  // put back during the settling morning.
  assert.ok(before.entries.late.totalPointsUnits < star.entries.late.totalPointsUnits);
  assert.equal(before.entries.rec, undefined);
  assert.ok(before.entries.hid, 'shown again after the month ended');
  const r = await closeMonth(E, C);
  assert.equal(r.status, closer.Status.FINAL, JSON.stringify(r));
  assert.equal((await guard.boardRef(M).collection('entries').doc('hid').get()).exists, false,
    'hidden when the month ended: never on it');

  // CR02.a/pending: delivered after the closer, and retried twice. The final
  // month does not move.
  const final = await boardOf(M);
  for (let i = 0; i < 3; i += 1) await processWorkout('late', `${M}-11`);
  assert.deepEqual(await boardOf(M), final, 'a late delivery never changes a final month');

  // The athlete who opted out after the month ended returns, and gets the
  // final result back (archive.js).
  at(LATER);
  await setVisible('opt', true);
  const got = await boardOf(M);
  assert.deepEqual(Object.keys(got.entries).sort(), ['amy', 'bea', 'cat', 'late', 'opt']);
  assert.deepEqual(got.entries, star.entries, 'entries');
  assert.deepEqual(got.ages, star.ages, 'age entries');
  assert.deepEqual(got.silver, star.silver, 'silver');
  assert.equal(canonicalJson(got.medals), canonicalJson(star.medals), 'medals');
});

test('T2.1: the closing record keeps the birth date and sex from before noon; private data has the new ones', async () => {
  const { E, C } = await worldW();
  await closeMonth(E, C);
  const record = (await closing.closingRef('amy', M).get()).data();
  assert.equal(record.dob, OLD_DOB, 'the birth date saved before noon, not 1950-01-01');
  assert.equal(record.sex, OLD_SEX);
  assert.equal(record.readTime, closing.stamp(closing.justBefore(C)));
  assert.ok(closing.recordIntact(record));
  const amy = (await user('amy').get()).data();
  assert.deepEqual([amy.sex, amy.dob], ['Male', '1950-01-01'], 'the account keeps the new values');
  // T2.3: bea's post-noon edit, deletion and creation are not in the record.
  const bea = (await closing.closingRef('bea', M).get()).data();
  assert.deepEqual(Object.keys(bea.sources), [`${M}-06`, `${M}-07`]);
  // T2.4: cat is scored at the weigh-in as it was before noon (95 kg).
  const cat = (await closing.closingRef('cat', M).get()).data();
  assert.equal(cat.bodyweights[`${M}-08`].weightKg, 95);
  // The month-end evidence names only who was hidden then.
  assert.equal((await closing.monthEndRef('hid', M).get()).get('visible'), false);
  assert.equal((await closing.monthEndRef('opt', M).get()).exists, false);
  // Deleted and created again after noon: never the same account.
  assert.equal((await guard.boardRef(M).collection('entries').doc('rec').get()).exists, false);
  const board = (await guard.boardRef(M).get()).data();
  assert.equal(board.final.readTime, closing.stamp(closing.justBefore(C)));
  assert.equal(board.final.formulaVersion, MINE);
});

test('T2.6: closers that stop part-way, run twice or at once write identical records', async () => {
  const { E, C } = await worldW();
  const limits = closer.limits;
  limits.pageSize = 2;
  try {
    // Two closers at once: one holds the lease, the other waits.
    const [a, b] = await Promise.all([closeMonth(E, C, { budgetMs: 0 }), closeMonth(E, C, { budgetMs: 0 })]);
    assert.ok([a.status, b.status].includes('busy') || [a.status, b.status].includes('partial'));
    // A closer that stopped is picked up by the same one again.
    let r = { status: 'partial' };
    for (let i = 0; i < 40 && r.status !== closer.Status.FINAL; i += 1) {
      r = await closeMonth(E, C, { holder: 'one' });
      if (r.status === 'busy') {
        // The other's lease runs out.
        await closer.docRef(M).update({ lease: null });
      }
    }
    assert.equal(r.status, closer.Status.FINAL);
  } finally {
    limits.pageSize = closer.PAGE_SIZE;
  }
  const records = async () => Object.fromEntries(await Promise.all(['amy', 'bea', 'cat', 'opt', 'hid', 'late', 'rec']
    .map(async (uid) => [uid, ((await closing.closingRef(uid, M).get()).data() || {}).digest || null])));
  const first = await records();
  const manifest = (await closer.docRef(M).get()).data();
  // The whole capture again, from nothing but the records: the same digests,
  // or it would have refused the month.
  await db().recursiveDelete(closer.docRef(M));
  const again = await closeMonth(E, C);
  assert.equal(again.status, closer.Status.FINAL, JSON.stringify(again));
  assert.deepEqual(await records(), first);
  assert.equal((await closer.docRef(M).get()).get('close.athletes'), manifest.close.athletes);
  assert.equal(first.hid !== null && first.amy !== null, true);
});

test('T2.7: a capture whose read time has gone makes the month unprovable, and changes nothing', async () => {
  const { E, C, before } = await worldW();
  closer.io.readAt = async () => {
    throw Object.assign(new Error('read_time is too old'), { code: 9 });
  };
  const r = await closeMonth(E, C);
  assert.equal(r.status, closer.Status.UNPROVABLE);
  assert.deepEqual(await boardOf(M), before, 'the board stays exactly as it was at noon');
  assert.match((await closer.docRef(M).get()).get('unprovable.reason'), /no longer available/);
  // A capture that started too late is unprovable too, without reading.
  await db().recursiveDelete(closer.docRef(M));
  closer.io.readAt = realReadAt;
  const late = await closeMonth(E - closer.READ_WINDOW_MS, C);
  assert.equal(late.status, closer.Status.UNPROVABLE);
  await assert.rejects(() => closer.finalise(M), /could not be proved/);
});

test('T2.9: no formula is approved while the month that ended is still closing or unprovable', async () => {
  await reset();
  // A candidate under generation 0.
  await db().recursiveDelete(db().collection('leaderboardActivation'));
  await guard.authorityRef().set(guard.baseAuthorityDoc());
  if (MINE === guard.BASE_FORMULA) return; // the guard release is never a candidate
  const nowMs = nz('2031-02-10T10:00:00');
  for (const status of ['capturing-close', 'captured', 'unprovable']) {
    await closer.docRef(M).set({ periodKey: M, status });
    await assert.rejects(() => cutover.approve(['2031-02', '2031-03', 'all_time'], { nowMs }),
      status === 'unprovable' ? /could not be proved/ : /still closing/);
  }
  // Never started, within its window: wait. Long after: a legacy month.
  await closer.docRef(M).delete();
  await assert.rejects(() => cutover.approve(['2031-02', '2031-03', 'all_time'],
    { nowMs: guard.closingTimeOf(M) + 10 * 60 * 1000 }), /has not been closed yet/);
  const approved = await cutover.approve(['2031-02', '2031-03', 'all_time'], { nowMs });
  assert.equal(approved.created, true);
  assert.equal(approved.approval.previousFormula, guard.BASE_FORMULA, 'the chain is recorded');
});

test('a withdrawal racing the finalisation always wins, and the copy kept for a return is the final result', async () => {
  const { E, C } = await worldW();
  closer.timing.endOf = () => E;
  closer.timing.closeOf = () => C;
  at(AFTER_NOON);
  // Capture only.
  const holder = 'race';
  await closer.start(M);
  await closer.acquireLease(M, holder);
  for (const phase of ['end', 'close']) {
    for (;;) {
      const r = await closer.capturePage(M, phase, holder);
      assert.ok(!r.stopped, JSON.stringify(r));
      if (r.complete) break;
    }
  }
  let change = null;
  await retrying(() => closer.finalise(M, {
    beforeCommit: async () => {
      if (change) return;
      change = setVisible('bea', false);
      change.catch(() => {});
      await Promise.race([change, sleep(2000)]);
    },
  }));
  await change;
  assert.equal((await guard.boardRef(M).collection('entries').doc('bea').get()).exists, false,
    'hidden now: never on the board');
  const saved = (await archive.savedRef('bea').get()).data();
  const record = (await closing.closingRef('bea', M).get()).data();
  assert.equal(saved.boards[M].entry.totalPointsUnits,
    closing.eligibleDays(record).reduce((s, d) => s + d.totalPointsUnits, 0), 'the final result is kept for her');
});

test('T2.8: a switch interrupted by noon is switched and finalised in one commit, from the snapshot', async () => {
  if (MINE === guard.BASE_FORMULA) return;
  // W*: the same pre-noon training, scored live on this formula.
  const star = await (async () => {
    await reset();
    at(nz('2031-01-10T12:00:00'));
    await account('amy', { sex: 'Male', dob: '1980-01-01' });
    await weighIn('amy', 'w', '2030-12-01', 80);
    at(IN_MONTH);
    await logWorkout('amy', `${M}-05`, workout([BENCH, 100, 5]));
    await logWorkout('amy', `${M}-06`, workout([BENCH, 110, 5]));
    await retrying(() => ageFs.recomputeAthleteBoard('amy', M, IN_MONTH));
    await retrying(() => medalsFs.refreshMedals(M));
    return boardOf(M);
  })();
  // W: approved for M, but M was still on the old formula when it closed.
  await reset();
  at(nz('2031-01-10T12:00:00'));
  await account('amy', { sex: 'Male', dob: '1980-01-01' });
  await weighIn('amy', 'w', '2030-12-01', 80);
  await logWorkout('amy', `${M}-05`, workout([BENCH, 100, 5]));
  const approval = (await guard.activationRef().get()).data();
  await guard.activationRef().update({ firstMonth: M, periods: [M, '2031-02', 'all_time'] });
  void approval;
  // The board is still the old release's: unmarked, its entries on 1.7.61's formula.
  const entry = guard.boardRef(M).collection('entries').doc('amy');
  await entry.update({ formulaVersion: guard.BASE_FORMULA, totalPointsUnits: 1 });
  await guard.boardRef(M).set({ periodKey: M, kind: 'month' });
  // Saved while it was held, before noon. Nothing can score it on M.
  at(IN_MONTH);
  await logWorkout('amy', `${M}-06`, workout([BENCH, 110, 5]));
  assert.equal((await entry.get()).get('totalPointsUnits'), 1, 'held');
  const E = await serverInstant();
  const C = await serverInstant();
  at(AFTER_NOON);
  await assert.rejects(() => cutover.switchBoard(M, { nowMs: AFTER_NOON }), /closer switches and finalises it/);
  const r = await closeMonth(E, C);
  assert.equal(r.status, closer.Status.FINAL, JSON.stringify(r));
  const board = (await guard.boardRef(M).get()).data();
  assert.equal(board.entryFormulaVersion, MINE);
  assert.equal(board.entryGeneration, 1);
  assert.ok((await guard.activationRef().get()).get('phases').settled[M], 'recorded in the same commit');
  const got = await boardOf(M);
  assert.deepEqual(got.entries, star.entries);
  assert.deepEqual(got.ages, star.ages);
  assert.equal(canonicalJson(got.medals), canonicalJson(star.medals));
});

test('the nightly job finishes a captured month, and marks one whose capture can no longer finish', async () => {
  const { E, C } = await worldW();
  closer.timing.endOf = () => E;
  closer.timing.closeOf = () => C;
  closer.timing.now = () => Date.now();
  at(AFTER_NOON);
  await closer.start(M);
  await closer.acquireLease(M, 'nightly');
  for (const phase of ['end', 'close']) {
    for (;;) {
      const r = await closer.capturePage(M, phase, 'nightly');
      assert.ok(!r.stopped, JSON.stringify(r));
      if (r.complete) break;
    }
  }
  const night = nz('2031-02-02T03:30:00');
  assert.equal((await closer.nightly(night)).status, closer.Status.FINAL, 'a captured month is finalised');
  // A capture that started, and whose window has since gone.
  await db().recursiveDelete(closer.docRef(M));
  await closer.start(M);
  closer.timing.closeOf = () => Date.now() - closer.READ_WINDOW_MS - 1000;
  assert.equal((await closer.nightly(night)).status, closer.Status.UNPROVABLE);
  assert.match((await closer.docRef(M).get()).get('unprovable.reason'), /read-time window/);
});

test('AV2: erasing a captured account preserves other results and removes its private evidence', async () => {
  const { E, C } = await worldW();
  closer.timing.endOf = () => E;
  closer.timing.closeOf = () => C;
  at(AFTER_NOON);
  await closer.start(M);
  await closer.acquireLease(M, 'erase');
  for (const phase of ['end', 'close']) {
    while (!(await closer.capturePage(M, phase, 'erase')).complete) {
      assert.notEqual((await closer.docRef(M).get()).get('status'), closer.Status.UNPROVABLE);
    }
  }
  assert.equal((await closing.closingRef('rec', M).get()).exists, false, 'recreated before capture commit');
  assert.ok((await closing.closingRef('amy', M).get()).exists);
  await user('amy').delete();
  await account('amy', { username: 'replacement' });
  await archive.eraseClosingEvidence('amy');
  assert.equal((await closing.closingRef('amy', M).get()).exists, false);
  await closer.finalise(M);
  assert.equal((await guard.boardRef(M).collection('entries').doc('amy').get()).exists, false);
  assert.ok((await guard.boardRef(M).collection('entries').doc('bea').get()).exists);
  await user('bea').delete();
  await archive.eraseClosingEvidence('bea');
  await closer.finalise(M, { repair: true });
  assert.equal((await guard.boardRef(M).collection('entries').doc('bea').get()).exists, false);
  await closing.closingRef('cat', M).delete();
  await assert.rejects(() => closer.finalise(M, { repair: true }), /missing or damaged/);
});
