'use strict';

// Someone who leaves must disappear from everything public, wherever the
// clean-up stops and however slow a publisher is (leaderboard/archive.js
// "Cleaning up"), against the Firestore emulator.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CLOSED, LIVE, NEW,
  db, lb, ageFs, medalsFs, guard,
  reset, retrying, athlete, entriesOf, scoreClosed, workout, BENCH, log, publicMonth, awards,
} = require('./helpers/world');
const archive = require('../leaderboard/archive');

/** A second closed month, so the clean-up can stop between two of them. */
const CLOSED_2 = '2026-07';
const BOARDS = [CLOSED_2, CLOSED, LIVE, 'all_time'];

const realNow = guard.clock.now;
const realFns = {
  refreshMedals: medalsFs.refreshMedals,
  deleteSnapshots: ageFs.deleteSnapshots,
  publishAll: ageFs.publishAll,
};
function putBack() {
  guard.clock.now = realNow;
  medalsFs.refreshMedals = realFns.refreshMedals;
  ageFs.deleteSnapshots = realFns.deleteSnapshots;
  ageFs.publishAll = realFns.publishAll;
}
test.afterEach(putBack);
test.after(async () => {
  putBack();
  await reset();
});

/** Every public document that names [uid], by any of their public names. */
async function traces(uid) {
  const out = [];
  const name = JSON.stringify(uid);
  const add = (snap) => {
    if (snap.exists && JSON.stringify(snap.data()).includes(name)) out.push(snap.ref.path);
  };
  for (const c of ['leaderboards', 'leaderboardsAge', 'leaderboardMedals', 'leaderboardPublic']) {
    for (const ref of await db().collection(c).listDocuments()) add(await ref.get());
  }
  for (const d of (await db().collectionGroup('entries').get()).docs) add(d);
  return out.sort();
}
const pending = async (uid) => (await archive.pendingRef(uid).get()).data();

/** Three athletes, named in every kind of public document, on four boards. */
async function team() {
  await reset();
  for (const [uid, kg, sex] of [['amy', 100, 'F'], ['bea', 90, 'F'], ['cat', 110, 'M']]) {
    await athlete(uid, kg, { sex, dob: '1950-05-01' });
    await log(uid, `${CLOSED_2}-05`, workout([BENCH, kg, 5]));
    await scoreClosed(uid, CLOSED_2);
  }
  for (const p of BOARDS) {
    for (const uid of ['amy', 'bea', 'cat']) {
      // As they were when each month was live.
      await ageFs.ageEntryRef(p, uid).set({
        uid, periodKey: p, username: uid, ageModelVersion: 1, ageComplete: true,
        adjustedTotalUnits: 1000, tieBreakDateKey: '2026-07-05', silverEligible: true,
      });
    }
    await ageFs.ageBoardRef(p).set({ periodKey: p, silverUids: ['amy', 'bea', 'cat'] }, { merge: true });
    await medalsFs.refreshMedals(p);
  }
  for (const p of [LIVE, 'all_time']) {
    for (const uid of ['amy', 'bea', 'cat']) await ageFs.recomputeAthleteBoard(uid, p);
  }
  for (const p of BOARDS) await ageFs.publishBoard(p);
  const named = await traces('cat');
  for (const p of BOARDS) {
    assert.ok(named.includes(`leaderboards/${p}/entries/cat`), p);
    assert.ok(named.includes(`leaderboardsAge/${p}/entries/cat`), p);
    assert.ok(named.includes(`leaderboardMedals/${p}`), p);
    assert.ok(named.includes(`leaderboards/${p}_male`), p);
    assert.ok(named.includes(`leaderboardPublic/${p}_male`), p);
  }
}

/** Saves the change the athlete made. Returns the event every retry gets. */
async function leave(how, uid) {
  const ref = db().collection('users').doc(uid);
  const before = (await ref.get()).data();
  if (how === 'opts out') {
    await ref.update({ leaderboardVisible: false });
    return () => lb.handleVisibilityWrite(uid, before, { ...before, leaderboardVisible: false });
  }
  await ref.delete();
  await db().collection('users_public').doc(uid).delete();
  return () => lb.handleVisibilityWrite(uid, before, null);
}

/** Starts a publisher that has read [periodKey], and stops before it writes. */
async function slowPublisher(periodKey) {
  let release;
  let reached;
  const released = new Promise((r) => { release = r; });
  const paused = new Promise((r) => { reached = r; });
  const result = retrying(() => ageFs.publishBoard(periodKey, Date.now(), {
    beforeCommit: async (attempt) => {
      if (attempt > 1) return;
      reached();
      await released;
    },
  }));
  await paused;
  return { finish: () => { release(); return result; } };
}

/** Fails [object][name] on the calls [when] picks, before it does anything. */
function failOn(object, name, when) {
  const real = object[name];
  let calls = 0;
  object[name] = async (...args) => {
    calls += 1;
    if (when(calls, args)) throw new Error('the process stopped');
    return real(...args);
  };
}

// ── Every place it can stop ─────────────────────────────────────────────────

const STOPS = {
  'before anything is cleaned up': () => {
    failOn(medalsFs, 'refreshMedals', () => true);
    failOn(ageFs, 'deleteSnapshots', () => true);
    failOn(ageFs, 'publishAll', () => true);
  },
  'between two closed months': () =>
    failOn(ageFs, 'deleteSnapshots', (n, [months]) => months.includes(CLOSED)),
  'while refreshing one month\'s medals': () =>
    failOn(medalsFs, 'refreshMedals', (n, [p]) => p === CLOSED_2),
  'before it publishes': () => failOn(ageFs, 'publishAll', () => true),
};

for (const how of ['opts out', 'deletes their account']) {
  for (const [where, stop] of Object.entries(STOPS)) {
    test(`someone ${how}, and it stops ${where}: two retries leave no trace`, async () => {
      await team();
      const event = await leave(how, 'cat');
      const slow = await slowPublisher(CLOSED);
      const slowLive = await slowPublisher(LIVE);

      stop();
      await assert.rejects(event, /withdrawal not finished/);
      putBack();
      for (const p of BOARDS) {
        assert.equal((await entriesOf(p)).has('cat'), false, `${p}: the entry went first`);
      }
      const saved = await pending('cat');
      assert.deepEqual(saved.periods, [...BOARDS].sort(), 'every board is still saved');
      assert.ok((await traces('cat')).length > 0, 'something still names them');

      // The same event again. Now there are no entries to find.
      await retrying(event);
      assert.deepEqual(await traces('cat'), []);
      assert.equal(await pending('cat'), undefined, 'nothing is left to do');

      // Publishers that read everything before they left, but commit last.
      assert.equal((await slow.finish()).outcome, 'superseded');
      await slowLive.finish();
      assert.deepEqual(await traces('cat'), [], 'a slow publisher cannot bring them back');

      await retrying(event);
      assert.deepEqual(await traces('cat'), []);
      assert.equal(await pending('cat'), undefined);
      for (const p of BOARDS) {
        assert.deepEqual([...(await entriesOf(p)).keys()].sort(), ['amy', 'bea'], `${p}: only they left`);
        assert.ok((await awards(p)).includes('"amy"'), `${p}: others moved up`);
      }
      assert.ok((await traces('amy')).includes(`leaderboardPublic/${LIVE}`));
    });
  }
}

test('if the process stops right after the removal, and no retry comes, a scheduled job finishes', async () => {
  for (const [job, run] of [
    ['hourly', () => ageFs.leaderboardPublicPublisher.run({})],
    ['nightly', () => lb.runDailyLeaderboardMaintenance(Date.now())],
  ]) {
    await team();
    await leave('deletes their account', 'cat');
    // Only the removal's own transaction. Then nothing else runs.
    await archive.removeFromBoards('cat', { nowMs: Date.now(), deleted: true });
    assert.ok((await traces('cat')).length > 0, job);
    await retrying(run);
    assert.deepEqual(await traces('cat'), [], job);
    assert.equal(await pending('cat'), undefined, job);
  }
});

test('the hourly job still publishes when a clean-up fails, and cleans up when publishing fails', async () => {
  await team();
  await leave('opts out', 'cat');
  await archive.removeFromBoards('cat', { nowMs: Date.now() });
  failOn(medalsFs, 'refreshMedals', () => true);
  await log('amy', `${LIVE}-02`, workout([BENCH, 130, 5]));
  const before = (await ageFs.publicRef(LIVE).get()).get('generatedAt');
  await ageFs.leaderboardPublicPublisher.run({});
  assert.notEqual((await ageFs.publicRef(LIVE).get()).get('generatedAt'), before);
  assert.ok(await pending('cat'), 'it is kept for the next run');
  assert.ok((await traces('cat')).length > 0);
  putBack();

  // Now the job's own publish fails on both boards. Reads work again once it
  // moves on to the clean-up.
  const firestore = db();
  const { runTransaction } = firestore;
  const finish = lb.finishPendingWithdrawals;
  let refused = 0;
  firestore.runTransaction = function run(fn, options) {
    if (!options || !options.readOnly) return runTransaction.call(this, fn, options);
    refused += 1;
    return Promise.reject(new Error('no connection'));
  };
  let cleaned = null;
  lb.finishPendingWithdrawals = async (...args) => {
    firestore.runTransaction = runTransaction;
    cleaned = await finish(...args);
    return cleaned;
  };
  try {
    await assert.rejects(() => ageFs.leaderboardPublicPublisher.run({}),
      /leaderboard publish failed for .*no connection.*no connection/, 'the job still reports it');
  } finally {
    firestore.runTransaction = runTransaction;
    lb.finishPendingWithdrawals = finish;
  }
  assert.ok(refused >= 2, 'both boards were tried');
  assert.deepEqual(cleaned, { finished: 1, failed: 0 });
  assert.deepEqual(await traces('cat'), []);
  assert.equal(await pending('cat'), undefined);
});

test('one withdrawal that keeps failing never holds up the others', async () => {
  await team();
  for (const uid of ['amy', 'bea']) {
    await leave('opts out', uid);
    await archive.removeFromBoards(uid, { nowMs: Date.now() });
  }
  const order = async () => (await archive.pendingCol().orderBy('updatedAt').get()).docs.map((d) => d.id);
  assert.deepEqual(await order(), ['amy', 'bea']);
  const { token, periods } = await pending('amy');
  failOn(ageFs, 'publishAll', (n) => n === 1);
  assert.deepEqual(await lb.finishPendingWithdrawals(1, Date.now()), { finished: 0, failed: 1 });
  assert.deepEqual(await order(), ['bea', 'amy'], 'it goes to the back');
  assert.deepEqual([(await pending('amy')).token, (await pending('amy')).periods], [token, periods]);
  assert.deepEqual(await lb.finishPendingWithdrawals(1, Date.now()), { finished: 1, failed: 0 });
  assert.deepEqual(await lb.finishPendingWithdrawals(5, Date.now()), { finished: 1, failed: 0 });
  for (const uid of ['amy', 'bea']) assert.deepEqual(await traces(uid), [], uid);
});

// ── Choices that change part-way ────────────────────────────────────────────

test('someone who returns before it finishes is exactly as before, and nothing is left over', async () => {
  await team();
  const was = {};
  for (const p of [CLOSED_2, CLOSED]) was[p] = [await entriesOf(p), await awards(p)];
  const event = await leave('opts out', 'cat');
  failOn(ageFs, 'deleteSnapshots', () => true);
  await assert.rejects(event, /withdrawal not finished/);
  putBack();

  const ref = db().collection('users').doc('cat');
  const hidden = (await ref.get()).data();
  await ref.update({ leaderboardVisible: true });
  await retrying(() => lb.handleVisibilityWrite('cat', hidden, { ...hidden, leaderboardVisible: true }));
  for (const p of [CLOSED_2, CLOSED]) {
    assert.deepEqual(await entriesOf(p), was[p][0], p);
    assert.equal(await awards(p), was[p][1], p);
    assert.equal((await ageFs.publicRef(p).get()).exists, false, 'the outdated snapshot has gone');
  }
  assert.equal(await pending('cat'), undefined);

  // The late retry of the opt-out must not remove them again.
  await retrying(event);
  for (const p of [CLOSED_2, CLOSED]) assert.deepEqual(await entriesOf(p), was[p][0], p);
});

test('finishing one removal never drops what a later one still has to clean up', async () => {
  await team();
  await leave('opts out', 'cat');
  await archive.removeFromBoards('cat', { nowMs: Date.now() });
  const first = await pending('cat');
  let again = null;
  await lb.finishWithdrawal('cat', {
    beforeStep: async (name) => {
      if (name !== 'publish' || again) return;
      // A second removal, after the first one's boards were cleaned.
      await lb.entryRef(CLOSED, 'cat').set({ uid: 'cat', totalPointsUnits: 1, formulaVersion: NEW() });
      await archive.removeFromBoards('cat', { nowMs: Date.now() });
      again = await pending('cat');
    },
  });
  assert.notEqual(again.token, first.token);
  assert.deepEqual(await pending('cat'), again, 'the later list is kept');
  await lb.finishWithdrawal('cat');
  assert.equal(await pending('cat'), undefined);
});

test('a damaged list is treated as every board', async () => {
  for (const periods of [undefined, 'all', null]) {
    await team();
    await leave('opts out', 'cat');
    await archive.removeFromBoards('cat', { nowMs: Date.now() });
    const { periods: gone, ...rest } = await pending('cat');
    await archive.pendingRef('cat').set(periods === undefined ? rest : { ...rest, periods });
    await lb.withdrawUser('cat', Date.now());
    assert.deepEqual(await traces('cat'), [], `${periods}`);
    assert.equal(await pending('cat'), undefined);
  }
});

test('a live month that ends before the clean-up does still has its snapshots deleted', async () => {
  await team();
  await leave('opts out', 'cat');
  await archive.removeFromBoards('cat', { nowMs: Date.now() });
  assert.ok((await traces('cat')).includes(`leaderboardPublic/${LIVE}_male`));
  let at = realNow();
  while (guard.currentMonthKey(at) === LIVE) at += 6 * 60 * 60 * 1000;
  guard.clock.now = () => at;
  await lb.finishWithdrawal('cat', { nowMs: at });
  assert.deepEqual(await traces('cat'), []);
  assert.ok(Object.keys(await publicMonth(LIVE)).length > 0, 'its results are kept');
});

// ── Publishers and deleted accounts ─────────────────────────────────────────

test('a publisher starts again if an account it would show is deleted after its read', async () => {
  await team();
  const slow = await slowPublisher(LIVE);
  // The account has gone, but its removal has not run yet.
  await db().collection('users').doc('cat').delete();
  const result = await slow.finish();
  assert.deepEqual([result.outcome, result.attempts], ['published', 2]);
});

// CR05.b: the account is users/{uid}. A public profile that outlives it, or
// an entry its removal has not reached yet, never puts them back on show.
test('an entry whose account was already gone when it was read is never published', async () => {
  await team();
  // The account has gone, its public profile survives, and its removal has
  // not run yet: its entries are all still there.
  await db().collection('users').doc('cat').delete();
  assert.ok((await traces('cat')).includes(`leaderboards/${LIVE}/entries/cat`));
  for (const p of [LIVE, 'all_time']) {
    const result = await ageFs.publishBoard(p);
    assert.deepEqual([result.outcome, result.attempts], ['published', 1], p);
  }
  const shown = (await traces('cat')).filter((path) => /^leaderboardPublic\//.test(path) ||
    /^(leaderboards|leaderboardsAge)\/[^/]+_(male|female)$/.test(path));
  const live = shown.filter((path) => path.includes(LIVE) || path.includes('all_time'));
  assert.deepEqual(live, [], 'no published variant of either live board names them');
});
