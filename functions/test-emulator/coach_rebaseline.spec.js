'use strict';

// Coach analytics when the E1RM formula changes, and rebuilds that overlap
// with training, weigh-ins or another rebuild, against the Firestore emulator.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const admin = require('firebase-admin');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'run through `npm run test:emulator`');
const PROJECT = process.env.GCLOUD_PROJECT || 'rules-test';
if (!admin.apps.length) admin.initializeApp({ projectId: PROJECT });

const coach = require('../coach')._internals;
const cov = require('../coach/coverage');
const { applyWorkoutDay, bulkRebuild } = require('../coach/analytics_store');
const { copyTransaction } = require('../coach/checkin_txns');
const { E1RM_FORMULA_VERSION } = require('../coach/e1rm');
const { pickBodyweightAsOf, weightEntryOfDoc } = require('../showcase/bodyweight');
const { canonicalJson } = require('../showcase/store');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const SQUAT = 'heeBViVINHO6tUScSd6y';
const CHIN = 'XM9026peNIu0R8qh7UqY';
const COACH = 'coach1';
const TZ = 'Pacific/Auckland';
const TODAY = cov.localDateKey(new Date(), TZ);
const ago = (days) => cov.addDaysKey(TODAY, -days);

const db = () => admin.firestore();
const user = (uid) => db().collection('users').doc(uid);
const stateRef = (uid) => db().collection('coachAnalytics').doc(uid);
const state = async (uid) => (await stateRef(uid).get()).data();

let seq = 0;
const created = [];
const freshUid = () => {
  const uid = `coach_rb_${Date.now()}_${(seq += 1)}`;
  created.push(uid);
  return uid;
};
test.after(async () => {
  for (const uid of created) {
    for (const ref of [user(uid), stateRef(uid), db().collection('users_public').doc(uid)]) {
      await db().recursiveDelete(ref);
    }
  }
  await db().recursiveDelete(db().collection('coachCheckIns').doc(COACH));
});

/** The emulator can close a transaction under contention. Production retries. */
async function retrying(fn) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!/invalid or closed|lock timeout|ABORTED|contention/i.test(String(err && err.message)) || attempt >= 6) {
        throw err;
      }
    }
  }
}

const workout = (...rows) => ({
  exercises: rows.map(([exerciseId, ...sets]) => ({
    exerciseId, name: 'Lift', sets: sets.map(([weight, reps, extra]) => ({ weight, reps, ...extra })),
  })),
});

/** Saves a workout (null deletes it), then does what its trigger does. */
async function log(uid, dateKey, data) {
  const ref = user(uid).collection('workouts').doc(dateKey);
  if (data) await ref.set(data);
  else await ref.delete();
  return retrying(() => coach.applyOrDefer(uid, [dateKey], async () => {
    const store = coach.firestoreStore(uid, coach.mayApply);
    await applyWorkoutDay(store, dateKey, data);
    await store.flush();
  }));
}

async function weighIn(uid, dateKey, kg) {
  await user(uid).collection('weights').doc(dateKey).set({
    weight: kg, unit: 'kg', tod: 'am',
    timestamp: admin.firestore.Timestamp.fromMillis(Date.parse(`${dateKey}T00:00:00Z`)),
  });
}

/** An athlete whose analytics are complete, on the previous E1RM formula. */
async function athlete(workouts, extra) {
  const uid = freshUid();
  await user(uid).set({ sex: 'M' });
  await db().collection('users_public').doc(uid).set({ username: 'Sam' });
  for (const [dateKey, data] of Object.entries(workouts)) {
    await user(uid).collection('workouts').doc(dateKey).set(data);
  }
  await stateRef(uid).set({
    enabledBy: { [COACH]: true },
    bootstrapStatus: 'complete',
    e1rmFormulaVersion: E1RM_FORMULA_VERSION - 1,
    analyticsVersion: coach.ANALYTICS_VERSION,
    ...extra,
  });
  return uid;
}

/** The first checkpoint after today (a Monday or Thursday). It covers today. */
function nextCheckpoint() {
  for (let d = 1; ; d += 1) {
    const key = cov.addDaysKey(TODAY, d);
    const weekday = new Date(`${key}T00:00:00Z`).getUTCDay();
    if (weekday === 1 || weekday === 4) return key;
  }
}

async function reportOf(uid) {
  const key = nextCheckpoint();
  const ref = db().collection('coachCheckIns').doc(COACH).collection('reports').doc(`${uid}_${key}`);
  await retrying(async () => {
    await ref.delete();
    assert.equal(await coach.generateReport(COACH, uid, key, TZ), true);
  });
  return (await ref.get()).data();
}

/** Analytics must equal a fresh replay of the current workouts. */
async function assertCurrent(uid, message) {
  const weights = (await user(uid).collection('weights').get()).docs.map(weightEntryOfDoc);
  const want = {};
  const put = (name, id, doc) => { want[`${name}/${id}`] = doc; };
  const store = {
    async setDay(exerciseId, dateKey, day) { put('exerciseDays', `${exerciseId}_${dateKey}`, { exerciseId, dateKey, day }); },
    async setSummary(exerciseId, data) { put('exercises', exerciseId, data); },
    async setEvent(ev) { put('events', ev.id, ev); },
    async getBodyweightAsOfMany(keys) { return new Map(keys.map((d) => [d, pickBodyweightAsOf(weights, d)])); },
  };
  const entries = (await user(uid).collection('workouts').get()).docs.map((d) => [d.id, d.data()]);
  await bulkRebuild(store, entries);

  const have = {};
  for (const name of ['exerciseDays', 'exercises', 'events']) {
    for (const d of (await stateRef(uid).collection(name).get()).docs) {
      const { updatedAt, ...data } = d.data();
      have[`${name}/${d.id}`] = data;
    }
  }
  assert.deepEqual(Object.keys(have).sort(), Object.keys(want).sort(), message);
  for (const key of Object.keys(want)) {
    assert.equal(canonicalJson(have[key]), canonicalJson(want[key]), `${message || ''} ${key}`);
  }
}

/** Runs the real script. It must never be pointed at a real project. */
function script(...args) {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST);
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'rebootstrap_coach_analytics.js'), ...args],
    { env: { ...process.env, GCLOUD_PROJECT: PROJECT }, encoding: 'utf8', timeout: 120000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

// ── Praise after a formula change ───────────────────────────────────────────

const OLD_SETS = {
  [ago(20)]: workout([BENCH, [60, 25]]), // 180 under the previous formula, 113.5 now
  [TODAY]: workout([BENCH, [130, 1]]), // 130 under both
};

for (const how of ['scheduled', 'manual']) {
  test(`${how} rebuild: an old set is not praised, and a later one the same day is`, async () => {
    const uid = await athlete(OLD_SETS);
    if (how === 'manual') {
      const run = script(uid, '--apply');
      assert.equal(run.code, 0, run.out);
      assert.match(run.out, /will change from 1 to 2/);
      assert.match(run.out, /DONE runId=/);
    }
    // For the scheduled path, making the report rebuilds the analytics.
    const first = await reportOf(uid);
    const pb = first.events.find((e) => e.type === 'e1rmPB');
    assert.deepEqual([pb.e1rmKg, pb.formulaOnly], [130, true], 'the coach can still see it');
    assert.equal(first.e1rmPraiseFloorKey, null);
    for (const text of [first.draftIfPrevCopied, first.draftIfPrevNotCopied]) {
      assert.doesNotMatch(text, /E1RM/);
      assert.match(text, /130kg/, 'it is still the heaviest weight');
    }
    assert.equal((await state(uid)).e1rmRebaselinedAtKey, TODAY);

    assert.equal(await log(uid, TODAY, workout([BENCH, [130, 1], [135, 1]])), 'apply');
    const second = await reportOf(uid);
    assert.match(second.draftIfPrevCopied, /New E1RM PB of 135kg/);
    assert.ok(!second.events.some((e) => e.formulaOnly));
    await assertCurrent(uid);
  });
}

test('a refreshed draft and a copied message leave the same E1RM PB out', async () => {
  const uid = await athlete(OLD_SETS);
  const report = await reportOf(uid);
  assert.ok(report.events.some((e) => e.formulaOnly));
  const key = nextCheckpoint();
  const ref = db().collection('coachCheckIns').doc(COACH).collection('reports').doc(`${uid}_${key}`);

  // A draft in an older layout is written again from the saved events.
  await ref.update({ compositionVersion: 1, draftIfPrevCopied: 'old', draftIfPrevNotCopied: 'old' });
  assert.equal(await retrying(() => coach.refreshDraftReport(COACH, uid, key, TZ)), 'refreshed');
  const refreshed = (await ref.get()).data();
  for (const text of [refreshed.draftIfPrevCopied, refreshed.draftIfPrevNotCopied]) {
    assert.match(text, /130kg/);
    assert.doesNotMatch(text, /E1RM/);
  }

  const copied = await retrying(() => copyTransaction(db(), {
    coachUid: COACH, athleteUid: uid, checkpointKey: key, todayKey: key, liveBodyweight: {},
  }));
  assert.match(copied.text, /130kg/);
  assert.doesNotMatch(copied.text, /E1RM/);
});

test('a set saved the moment after the claim is new, and one saved before it is not', async () => {
  for (const when of ['before', 'after']) {
    const uid = await athlete({ [ago(20)]: workout([BENCH, [60, 25]]) });
    if (when === 'before') await user(uid).collection('workouts').doc(TODAY).set(workout([BENCH, [130, 1]]));
    const runId = await coach.claimBootstrap(uid, { maintenanceWasOff: false });
    if (when === 'after') {
      assert.equal(await log(uid, TODAY, workout([BENCH, [130, 1]])), 'defer', 'the rebuild is running');
    }
    await coach.runBootstrap(uid, runId);
    const text = (await reportOf(uid)).draftIfPrevCopied;
    if (when === 'after') assert.match(text, /New E1RM PB of 130kg/);
    else assert.doesNotMatch(text, /E1RM/);
    await assertCurrent(uid, when);
  }
});

test('if the first rebuild fails, training before the next one still counts as new', async () => {
  const uid = await athlete({ [ago(20)]: workout([BENCH, [60, 25]]) });
  const first = await coach.claimBootstrap(uid, { maintenanceWasOff: false });
  await assert.rejects(() => coach.runBootstrap(uid, first, {
    onStep: async (name) => { if (name === 'deleted') throw new Error('no connection'); },
  }), /no connection/);
  assert.equal((await state(uid)).bootstrapStatus, 'error');
  const record = JSON.stringify((await coach.e1rmBaselineRef(uid).get()).get('days'));

  await log(uid, TODAY, workout([BENCH, [130, 1]]));
  const report = await reportOf(uid); // rebuilds again
  assert.equal((await state(uid)).bootstrapStatus, 'complete');
  assert.equal(JSON.stringify((await coach.e1rmBaselineRef(uid).get()).get('days')), record, 'the record is kept');
  assert.match(report.draftIfPrevCopied, /New E1RM PB of 130kg/);
  await assertCurrent(uid);

  // A later rebuild on the same formula must not move the record either.
  const before = JSON.stringify((await coach.e1rmBaselineRef(uid).get()).data());
  assert.equal(script(uid, '--apply').code, 0);
  assert.equal(JSON.stringify((await coach.e1rmBaselineRef(uid).get()).data()), before);
  assert.match((await reportOf(uid)).draftIfPrevCopied, /New E1RM PB of 130kg/);
});

// CR06. See the same case in test/coach_provenance.test.js.
test('a weigh-in corrected during or after a rebuild never praises old training', async () => {
  const chins = (...sets) => workout([CHIN, ...sets.map(([w, reps], i) => [w, reps, { setIndex: i }])]);
  for (const at of ['scanned', 'deleted', 'built', 'draining', 'after']) {
    const uid = await athlete({ [ago(20)]: chins([0, 18]), [TODAY]: chins([70, 1]) });
    await weighIn(uid, ago(40), 80);
    // What its trigger does for each day with a chin-up.
    const correct = async () => {
      await weighIn(uid, ago(40), 85);
      for (const day of [ago(20), TODAY]) {
        await retrying(() => coach.applyOrDefer(uid, [day], async () => {
          const store = coach.firestoreStore(uid, coach.mayApply);
          await applyWorkoutDay(store, day,
            (await user(uid).collection('workouts').doc(day).get()).data());
          await store.flush();
        }));
      }
    };
    const runId = await coach.claimBootstrap(uid, { maintenanceWasOff: false });
    if (at === 'draining') assert.equal(await log(uid, ago(50), workout([BENCH, [90, 5]])), 'defer');
    let done = at === 'after';
    await coach.runBootstrap(uid, runId, {
      onStep: async (name) => {
        if (name !== at || done) return;
        done = true;
        await correct();
      },
    });
    assert.ok(done, at);
    if (at === 'after') await correct();
    await assertCurrent(uid, at);

    const report = await reportOf(uid);
    const pb = report.events.find((ev) => ev.type === 'e1rmPB' && ev.dateKey === TODAY);
    assert.deepEqual([pb.weightKg, pb.bodyweightKg, pb.formulaOnly], [155, 85, true], at);
    for (const text of [report.draftIfPrevCopied, report.draftIfPrevNotCopied]) {
      assert.doesNotMatch(text, /E1RM/, at);
      assert.match(text, /\+70kg/, `${at}: it is still the heaviest weight`);
    }

    // Better work later the same day is praised.
    assert.equal(await log(uid, TODAY, chins([70, 1], [80, 1])), 'apply');
    const later = await reportOf(uid);
    assert.ok(!later.events.some((ev) => ev.formulaOnly && ev.dateKey === TODAY), at);
    assert.match(later.draftIfPrevCopied, /\+80kg/, at);
  }
});

test('a first build, or a rebuild on the same formula, records no change', async () => {
  for (const extra of [
    { e1rmFormulaVersion: E1RM_FORMULA_VERSION, analyticsVersion: 1 },
    { e1rmFormulaVersion: admin.firestore.FieldValue.delete(), bootstrapStatus: 'error' },
  ]) {
    const uid = await athlete(OLD_SETS);
    await stateRef(uid).update(extra);
    const report = await reportOf(uid);
    assert.equal((await coach.e1rmBaselineRef(uid).get()).exists, false);
    assert.equal((await state(uid)).e1rmRebaselinedAtKey, undefined);
    assert.match(report.draftIfPrevCopied, /New E1RM PB of 130kg/);
  }
});

test('a change whose record is missing praises nothing from that whole day', async () => {
  const uid = await athlete(OLD_SETS);
  await reportOf(uid);
  await coach.e1rmBaselineRef(uid).delete();
  const report = await reportOf(uid);
  assert.equal(report.e1rmPraiseFloorKey, cov.addDaysKey(TODAY, 1));
  assert.doesNotMatch(report.draftIfPrevCopied, /E1RM/);
});

// ── Overlapping work ────────────────────────────────────────────────────────

const PLAN = {
  [ago(30)]: workout([BENCH, [100, 5]], [CHIN, [10, 5, { setIndex: 0 }]]),
  [ago(20)]: workout([BENCH, [105, 5]], [SQUAT, [150, 5]]),
  [ago(10)]: workout([BENCH, [102, 5]], [CHIN, [15, 5, { setIndex: 0 }]]),
};

test('workouts and weigh-ins saved at any step of a rebuild are never lost', async () => {
  for (const at of ['scanned', 'deleted', 'built', 'draining']) {
    const uid = await athlete(PLAN);
    await weighIn(uid, ago(40), 80);
    const runId = await coach.claimBootstrap(uid, { maintenanceWasOff: true });
    if (at === 'draining') assert.equal(await log(uid, ago(3), workout([BENCH, [90, 5]])), 'defer');
    let done = false;
    await coach.runBootstrap(uid, runId, {
      onStep: async (name) => {
        if (name !== at || done) return;
        done = true;
        assert.equal(await log(uid, ago(5), workout([BENCH, [120, 5]])), 'defer'); // new
        await log(uid, ago(20), workout([SQUAT, [160, 5]])); // edited
        await log(uid, ago(10), null); // deleted
        await log(uid, ago(30), workout([BENCH, [100, 6]], [CHIN, [12, 5, { setIndex: 0 }]]));
        // A corrected weigh-in, then what its trigger defers.
        await weighIn(uid, ago(40), 84);
        await coach.applyOrDefer(uid, [ago(30)], async () => assert.fail('a rebuild is running'));
      },
    });
    assert.ok(done, at);
    const s = await state(uid);
    assert.deepEqual([s.bootstrapStatus, s.dirtyDates], ['complete', []], at);
    await assertCurrent(uid, at);
  }
});

test('a rebuild that has been replaced changes nothing and cannot say it is complete', async () => {
  for (const at of ['scanned', 'deleted', 'built', 'draining']) {
    const uid = await athlete(PLAN);
    await weighIn(uid, ago(40), 80);
    const slow = await coach.claimBootstrap(uid, { maintenanceWasOff: true });
    if (at === 'draining') await log(uid, ago(3), workout([BENCH, [90, 5]]));
    let newer = null;
    let dump = null;
    const snapshot = async () => {
      const docs = {};
      for (const name of ['exerciseDays', 'exercises', 'events', 'baselines']) {
        for (const d of (await stateRef(uid).collection(name).get()).docs) docs[d.ref.path] = d.data();
      }
      return JSON.stringify([docs, await state(uid)]);
    };
    await coach.runBootstrap(uid, slow, {
      onStep: async (name) => {
        if (name !== at || newer) return;
        // It stalled for so long that another rebuild took over and finished,
        // and then the athlete trained again.
        await stateRef(uid).update({ bootstrapAtMs: 1 });
        newer = await coach.claimBootstrap(uid, { maintenanceWasOff: true });
        assert.ok(newer && newer !== slow);
        await coach.runBootstrap(uid, newer);
        assert.equal(await log(uid, ago(2), workout([BENCH, [130, 3]])), 'apply');
        dump = await snapshot();
      },
    });
    assert.ok(newer, at);
    assert.equal(await snapshot(), dump, `${at}: the replaced run wrote nothing`);
    const s = await state(uid);
    assert.deepEqual([s.bootstrapRunId, s.bootstrapStatus], [newer, 'complete']);
    await assertCurrent(uid, at);
  }
});

test('a replaced run that stops while the newer one is still going leaves it alone', async () => {
  const uid = await athlete(PLAN);
  const slow = await coach.claimBootstrap(uid, { maintenanceWasOff: true });
  let newer;
  await coach.runBootstrap(uid, slow, {
    onStep: async (name) => {
      if (name !== 'deleted') return;
      await stateRef(uid).update({ bootstrapAtMs: 1 });
      newer = await coach.claimBootstrap(uid, { maintenanceWasOff: true });
      await log(uid, ago(4), workout([BENCH, [111, 5]])); // deferred to the newer run
    },
  });
  const s = await state(uid);
  assert.deepEqual([s.bootstrapStatus, s.bootstrapRunId, s.dirtyDates], ['running', newer, [ago(4)]]);
  await coach.runBootstrap(uid, newer);
  await assertCurrent(uid);
});

test('an update that a rebuild overtakes is left for that rebuild', async () => {
  const uid = await athlete(PLAN);
  await coach.bootstrapIfNeeded(uid, { maintenanceWasOff: false });
  const date = ago(6);
  const data = workout([BENCH, [125, 5]]);
  await user(uid).collection('workouts').doc(date).set(data);
  let runId = null;
  let attempts = 0;
  const decision = await coach.applyOrDefer(uid, [date], async () => {
    attempts += 1;
    // It may apply. Then, before its first write, a rebuild is claimed.
    if (!runId) runId = await coach.claimBootstrap(uid, { maintenanceWasOff: true });
    const store = coach.firestoreStore(uid, coach.mayApply);
    await applyWorkoutDay(store, date, data);
    await store.flush();
  });
  assert.deepEqual([decision, attempts], ['defer', 1]);
  assert.equal((await stateRef(uid).collection('exerciseDays')
    .doc(`${BENCH.toLowerCase()}_${date}`).get()).exists, false, 'it wrote nothing');
  assert.deepEqual((await state(uid)).dirtyDates, [date]);
  await coach.runBootstrap(uid, runId);
  await assertCurrent(uid);
});

// ── The manual script ───────────────────────────────────────────────────────

test('the script: dry run by default, and it never replaces a live rebuild', async () => {
  const uid = await athlete(PLAN);
  const before = JSON.stringify(await state(uid));
  const dry = script(uid);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /DRY RUN — nothing written/);
  assert.equal(JSON.stringify(await state(uid)), before);
  assert.equal((await stateRef(uid).listCollections()).length, 0);

  const live = await coach.claimBootstrap(uid, { maintenanceWasOff: true });
  await log(uid, ago(1), workout([BENCH, [99, 5]]));
  const refused = script(uid, '--apply');
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /NOT REBUILT: another rebuild is running/);
  const s = await state(uid);
  assert.deepEqual([s.bootstrapRunId, s.dirtyDates], [live, [ago(1)]], 'nothing waiting was lost');
  await coach.runBootstrap(uid, live);
  await assertCurrent(uid);

  // Ready analytics can still be rebuilt on request.
  await stateRef(uid).collection('events').doc('wrong').set({ type: 'e1rmPB' });
  const applied = script(uid, '--apply');
  assert.equal(applied.code, 0, applied.out);
  await assertCurrent(uid);
});
