// Checks everything derived from one athlete's training against a fresh replay
// of their original workouts. Read-only.
//
// Comparing derived documents with each other is not enough. If a day score is
// missing, the month, the profile and the board can all agree on the same
// wrong total. Comparing only the lifetime records is not enough either: a day
// can be missing without changing one. So this compares every single
// contribution, day score and month, and names the date and category.
//
// ── Why one transaction ─────────────────────────────────────────────────────
// Each athlete is read in ONE read-only transaction: workouts, weigh-ins and
// everything derived from them, all at the same moment. It takes no locks. A
// trigger still has to run after each workout write, so an athlete who is
// training can differ for a moment. One with a problem is checked again after
// a short wait, and only a problem that stays is reported (checkAll).

'use strict';

const admin = require('firebase-admin');

const { pickBodyweightAsOf, weightEntryOfDoc } = require('./bodyweight');
const { canonicalJson, memoryStore, rebuildAll } = require('./store');
const { dayDocIdV2, isCurrentState } = require('./store_v2');
const { summarizeWorkoutDayV2 } = require('./reducer_v2');
const { scoringSexOf } = require('./re_points');
const { matchRecords, recordDayKey } = require('./saved_records');
const { replay } = require('./rebuild_dry_run');
const { isActive } = require('./rebuild_job');
const {
  ALL_TIME_PERIOD,
  CATEGORY_KEYS,
  LEADERBOARD_FORMULA_VERSION,
  allTimeEntryFromSnapshot,
  monthEntryFromDays,
} = require('../leaderboard/reducer');
const { liveWindow, monthlySnapshot } = require('../leaderboard/monthly_performance');
const {
  LEADERBOARD_VISIBLE_FIELD,
  isLeaderboardEligibleUid,
  isLeaderboardVisible,
} = require('../leaderboard/eligibility');

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Waits between attempts, for the triggers of a workout saved just now. */
const RETRY_DELAYS_MS = [3000, 10000];

function db() {
  return admin.firestore();
}
const dataOf = (snap) => (snap && snap.exists ? snap.data() : null);

/**
 * [doc] without the stamps that change on every write. `sourceMs` records
 * WHEN the workout version was saved (closing.js), never what it scores.
 */
function bare(doc) {
  if (!doc) return null;
  const copy = Object.assign({}, doc);
  delete copy.updatedAt;
  delete copy.updatedAtMs;
  delete copy.sourceMs;
  return copy;
}
const same = (a, b) => canonicalJson(bare(a)) === canonicalJson(bare(b));

/** The problem with one set of documents: missing, extra or different. */
function diffDocs(what, expected, stored, describe) {
  const problems = [];
  for (const id of [...new Set([...expected.keys(), ...stored.keys()])].sort()) {
    const want = expected.get(id) || null;
    const have = stored.get(id) || null;
    if (same(want, have)) continue;
    const reason = !have ? 'is missing' : !want ? 'should not exist' : 'differs from the workouts';
    problems.push(Object.assign({ what, reason }, describe(id, want, have)));
  }
  return problems;
}

/** Reads the athlete's training and, through [extra], anything derived from it. */
async function readAtOneMoment(uid, extra) {
  const user = db().collection('users').doc(uid);
  return db().runTransaction(async (tx) => {
    const [workouts, weights, userSnap, publicSnap, showcaseSnap, rest] = await Promise.all([
      tx.get(user.collection('workouts')),
      tx.get(user.collection('weights')),
      tx.get(user),
      tx.get(db().collection('users_public').doc(uid)),
      tx.get(db().collection('users_showcase').doc(uid)),
      extra(tx, user),
    ]);
    const weighIns = weights.docs.map(weightEntryOfDoc);
    const showcase = dataOf(showcaseSnap) || {};
    const publicData = dataOf(publicSnap);
    return Object.assign({
      uid,
      user: dataOf(userSnap),
      publicData,
      allWorkouts: workouts.docs.map((d) => [d.id, d.data()]),
      workouts: workouts.docs.filter((d) => DATE_KEY_RE.test(d.id)).map((d) => [d.id, d.data()]),
      bodyweightAsOf: async (dateKey) => pickBodyweightAsOf(weighIns, dateKey),
      // The same fallback as firestore_store.readSnapshotField.
      published: (field) => showcase[field] || (publicData && publicData[field]) || null,
    }, rest);
  }, { readOnly: true });
}

/**
 * Runs [check] for every athlete, then again for anyone with a problem, after
 * each wait in [delaysMs]. Returns their results in the order of [uids]. A
 * check that fails is a problem too, so it can never look clean.
 *
 * A result must stay small: it is kept until the end, the history is not.
 */
async function checkAll(uids, check, options) {
  const { concurrency, delaysMs } = Object.assign(
    { concurrency: 4, delaysMs: RETRY_DELAYS_MS }, options);
  const results = new Map();
  let todo = [...uids];
  for (let attempt = 0; ; attempt += 1) {
    const queue = [...todo];
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length) {
        const uid = queue.shift();
        try {
          results.set(uid, await check(uid));
        } catch (err) {
          const reason = `failed: ${(err && err.message) || err}`;
          results.set(uid, { uid, workoutDays: 0, problems: [{ what: 'check', reason }] });
        }
      }
    }));
    todo = todo.filter((uid) => results.get(uid).problems.length);
    if (!todo.length || attempt >= delaysMs.length) return uids.map((uid) => results.get(uid));
    await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
  }
}

// ── V1 ──────────────────────────────────────────────────────────────────────

/** Every V1 day and the profile, against the workouts. */
async function checkV1(uid) {
  const a = await readAtOneMoment(uid, async (tx, user) => ({
    days: new Map((await tx.get(user.collection('showcaseDays'))).docs.map((d) => [d.id, d.data()])),
    state: dataOf(await tx.get(user.collection('showcase').doc('state'))),
  }));
  const memory = memoryStore({ bodyweightAsOf: a.bodyweightAsOf });
  const snapshot = await rebuildAll(memory, a.workouts);
  const want = await memory.getState();
  const problems = diffDocs('V1 day', memory._days, a.days, (id, w, h) => {
    const day = w || h;
    return { dateKey: day.dateKey, category: day.slot };
  });

  const hasLifts = (s) => !!s && Object.keys(s.lifts || {}).length > 0;
  const published = a.published('profileShowcaseV1');
  if (hasLifts(snapshot) || hasLifts(published)) {
    if (!same(snapshot, published)) {
      problems.push({ what: 'V1 profile', reason: published ? 'differs from the workouts' : 'is missing' });
    }
    if (!a.state || a.state.schema !== want.schema || a.state.formulaVersion !== want.formulaVersion) {
      problems.push({ what: 'V1 state', reason: 'is not on this formula' });
    }
  }
  return { uid, snapshot, published, workoutDays: a.workouts.length, problems };
}

// ── V2, day scores, the monthly profile and the board entries ───────────────

/** How one day score differs, category by category (pure). */
function dayScoreProblems(dateKey, want, have) {
  const out = [];
  for (const k of CATEGORY_KEYS) {
    const w = (want && want.categories && want.categories[k]) || null;
    const h = (have && have.categories && have.categories[k]) || null;
    if (canonicalJson(w) === canonicalJson(h)) continue;
    const text = (c) => (c ? `${c.exerciseId} with ${c.pointsUnits}` : 'nothing');
    out.push({
      what: 'day score', dateKey, category: k,
      reason: `is ${text(h)}, but the workouts give ${text(w)}`,
    });
  }
  if (!out.length) {
    const reason = !have ? 'is missing' : !want ? 'should not exist' : 'differs from the workouts';
    out.push({ what: 'day score', dateKey, reason });
  }
  return out;
}

/** How the monthly profile differs, month by month (pure). */
function monthlyProblems(want, have) {
  if (same(want, have)) return [];
  if (!have) return [{ what: 'monthly profile', reason: 'is missing' }];
  const out = [];
  for (const [periodKey, month] of Object.entries(want.months)) {
    const stored = (have.months && have.months[periodKey]) || null;
    if (canonicalJson(month) === canonicalJson(stored)) continue;
    const off = CATEGORY_KEYS.filter((k) => canonicalJson(month.categories[k]) !==
      canonicalJson((stored && stored.categories && stored.categories[k]) || null));
    for (const category of off.length ? off : [undefined]) {
      out.push({
        what: 'monthly profile', dateKey: periodKey, category,
        reason: stored ? 'differs from the workouts' : 'is missing',
      });
    }
  }
  if (!out.length) out.push({ what: 'monthly profile', reason: 'covers another month or formula' });
  return out;
}

/**
 * Every V2 contribution, day score, record and month of [uid], against their
 * workouts. With [periods] and [planEntry], also the entry the cut-over would
 * publish for each board (cutover.checkAgainstWorkouts):
 *   planEntry(periodKey, athlete) → the entry, or null
 *
 * `shown` is false for someone no board may list: they opted out, are
 * excluded, or have no account.
 */
async function checkV2(uid, { nowMs, periods, planEntry } = {}) {
  const a = await readAtOneMoment(uid, async (tx, user) => {
    const showcase = user.collection('showcase');
    const [days, scores, state, built, job, monthly] = await Promise.all([
      tx.get(showcase.doc('v2').collection('days')),
      tx.get(user.collection('rePointDays')),
      tx.get(showcase.doc('stateV2')),
      tx.get(showcase.doc('leaderboardState')),
      tx.get(db().collection('profileRebuildJobs').doc(uid)),
      tx.get(db().collection('users_showcase_monthly').doc(uid)),
    ]);
    const byId = (q) => new Map(q.docs.map((d) => [d.id, d.data()]));
    return {
      days: byId(days),
      scores: byId(scores),
      state: dataOf(state),
      built: dataOf(built),
      job: dataOf(job),
      monthly: dataOf(monthly),
    };
  });
  const sex = a.user ? a.user.sex : null;
  const fresh = await replay(uid, {
    workouts: a.workouts,
    sex,
    publicData: a.publicData,
    bodyweightAsOf: a.bodyweightAsOf,
  });
  const keyed = (list, id) => new Map(list.map((d) => [id(d), d]));
  const wantDays = keyed(fresh.v2Days, (d) => dayDocIdV2(d.slot, d.dateKey));
  const wantScores = keyed(fresh.dayScores, (d) => d.dateKey);

  const problems = [];
  if (isActive(a.job)) problems.push({ what: 'rebuild', reason: 'is still running' });
  else if (a.job && a.job.status === 'error') problems.push({ what: 'rebuild', reason: 'failed' });
  problems.push(...diffDocs('V2 day', wantDays, a.days, (id, w, h) => {
    const day = w || h;
    return { dateKey: day.dateKey, category: day.slot };
  }));
  for (const d of [...new Set([...wantScores.keys(), ...a.scores.keys()])].sort()) {
    const want = wantScores.get(d) || null;
    const have = a.scores.get(d) || null;
    if (!same(want, have)) problems.push(...dayScoreProblems(d, want, have));
  }

  const hasRecords = (s) => !!s && Object.keys(s.categories || {}).length > 0;
  const published = a.published('profileShowcaseV2');
  const hasProfile = hasRecords(fresh.snapshot) || hasRecords(published);
  if (hasProfile && !same(fresh.snapshot, published)) {
    problems.push({ what: 'V2 profile', reason: published ? 'differs from the workouts' : 'is missing' });
  }
  if (wantDays.size && !isCurrentState(a.state)) {
    problems.push({ what: 'V2 state', reason: 'is not on this formula' });
  }
  const isBuilt = !!a.built && a.built.formulaVersion === LEADERBOARD_FORMULA_VERSION;
  if (wantDays.size && !isBuilt) {
    problems.push({ what: 'leaderboard state', reason: 'is not on this formula' });
  }
  // Someone who has never trained may have no monthly profile at all.
  if (wantDays.size || a.monthly) {
    const { currentMonthKey } = require('../leaderboard/board_formula');
    const months = liveWindow(currentMonthKey(nowMs || Date.now()));
    problems.push(...monthlyProblems(
      monthlySnapshot(
        months,
        new Map(months.map((p) => [p, fresh.dayScores.filter((d) => d.periodKey === p)])),
        LEADERBOARD_FORMULA_VERSION,
      ),
      a.monthly,
    ));
  }

  // The account is users/{uid}, as for the boards (CR05.b).
  const hasAccount = !!a.user;
  const visible = isLeaderboardVisible(a.user);
  const shown = hasAccount && visible && isLeaderboardEligibleUid(uid);
  for (const periodKey of periods || []) {
    let want = null;
    if (shown) {
      want = periodKey === ALL_TIME_PERIOD
        ? allTimeEntryFromSnapshot(uid, fresh.snapshot, a.publicData).entry
        : monthEntryFromDays(uid, periodKey, fresh.dayScores, a.publicData);
    }
    const planned = planEntry(periodKey, {
      uid,
      hasAccount,
      visible,
      state: a.built,
      job: a.job,
      hasWorkouts: a.allWorkouts.length > 0,
      profile: a.publicData,
      snapshot: published,
      days: [...a.scores.values()].filter((d) => d.periodKey === periodKey),
    });
    const reason = entryDifference(want, planned);
    if (reason) problems.push({ what: 'planned entry', dateKey: periodKey, reason });
  }
  return {
    uid,
    shown,
    snapshot: fresh.snapshot,
    workoutDays: a.workouts.length,
    legacy: classifyLegacyWorkouts(a.allWorkouts, sex),
    problems,
  };
}

/** How a board entry differs from the one the workouts give (pure), or null. */
function entryDifference(want, have) {
  if (!want && !have) return null;
  if (!have) return 'is missing';
  if (!want) return 'should not be there';
  const units = (e) => e.categoryTotalsUnits || e.categoryBestUnits || {};
  for (const k of CATEGORY_KEYS) {
    if ((units(want)[k] || 0) !== (units(have)[k] || 0)) {
      return `has ${units(have)[k] || 0} for ${k}, but the workouts give ${units(want)[k] || 0}`;
    }
  }
  if (want.totalPointsUnits !== have.totalPointsUnits) {
    return `has ${have.totalPointsUnits} in total, but the workouts give ${want.totalPointsUnits}`;
  }
  return same(want, have) ? null : 'has other details than the workouts give';
}

// ── Workouts that are not saved under a date ────────────────────────────────

/**
 * Counts the workouts whose id is not a date (pure). Scoring has never used
 * them, and this does not change that. Each is counted once:
 *   nonScoring  no exercise that earns RE Points. It can still be the only
 *               record of that training.
 *   noDate      its day cannot be known
 *   exact, ambiguous, wrongDay, similar, unique
 *               how ALL its sets compare with the athlete's other records
 *               (saved_records.js), and not only its best ones. Two records
 *               can share a best set while one holds training found nowhere
 *               else.
 *
 * These counts are never evidence that a workout can be changed or deleted,
 * not even an exact one. That needs its own review and approval.
 */
function classifyLegacyWorkouts(allWorkouts, sex) {
  const out = {
    total: 0, nonScoring: 0, noDate: 0, exact: 0, ambiguous: 0, wrongDay: 0, similar: 0, unique: 0,
  };
  const options = { bodyweight: null, sex: scoringSexOf(sex) };
  const matches = matchRecords(allWorkouts);
  for (const [id, data] of allWorkouts) {
    if (!matches.has(id)) continue; // a day's own record
    out.total += 1;
    const dateKey = recordDayKey(id, data && data.date) || '2000-01-01';
    const scores = Object.keys(summarizeWorkoutDayV2(dateKey, data, options)).length > 0;
    out[scores ? matches.get(id) : 'nonScoring'] += 1;
  }
  return out;
}

/** "2026-12-03 horizontalPress: day score is …" */
function describeProblem(p) {
  const where = [p.dateKey, p.category].filter(Boolean).join(' ');
  return `${where ? `${where}: ` : ''}${p.what} ${p.reason}`;
}

module.exports = {
  RETRY_DELAYS_MS,
  checkAll,
  checkV1,
  checkV2,
  classifyLegacyWorkouts,
  dayScoreProblems,
  describeProblem,
  diffDocs,
  entryDifference,
  monthlyProblems,
  sameDerived: same,
};

/**
 * Why --verify must not run from this checkout, or null (pure, CR04.b/replay).
 * The verifiers compare stored private data with a replay on THIS code's
 * formula. While another formula is the active one, the stored data is on
 * that formula, and every athlete would look wrong: a repair prompted by it
 * would move them to the wrong formula. So they run from the active release.
 * A candidate may verify only its own rebuild (ROLLOUT.md step 6), and only
 * when the operator says so with --candidate.
 */
function verifierRefusal(scoring, { candidate } = {}) {
  const { Role, whyNotScoring } = require('../leaderboard/board_formula');
  const { LEADERBOARD_FORMULA_VERSION } = require('../leaderboard/reducer');
  if (scoring.role === Role.ACTIVE) return null;
  if (scoring.role === Role.CANDIDATE) {
    if (candidate) return null;
    return `${LEADERBOARD_FORMULA_VERSION} is not the active formula: ${scoring.authority.formulaVersion} is `
      + `(generation ${scoring.authority.generation}). Verify from the exact commit of `
      + `${scoring.authority.formulaVersion}. Only after this release's own rebuild (ROLLOUT.md step 6) add --candidate`;
  }
  if (scoring.role === Role.SUPERSEDED) {
    return `${whyNotScoring(scoring)}. Verify from the exact commit of ${scoring.authority.formulaVersion}`;
  }
  return `the activation history is not positive (${whyNotScoring(scoring)}), so no formula can be verified`;
}

module.exports.verifierRefusal = verifierRefusal;
