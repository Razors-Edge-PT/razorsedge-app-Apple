'use strict';

// CR05.a and CR05.b: the protected copy of the closed months is ONE committed
// state, or nothing, and no capture, comparison, named repair or publisher can
// bring back an athlete whose account is gone (leaderboard/archive_baseline.js).
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CLOSED, LIVE, admin, db, lb, ageFs, medalsFs, guard, reset, athlete, setVisible, entriesOf,
} = require('./helpers/world');
const baselines = require('../leaderboard/archive_baseline');
const archive = require('../leaderboard/archive');

const realNow = guard.clock.now;
const Firestore = admin.firestore.Firestore;
const Transaction = admin.firestore.Transaction;
const real = { dbGetAll: Firestore.prototype.getAll, txGetAll: Transaction.prototype.getAll };
function putBack() {
  guard.clock.now = realNow;
  Firestore.prototype.getAll = real.dbGetAll;
  Transaction.prototype.getAll = real.txGetAll;
}
test.afterEach(putBack);
test.after(async () => {
  putBack();
  await reset();
});

/** Four athletes with a score in a closed month. Dan is not a medallist. */
async function team() {
  await reset();
  for (const [uid, kg] of [['amy', 100], ['bea', 95], ['cat', 90], ['dan', 40]]) await athlete(uid, kg);
  const medals = JSON.stringify((await medalsFs.medalsRef(CLOSED).get()).get('categories'));
  assert.ok(!medals.includes('"dan"'), 'Dan won no medal');
  assert.ok((await entriesOf(CLOSED)).has('dan'));
}

/** Every public document of [periodKey] that names [uid]. */
async function traces(uid, periodKey) {
  const name = JSON.stringify(uid);
  const out = [];
  for (const ref of [
    db().doc(`leaderboards/${periodKey}/entries/${uid}`),
    db().doc(`leaderboardsAge/${periodKey}/entries/${uid}`),
    db().doc(`leaderboardsAge/${periodKey}`),
    medalsFs.medalsRef(periodKey),
  ]) {
    const snap = await ref.get();
    if (snap.exists && JSON.stringify(snap.data()).includes(name)) out.push(ref.path);
  }
  return out;
}

/**
 * Runs [fn] whenever a capture reads saved copies, once per read of
 * everything, in the reviewed code (plain reads) and the corrected code (one
 * transaction) alike. What [fn] itself reads is left alone.
 */
function onSavedCopyRead(fn) {
  let busy = false;
  let armed = true;
  const hook = (original) => async function patched(...args) {
    const reads = args.filter((a) => a && typeof a.path === 'string');
    if (!busy && armed && reads.some((r) => r.path.endsWith('/showcase/archivedEntries'))) {
      armed = false;
      busy = true;
      try {
        await fn();
      } finally {
        busy = false;
      }
    }
    return original.apply(this, args);
  };
  Firestore.prototype.getAll = hook(real.dbGetAll);
  Transaction.prototype.getAll = hook(real.txGetAll);
  return { rearm: () => { armed = true; } };
}

test('CR05.a: a copy is one committed state, even when someone leaves and returns inside both reads', async () => {
  await team();
  // Dan opts out: his closed entry is saved privately, and removed.
  await setVisible('dan', false);
  assert.ok(!(await entriesOf(CLOSED)).has('dan'));
  assert.ok((await archive.savedRef('dan').get()).exists);

  // In every read of everything: after the months are read, Dan returns, so
  // his saved copy is gone when it is read and his choice is "shown". Between
  // the two reads he leaves again, so both reads tell the same story.
  const hooks = onSavedCopyRead(() => setVisible('dan', true));
  let copy = null;
  let refusal = null;
  try {
    copy = await baselines.capture({
      betweenReads: async () => {
        await setVisible('dan', false);
        hooks.rearm();
      },
    });
  } catch (err) {
    if (!err.refused) throw err;
    refusal = err;
  }
  putBack();
  if (refusal) {
    assert.match(refusal.message, /no copy was made/);
    return;
  }
  // Whatever moment it describes, Dan is in it exactly once: on the board and
  // shown, or saved privately and hidden.
  const onBoard = !!copy.months[CLOSED].entries.dan;
  const saved = !!(copy.saved.dan && copy.saved.dan[CLOSED]);
  const choice = copy.choices.dan;
  assert.ok((onBoard && !saved && choice === 'shown') || (!onBoard && saved && choice === 'hidden'),
    JSON.stringify({ onBoard, saved, choice }));
});

test('CR05.b: an account deleted before its removal ran is never restored, by comparison or repair', async () => {
  await team();
  // The account is deleted. Its public profile survives, and its removal
  // has not run yet, so every entry is still there when the copy is made.
  await db().doc('users/dan').delete();
  const copy = await baselines.capture();
  assert.equal(copy.choices.dan, baselines.Choice.GONE, 'the account is users/{uid}, nothing else');

  // A publisher before the removal never shows him.
  await ageFs.publishBoard(LIVE);
  const pub = JSON.stringify((await db().collection('leaderboardPublic').get()).docs.map((d) => d.data()));
  assert.ok(!pub.includes('"dan"'), 'no published variant names him');

  // The removal finishes. Comparing and repairing, twice, change nothing.
  await lb.withdrawUser('dan', Date.now(), { deleted: true });
  assert.deepEqual(await traces('dan', CLOSED), []);
  for (let i = 0; i < 2; i += 1) {
    const [closed] = (await baselines.compare(copy)).filter((r) => r.periodKey === CLOSED);
    assert.deepEqual(closed.differences, [], 'nothing to put back');
    const { writes } = await baselines.restoreMonth(copy, CLOSED);
    assert.equal(writes, 0);
    assert.deepEqual(await traces('dan', CLOSED), [], 'not in raw, age, silver or medals');
  }
  await ageFs.publishBoard(LIVE);
  const after = JSON.stringify((await db().collection('leaderboardPublic').get()).docs.map((d) => d.data()));
  assert.ok(!after.includes('"dan"'));
});

test('CR05.b: an entry whose account was already gone needs an explicit decision, and is never restored', async () => {
  await team();
  // An old orphan: the account and profile are gone, and nothing removed the entry.
  await db().doc('users/dan').delete();
  await db().doc('users_public/dan').delete();
  const copy = await baselines.capture();
  assert.equal(copy.choices.dan, baselines.Choice.GONE);
  const [closed] = (await baselines.compare(copy)).filter((r) => r.periodKey === CLOSED);
  assert.deepEqual(closed.orphans, ['dan']);
  await assert.rejects(() => baselines.restoreMonth(copy, CLOSED), (err) => {
    assert.equal(err.refused, true);
    assert.match(err.message, /someone has to decide/);
    return true;
  });
  assert.ok((await entriesOf(CLOSED)).has('dan'), 'nothing was changed');
  await baselines.restoreMonth(copy, CLOSED, { orphans: 'remove' });
  assert.deepEqual(await traces('dan', CLOSED), [], 'removed everywhere, never restored');
  // Opting back in still restores a legitimately saved result.
  await setVisible('cat', false);
  await setVisible('cat', true);
  assert.ok((await entriesOf(CLOSED)).has('cat'));
});
