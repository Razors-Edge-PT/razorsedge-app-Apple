'use strict';

// Does what ONE deployed function does, as the release in [root], then prints
// the result as JSON (see releases.js). It uses only entry points that 1.7.61
// has too.
//
//   release_act.js <root> workout <uid> <dateKey> <workout JSON, or null to delete>
//   release_act.js <root> weight <uid> <dateKey> <kg>
//   release_act.js <root> worker <uid>
//   release_act.js <root> all-time <uid>
//   release_act.js <root> visible <uid> <true|false>
//   release_act.js <root> medals <periodKey>
//   release_act.js <root> nightly
//   release_act.js <root> e1rm

const crypto = require('node:crypto');
const path = require('node:path');

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only');

const [root, name, ...args] = process.argv.slice(2);
const load = (file) => require(path.join(root, file));

const admin = require('firebase-admin');

if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'rules-test' });
const db = admin.firestore();
const showcase = load('showcase/firestore_store');
const lb = load('leaderboard/firestore_store');
const { LEADERBOARD_FORMULA_VERSION } = load('leaderboard/reducer');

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

/** As the triggers do: a replaced release hands over, and its event fails. */
async function orHandOver(uid, fn) {
  try {
    return await fn();
  } catch (err) {
    if (!err.superseded) throw err;
    if (uid) await showcase.handOverIfSuperseded(uid, err);
    return { superseded: true };
  }
}

const actions = {
  // showcaseOnWorkoutWrite, after the app has saved the workout.
  async workout(uid, dateKey, json) {
    const data = JSON.parse(json);
    const ref = db.doc(`users/${uid}/workouts/${dateKey}`);
    if (data) await ref.set(data);
    else await ref.delete();
    return orHandOver(uid, async () => {
      await retrying(() => showcase.applyWorkoutDayTransactionally(uid, dateKey, data));
      const v2 = await retrying(() => showcase.applyWorkoutDayV2Transactionally(uid, dateKey, data));
      if (v2.changed && v2.path !== 'queued') await retrying(() => lb.applyForWorkout(uid, dateKey));
      return { path: v2.path || null };
    });
  },
  // showcaseOnWeightWrite, after the app has saved the weigh-in.
  async weight(uid, dateKey, kg) {
    await db.collection(`users/${uid}/weights`).add({
      weight: Number(kg), unit: 'kg', tod: 'am',
      timestamp: admin.firestore.Timestamp.fromMillis(Date.parse(`${dateKey}T00:00:00Z`)),
    });
    const range = { sinceDateKey: dateKey };
    return orHandOver(uid, async () => {
      await retrying(() => showcase.refreshBodyweightTransactionally(uid, range));
      const v2 = await retrying(() => showcase.refreshV2Transactionally(uid, { bodyweight: true, ...range }));
      if (v2.path !== 'queued') await retrying(() => lb.applyForRange(uid, range, 'weigh-in'));
      return { path: v2.path || null };
    });
  },
  // showcaseRebuildWorker, until the job is done.
  worker: (uid) => orHandOver(null, async () => {
    const r = await showcase.runRebuildFor(uid);
    return { status: r.job ? r.job.status : null };
  }),
  // leaderboardOnShowcaseWrite
  'all-time': (uid) => orHandOver(null, async () => ({
    result: await retrying(() => lb.refreshAllTimeForUser(uid, 'test')),
  })),
  // leaderboardOnVisibilityWrite, after the athlete has saved their choice.
  async visible(uid, value) {
    const ref = db.doc(`users/${uid}`);
    const before = (await ref.get()).data();
    await ref.update({ leaderboardVisible: value === 'true' });
    const after = (await ref.get()).data();
    return { result: await retrying(() => lb.handleVisibilityWrite(uid, before, after, Date.now())) };
  },
  // leaderboardMedalsOnEntryWrite
  async medals(periodKey) {
    const r = await retrying(() => load('leaderboard/medals_firestore').refreshMedals(periodKey));
    return { path: r.path };
  },
  // leaderboardReconcileDaily
  nightly: () => orHandOver(null, async () => {
    await lb.runDailyLeaderboardMaintenance(Date.now());
    return { done: true };
  }),
  // Every bit of this release's E1RM results.
  async e1rm() {
    const { showcaseE1rm } = load('showcase/e1rm_spec');
    const out = [];
    for (let w = 0; w <= 400; w += 0.25) {
      for (let r = 0; r <= 130; r += 1) out.push(showcaseE1rm(w, r));
    }
    for (const [w, r] of [[-5, 5], [100, -1], [100, NaN], [Infinity, 5], ['100', '5'], [null, 5]]) {
      out.push(showcaseE1rm(w, r));
    }
    const bytes = Buffer.from(Float64Array.from(out).buffer);
    return { results: out.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  },
};

actions[name](...args)
  .then((result) => {
    process.stdout.write(`\n${JSON.stringify({ formula: LEADERBOARD_FORMULA_VERSION, result: result || null })}\n`);
    process.exit(0);
  })
  .catch((err) => {
    process.stderr.write(`${err && err.stack}\n`);
    process.exit(2);
  });
