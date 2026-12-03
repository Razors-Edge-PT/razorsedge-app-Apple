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
const fs = require('node:fs');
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

/**
 * As the triggers do: a replaced release hands over, and its event fails. A
 * release with no positive authority writes nothing and hands nothing over
 * (CR01.a); 1.7.61 never reports either.
 */
async function orHandOver(uid, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err.indeterminate) return { indeterminate: true };
    if (!err.superseded) throw err;
    if (uid) await showcase.handOverIfSuperseded(uid, err);
    return { superseded: true };
  }
}

/** Writes [dir]/[name], then waits until the test writes [dir]/go. */
async function pauseAt(dir, name) {
  fs.writeFileSync(path.join(dir, name), '');
  for (let i = 0; i < 1200 && !fs.existsSync(path.join(dir, 'go')); i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

const actions = {
  // Standard-transition fixtures exercise an actually finalised predecessor.
  // The two historical reads use a real emulator server time near "now".
  async closeFixture(period) {
    const closer = load('leaderboard/closer');
    const t = (await db.collection('leaderboardActivation').limit(1).get()).readTime.toMillis();
    closer.timing.endOf = () => t;
    closer.timing.closeOf = () => t;
    return closer.advance(period);
  },
  async repair(file, month, orphans) {
    const archives = load('leaderboard/archive_baseline');
    try {
      return await archives.restoreMonth(archives.parse(fs.readFileSync(file, 'utf8')), month, { orphans });
    } catch (err) {
      if (!err.refused) throw err;
      return { refused: err.message };
    }
  },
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
  // showcaseOnWorkoutWrite for ONE delivery, exactly as Cloud Functions runs
  // it. The stored workout is not touched: the event may be late, repeated
  // or out of order (CR04.a). Returns how the handler ended.
  async deliver(uid, dateKey, beforeJson, afterJson, timeIso) {
    const at = Date.parse(timeIso);
    const side = (json) => {
      const data = JSON.parse(json);
      return data
        ? { exists: true, data: () => JSON.parse(json), updateTime: admin.firestore.Timestamp.fromMillis(at) }
        : { exists: false, data: () => undefined };
    };
    const event = {
      params: { uid, workoutId: dateKey },
      data: { before: side(beforeJson), after: side(afterJson) },
      time: new Date(at).toISOString(),
    };
    try {
      await retrying(() => showcase.showcaseOnWorkoutWrite.run(event));
      return { ok: true };
    } catch (err) {
      return { ok: false, superseded: !!err.superseded, indeterminate: !!err.indeterminate, error: String(err.message) };
    }
  },
  // coachOnAthleteSettingsWritten: a coach turns reporting on.
  async 'coach-register'(coachUid, athleteUid) {
    const coach = load('coach');
    const event = {
      params: { coachUid, athleteUid },
      data: {
        before: { exists: false, data: () => undefined },
        after: { exists: true, data: () => ({ reportingEnabled: true }) },
      },
    };
    try {
      await coach.coachOnAthleteSettingsWritten.run(event);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err.message) };
    }
  },
  // coachAnalyticsOnWorkoutWrite, for a delivery of [afterJson].
  async 'coach-workout'(uid, dateKey, afterJson) {
    const coach = load('coach');
    const data = JSON.parse(afterJson);
    const event = {
      params: { uid, workoutId: dateKey },
      data: {
        before: { exists: false, data: () => undefined },
        after: data ? { exists: true, data: () => JSON.parse(afterJson) } : { exists: false, data: () => undefined },
      },
    };
    try {
      await coach.coachAnalyticsOnWorkoutWrite.run(event);
      return { ok: true };
    } catch (err) {
      return { ok: false, newer: !!err.ownedByNewer, error: String(err.message) };
    }
  },
  // The checkpoint scheduler's report for one athlete.
  async 'coach-report'(coachUid, athleteUid, checkpointKey) {
    const coach = load('coach');
    try {
      const made = await coach._internals.generateReport(coachUid, athleteUid, checkpointKey, 'Pacific/Auckland');
      return { ok: true, made };
    } catch (err) {
      return { ok: false, newer: !!err.ownedByNewer, error: String(err.message) };
    }
  },
  // showcaseOnWorkoutWrite's V2 transaction, then a PAUSE between its
  // superseded failure and the hand-over (CR01.a/handoff). The test changes
  // the authority while it waits.
  async 'workout-handover-paused'(uid, dateKey, json, dir) {
    const data = JSON.parse(json);
    await db.doc(`users/${uid}/workouts/${dateKey}`).set(data);
    let failure = null;
    try {
      await retrying(() => showcase.applyWorkoutDayV2Transactionally(uid, dateKey, data));
    } catch (err) {
      failure = err;
    }
    if (!failure || !failure.superseded) return { superseded: false };
    await pauseAt(dir, 'failed');
    try {
      await showcase.handOverIfSuperseded(uid, failure);
      return { superseded: true, handover: 'done' };
    } catch (err) {
      return { superseded: true, handover: 'refused', indeterminate: !!err.indeterminate };
    }
  },
  // The checkpoint scheduler's report, PAUSED once its draft is composed
  // (CR04.c/draft). The test lets newer code take the analytics meanwhile.
  async 'coach-report-paused'(coachUid, athleteUid, checkpointKey, dir) {
    const coach = load('coach');
    coach._internals.reportHooks.afterCompose = async (attempt) => {
      if (attempt === 1) await pauseAt(dir, 'composed');
    };
    try {
      const made = await coach._internals.generateReport(coachUid, athleteUid, checkpointKey, 'Pacific/Auckland');
      return { ok: true, made };
    } catch (err) {
      return { ok: false, newer: !!err.ownedByNewer, error: String(err.message) };
    }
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

/**
 * Exits once every request this release started has finished. A transaction
 * that refuses by throwing is rolled back by a request the SDK does not wait
 * for. Exiting at once could leave that transaction's locks in the emulator,
 * and the next writer of those documents would time out (CR01.a T1.9: the
 * restore after a refused hand-over). terminate() waits for pending requests.
 */
async function exitWith(code) {
  try {
    await db.terminate();
  } catch (err) {
    process.stderr.write(`terminate: ${err && err.message}\n`);
  }
  process.exit(code);
}

actions[name](...args)
  .then((result) => {
    process.stdout.write(`\n${JSON.stringify({ formula: LEADERBOARD_FORMULA_VERSION, result: result || null })}\n`);
    return exitWith(0);
  })
  .catch((err) => {
    process.stderr.write(`${err && err.stack}\n`);
    return exitWith(2);
  });
