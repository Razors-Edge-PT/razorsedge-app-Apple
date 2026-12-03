'use strict';

// Athletes, training and boards for the emulator specs about changing the
// scoring formula. Everything goes through the code the triggers run.

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const admin = require('firebase-admin');

const { activateScoring } = require('./activation');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const SQUAT = 'heeBViVINHO6tUScSd6y';
const CHIN = 'XM9026peNIu0R8qh7UqY';
const OLD = 'lb2-agg2-re4-e1rm1';
const OLDER = 'lb2-agg2-re3-e1rm1';
/** A month that is over. */
const CLOSED = '2026-08';

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'run through `npm run test:emulator`');
const PROJECT = process.env.GCLOUD_PROJECT || 'rules-test';
if (!admin.apps.length) admin.initializeApp({ projectId: PROJECT });

const showcase = require('../../showcase/firestore_store');
const lb = require('../../leaderboard/firestore_store');
const ageFs = require('../../leaderboard/age_firestore');
const medalsFs = require('../../leaderboard/medals_firestore');
const cutover = require('../../leaderboard/cutover');
const guard = require('../../leaderboard/board_formula');
const reducer = require('../../leaderboard/reducer');
const { nextPeriodKey } = require('../../leaderboard/monthly_performance');
const { medalRankKeysOf } = require('../../leaderboard/medals');

const db = () => admin.firestore();
const NEW = () => reducer.LEADERBOARD_FORMULA_VERSION;

/**
 * A month closes by when each change was SAVED (leaderboard/closing.js). The
 * emulator stamps saves with the real time, but these specs move the clock.
 * Every save made here is therefore recorded as made at the clock's time, and
 * board_formula.clock.commitMs reads it back. Anything else keeps its real
 * commit time.
 */
const savedAt = new Map();
function recordSave(writeResult) {
  savedAt.set(writeResult.writeTime.toMillis(), guard.clock.now());
}
const modelledCommitMs = (ts) => {
  const real = typeof ts === 'number' ? ts : ts.toMillis();
  return savedAt.has(real) ? savedAt.get(real) : real;
};
guard.clock.commitMs = modelledCommitMs;
const LIVE = lb.currentPeriodKey();
const NEXT = nextPeriodKey(LIVE);
const LATER = nextPeriodKey(NEXT);

/**
 * The cut-over reads every account, so each test starts with none. Scoring is
 * live, so the athletes it creates have entries. makeOld() then turns that
 * into what the last release left behind.
 */
async function reset() {
  const clear = () => fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  let res = await clear();
  // 409: something still holds a lock, such as a transaction in a process that
  // has just exited. The emulator releases it. Any other error is real.
  for (let attempt = 1; res.status === 409 && attempt < 60; attempt += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    res = await clear();
  }
  assert.equal(res.status, 200, 'emulator data cleared');
  await activateScoring();
}

/** Give an ordinary December activation its real P records-final predecessor.
 * Tests of the observed exception construct their own context separately. */
async function prepareStandardApproval(nowMs) {
  if (guard.currentMonthKey(nowMs) !== '2026-12') return;
  if ((await guard.authorityRef().get()).get('generation') !== 0) return;
  if ((await db().doc('leaderboardClosing/2026-11').get()).exists) return;
  const { runAs } = require('./releases');
  assert.equal(runAs('P', 'closeFixture', '2026-11').status, 'final');
}

/** Approves the proposed boards, as the first --apply does. */
async function approveAll(options) {
  if (!options?.referenceHash) await prepareStandardApproval(options?.nowMs);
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

/** What showcaseOnWorkoutWrite and the rebuild worker do. [data] null = deleted. */
async function log(uid, dateKey, data) {
  const ref = db().collection('users').doc(uid).collection('workouts').doc(dateKey);
  const before = await ref.get();
  const written = data ? await ref.set(data) : await ref.delete();
  recordSave(written);
  // The event the trigger gets: both versions and when each was saved.
  const side = (exists, value, updateTime) => ({ exists, data: () => value, updateTime });
  const event = {
    params: { uid, workoutId: dateKey },
    data: {
      before: side(before.exists, before.exists ? before.data() : undefined, before.updateTime),
      after: side(!!data, data || undefined, written.writeTime),
    },
    time: new Date(guard.clock.now()).toISOString(),
  };
  await retrying(() => showcase.applyWorkoutDayTransactionally(uid, dateKey, data)); // V1
  const v2 = await retrying(() => showcase.applyWorkoutDayV2Transactionally(uid, dateKey, data, event));
  if (v2.changed && v2.path !== 'queued') await retrying(() => lb.applyForWorkout(uid, dateKey));
  await retrying(() => showcase.runRebuildFor(uid));
  await retrying(() => lb.refreshAllTimeForUser(uid, 'test'));
}

async function weighIn(uid, dateKey, kg) {
  // Midday in Auckland, so it counts for that date.
  const ref = db().collection('users').doc(uid).collection('weights').doc();
  recordSave(await ref.set({
    weight: kg, unit: 'kg', tod: 'am',
    timestamp: admin.firestore.Timestamp.fromMillis(Date.parse(`${dateKey}T00:00:00Z`)),
  }));
}

async function athlete(uid, bench, extra) {
  await db().collection('users').doc(uid).set({ sex: 'M', dob: '1980-05-01', ...extra });
  await db().collection('users_public').doc(uid).set({ username: uid });
  // Before every workout here: a set with no earlier weigh-in scores nothing.
  await weighIn(uid, '2024-01-01', 90);
  await log(uid, `${CLOSED}-05`, workout([BENCH, bench, 5]));
  await scoreClosed(uid, CLOSED);
  await log(uid, `${LIVE}-01`, workout([BENCH, bench, 5], [SQUAT, bench + 40, 3]));
}

/**
 * Saves the entry [uid]'s day scores give for a closed month, as that month
 * would have done while it was live. Nothing can do this once it has closed.
 */
async function scoreClosed(uid, p) {
  const days = (await lb.daysCol(uid).where('periodKey', '==', p).get()).docs.map((d) => d.data());
  const identity = (await db().collection('users_public').doc(uid).get()).data();
  const entry = reducer.monthEntryFromDays(uid, p, days, identity);
  assert.ok(entry, `${uid} has a score in ${p}`);
  const authority = guard.authorityFrom((await guard.authorityRef().get()).data());
  await lb.periodRef(p).set({
    periodKey: p, kind: 'month', status: 'closed', ...guard.markerFields(authority),
  }, { merge: true });
  await lb.entryRef(p, uid).set(entry);
  await awardMedals(p);
}

/** Awards [p]'s medals while its month is live. A closed month never gains any. */
async function awardMedals(p) {
  const { now } = guard.clock;
  if (p !== 'all_time') guard.clock.now = () => Date.parse(`${p}-15T00:00:00Z`);
  try {
    await retrying(() => medalsFs.refreshMedals(p));
  } finally {
    guard.clock.now = now;
  }
}

/**
 * Saves the choice, then runs what leaderboardOnVisibilityWrite does. Like the
 * trigger, a retry gets the SAME event. (Saving the choice again would look
 * like no change, so an interrupted withdrawal would never finish.)
 */
async function setVisible(uid, visible, nowMs) {
  const ref = db().collection('users').doc(uid);
  const before = (await ref.get()).data();
  await ref.update({ leaderboardVisible: visible });
  const after = (await ref.get()).data();
  // The same clock as everything else, in case a test has moved it.
  // The event's time is when the choice was saved: the clock's time here.
  const at = nowMs || guard.clock.now();
  return retrying(() => lb.handleVisibilityWrite(uid, before, after, at, at));
}

const entriesOf = async (p) => {
  const q = await lb.periodRef(p).collection('entries').get();
  return new Map(q.docs.map((d) => [d.id, d.data()]));
};
const formulasOn = async (p) =>
  [...new Set([...(await entriesOf(p)).values()].map((e) => e.formulaVersion))].sort();
const pointerOf = async (p) => (await lb.periodRef(p).get()).get(guard.BOARD_FORMULA_FIELD);
const total = async (p, uid) => (await lb.entryRef(p, uid).get()).get('totalPointsUnits');

/** The athlete's monthly total, straight from their day scores. */
async function dayTotal(uid, p) {
  const days = (await lb.daysCol(uid).where('periodKey', '==', p).get()).docs.map((d) => d.data());
  return days.reduce((s, d) => s + d.totalPointsUnits, 0);
}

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
      [guard.BOARD_GENERATION_FIELD]: admin.firestore.FieldValue.delete(),
    }, { merge: true });
  }
  await guard.activationRef().delete();
  // The legacy authority is bootstrapped before the guard release (CR01.a):
  // generation 0 is an explicit document, never a missing one.
  await guard.authorityRef().set(guard.baseAuthorityDoc());
  for (const p of periods) {
    assert.deepEqual(await formulasOn(p), [OLD]);
    // Any medals here were awarded on the new formula. A held board keeps its
    // medals' formula, so start again from its entries.
    await medalsFs.medalsRef(p).delete();
    await awardMedals(p);
    assert.ok((await medalsFs.medalsRef(p).get()).exists, `${p} has medals`);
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

/** Everything public about the completed month. */
async function completedMonth() {
  return Object.fromEntries(Object.entries(await dump()).filter(([k]) => k.split('/')[1] === CLOSED));
}

/**
 * Every public result of [p]. It leaves out update times, which a refresh may
 * change, and the label the nightly job adds once a month has closed.
 */
async function publicMonth(p) {
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v)
      .filter(([k]) => !['updatedAt', 'revision', 'status', 'closedAt'].includes(k)).map(([k, x]) => [k, strip(x)]));
  };
  return Object.fromEntries(Object.entries(await dump())
    .filter(([k]) => k.split('/')[1] === p).map(([k, v]) => [k, strip(v)]));
}

/** The awards alone: a refresh may renumber and restamp the snapshot. */
async function awards(p) {
  return JSON.stringify((await medalsFs.medalsRef(p).get()).get('categories'));
}

/** Runs a real script against this emulator. [preload] is a module to load first. */
function runScript(name, args, preload) {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'never against a real project');
  const res = spawnSync(
    process.execPath,
    [
      ...(preload ? ['--require', preload] : []),
      path.join(__dirname, '..', '..', 'scripts', name),
      '--project', PROJECT,
      ...args,
    ],
    { env: process.env, encoding: 'utf8', timeout: 180000 },
  );
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

/**
 * A protected copy of a world whose every closed month is legacy (no closer
 * has run in these worlds). The archive script refuses to save such a copy
 * (CR05.a: the transition waits until the latest closed month is final from
 * its closing records), so this checks that refusal, then saves the same
 * copy through the library. Returns what the script would print.
 */
async function captureLegacyCopy(file) {
  const refused = runScript('leaderboard_archive.js', ['--capture', '--file', file]);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /REFUSED. Nothing was saved: the latest closed month, [0-9]{4}-[0-9]{2}, is legacy/);
  assert.equal(require('node:fs').existsSync(file), false, 'nothing was written');
  const baselines = require('../../leaderboard/archive_baseline');
  const baseline = await baselines.capture();
  const text = baselines.serialize(baseline);
  require('node:fs').writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  const notes = Object.values(baseline.months).filter((m) => !baselines.medalsCanBeWorkedOut(m))
    .map(() => 'NOTE: these medals cannot be worked out again from the entries.');
  const lines = [refused.out, ...notes, `SHA-256: ${baselines.sha256(text)}`];
  return { code: 0, out: lines.join(String.fromCharCode(10)) };
}

module.exports = {
  captureLegacyCopy,
  BENCH, SQUAT, CHIN, OLD, OLDER, CLOSED, LIVE, NEXT, LATER, NEW, PROJECT,
  admin, db, showcase, lb, ageFs, medalsFs, cutover, guard, nextPeriodKey,
  reset, approveAll, prepareStandardApproval, retrying, workout, log, weighIn, athlete, scoreClosed, setVisible,
  modelledCommitMs, recordSave,
  entriesOf, formulasOn, pointerOf, total, dayTotal, makeOld,
  dump, completedMonth, publicMonth, awards, runScript,
};
