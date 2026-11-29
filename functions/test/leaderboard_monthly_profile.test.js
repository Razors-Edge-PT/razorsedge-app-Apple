'use strict';

// The profile's THIS MONTH snapshot (profileMonthlyV1): the credited daily
// winners behind a monthly leaderboard total, with the set, E1RM and
// historical bodyweight each was scored from.
//
// Workouts go through the REAL profile V2 store and leaderboard store, as in
// leaderboard.test.js. fixtures/profile_monthly_sample.json is asserted here to
// be exactly what the server builds, and parsed by the app's own tests
// (test/profile_monthly_test.dart). Regenerate it deliberately with
//   UPDATE_FIXTURES=1 node --test test/leaderboard_monthly_profile.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { applyWorkoutDayV2, refreshV2, memoryStoreV2 } = require('../showcase/store_v2');
const { runRebuildToCompletion, memoryIo } = require('../showcase/rebuild_job');
const { localDateKey } = require('../coach/coverage');
const { BODYWEIGHT_TZ, pickBodyweightAsOf } = require('../showcase/bodyweight');
const { showcaseE1rm } = require('../showcase/e1rm_spec');
const { reCoefficient, Sex } = require('../showcase/re_points');
const {
  CATEGORY_KEYS,
  LEADERBOARD_FORMULA_VERSION,
  monthEntryFromDays,
  scoreDay,
  toUnits,
} = require('../leaderboard/reducer');
const { EXCLUDED_LEADERBOARD_UIDS } = require('../leaderboard/eligibility');
const { runReconciliation } = require('../leaderboard/reconcile');
const {
  applyRequest,
  memoryLeaderboardStore,
  recomputeDates,
  recomputeMonth,
  refreshMonthly,
  rebuildUser,
} = require('../leaderboard/store');
const {
  MONTHLY_PERFORMANCE_SCHEMA,
  MONTHLY_PERFORMANCE_VERSION,
  MonthStatus,
  liveWindow,
  monthPerformance,
  needsPerformance,
  nextPeriodKey,
} = require('../leaderboard/monthly_performance');

const ID = {
  bench: 'AmfUWbF1DH3I7qPAdh5k',
  dbBench: 'kTs5fLSTKjUkUZL10iii',
  chin: 'XM9026peNIu0R8qh7UqY',
  lat: '1XOIXxeLFhgmgjZS9Cyq',
  dip: 'FtayDmR5BVnGS1FXlXLL',
  deadlift: 'MsGl7e9yanDeEnYX0e4X',
  sumo: '10pEctikt6PP8eAg9Eip',
  squat: 'heeBViVINHO6tUScSd6y',
  safetyBarSquat: 'bkFLZMLPvUv3GN1y7QT3',
};
const MONTH = '2026-11';
const NEXT = '2026-12';

const row = (exerciseId, ...sets) => ({ exerciseId, name: 'x', sets });
const workout = (...rows) => ({ exercises: rows });
const units = (e1rm, factor, bw) =>
  toUnits(Number((e1rm * factor * reCoefficient(Sex.MALE, bw)).toFixed(4)));
const clone = (v) => JSON.parse(JSON.stringify(v));

/** One athlete over the real V2 and leaderboard stores. */
function athlete(options) {
  const o = options || {};
  const uid = o.uid || 'a';
  const weighIns = (o.weighIns || [['2026-10-01', 80]])
    .map(([dateKey, weight], i) => ({ id: `w${i}`, dateKey, weight }));
  const bw = (d) => pickBodyweightAsOf(weighIns, d);
  const clock = { period: MONTH };
  const flags = { visible: o.visible !== false };
  const v2 = memoryStoreV2({ bodyweightAsOf: bw, sex: 'M' });
  const entries = new Map();
  const lb = memoryLeaderboardStore(uid, {
    v2Days: () => [...v2._days.values()],
    bodyweightAsOf: bw,
    sex: 'M',
    publicProfile: async () => ({ username: uid, profileShowcaseV2: await v2.getSnapshot() }),
    entries,
    leaderboardVisible: () => flags.visible,
    currentPeriodKey: () => clock.period,
  });
  return {
    uid, v2, lb, entries, weighIns, clock, flags,
    /** What showcaseOnWorkoutWrite does. null deletes the workout. */
    async log(dateKey, data) {
      const r = await applyWorkoutDayV2(v2, dateKey, data);
      if (r.changed) await applyRequest(lb, { dateKeys: [dateKey] });
      return r;
    },
    /** What showcaseOnWeightWrite does. */
    async weighInChanged(sinceDateKey) {
      await refreshV2(v2, { bodyweight: true, sinceDateKey });
      await applyRequest(lb, { sinceDateKey });
    },
    snapshot: () => lb._monthly.snapshot,
    month: (p) => lb._monthly.snapshot.months[p || MONTH],
    entry: (p) => entries.get(`${p || MONTH}/${uid}`) || null,
  };
}

/** The published month must equal the leaderboard's, in integer units. */
function assertMatchesEntry(month, entry) {
  let total = 0;
  for (const k of CATEGORY_KEYS) {
    const cat = month.categories[k];
    const sum = cat.history.reduce((s, r) => s + r.pointsUnits, 0);
    assert.strictEqual(sum, cat.totalPointsUnits, `${k}: rows add up to the category total`);
    assert.strictEqual(sum, entry ? entry.categoryTotalsUnits[k] : 0, `${k}: equals the leaderboard`);
    assert.strictEqual(new Set(cat.history.map((r) => r.dateKey)).size, cat.history.length, `${k}: one row per date`);
    total += sum;
  }
  assert.strictEqual(month.totalPointsUnits, total);
  assert.strictEqual(total, entry ? entry.totalPointsUnits : 0);
}

/** A day document as stored before winners kept their performance. */
function legacyDay(day) {
  const d = clone(day);
  for (const c of Object.values(d.categories)) {
    for (const f of ['e1rm', 'bodyweightKg', 'bodyweightDateKey', 'loadBasis', 'addedKg', 'totalKg']) delete c[f];
  }
  return d;
}

// ── What a row shows ────────────────────────────────────────────────────────

test('a row is the winning set itself: load, reps, its E1RM and the bodyweight used', async () => {
  const a = athlete();
  await a.log('2026-11-02', workout(row(ID.bench,
    { weight: 60, reps: 10 }, { id: 'top', weight: 120, reps: 6 }, { weight: 100, reps: 8 })));
  const [r] = a.month().categories.horizontalPress.history;
  const day = a.lb._days.get('2026-11-02').categories.horizontalPress;
  assert.deepStrictEqual(r, {
    dateKey: '2026-11-02',
    slot: 'bench',
    exerciseId: ID.bench,
    displayName: 'Bench Press, Barbell',
    pointsUnits: units(showcaseE1rm(120, 6), 1, 80),
    setKey: 'top',
    fingerprint: day.fingerprint,
    weight: 120,
    reps: 6,
    e1rm: showcaseE1rm(120, 6),
    bodyweightKg: 80,
    bodyweightDateKey: '2026-10-01',
  });
  assertMatchesEntry(a.month(), a.entry());
});

test('the winner is the higher RE Points, even with a much lower E1RM', async () => {
  const a = athlete();
  await a.log('2026-11-02', workout(
    row(ID.bench, { weight: 100, reps: 1 }),
    row(ID.dbBench, { weight: 50, reps: 1 }), // 50 × 2.11 beats 100 × 1.0
  ));
  const cat = a.month().categories.horizontalPress;
  assert.strictEqual(cat.history.length, 1);
  assert.strictEqual(cat.history[0].exerciseId, ID.dbBench);
  assert.strictEqual(cat.history[0].e1rm, showcaseE1rm(50, 1));
  assert.strictEqual(cat.totalPointsUnits, units(50, 2.11, 80));
  assert.deepStrictEqual(cat.best, {
    dateKey: '2026-11-02', exerciseId: ID.dbBench, pointsUnits: units(50, 2.11, 80),
  });
});

test('two exercises of one category on one date are never both credited', async () => {
  const a = athlete();
  await a.log('2026-11-02', workout(
    row(ID.deadlift, { weight: 200, reps: 1 }),
    row(ID.sumo, { weight: 210, reps: 1 }),
    row(ID.deadlift, { weight: 190, reps: 2 }), // the same exercise again
  ));
  const cat = a.month().categories.hipHinge;
  assert.deepStrictEqual(cat.history.map((r) => r.exerciseId), [ID.sumo]);
  assert.strictEqual(cat.totalPointsUnits, units(210, 0.74, 80));
  assertMatchesEntry(a.month(), a.entry());
});

test('different winners on different dates add up, newest first; best keeps the earlier of a tie', async () => {
  const a = athlete();
  await a.log('2026-11-09', workout(row(ID.safetyBarSquat, { weight: 150, reps: 1 })));
  await a.log('2026-11-02', workout(row(ID.squat, { weight: 150, reps: 1 })));
  await a.log('2026-11-16', workout(row(ID.squat, { weight: 140, reps: 1 })));
  const cat = a.month().categories.squatPattern;
  assert.deepStrictEqual(cat.history.map((r) => [r.dateKey, r.exerciseId]), [
    ['2026-11-16', ID.squat], ['2026-11-09', ID.safetyBarSquat], ['2026-11-02', ID.squat],
  ]);
  assert.strictEqual(cat.totalPointsUnits, 2 * units(150, 0.8, 80) + units(140, 0.8, 80));
  assert.strictEqual(cat.best.dateKey, '2026-11-02');
  assertMatchesEntry(a.month(), a.entry());
});

test('bodyweight-loaded lifts keep added and combined load, and the combined E1RM scored', async () => {
  const a = athlete();
  await a.log('2026-11-02', workout(
    row(ID.chin, { weight: 20, reps: 3, setIndex: 0 }), // WES2: the added load
    row(ID.dip, { weight: 100, reps: 2, weightAdded: 25 }), // legacy total, typed added
  ));
  const chin = a.month().categories.verticalPull.history[0];
  assert.deepStrictEqual(
    [chin.weight, chin.loadBasis, chin.addedKg, chin.totalKg, chin.bodyweightKg],
    [20, 'added', 20, 100, 80],
  );
  assert.strictEqual(chin.e1rm, showcaseE1rm(100, 3));
  assert.strictEqual(chin.pointsUnits, units(showcaseE1rm(100, 3), 1, 80));
  const dip = a.month().categories.overheadPress.history[0];
  assert.deepStrictEqual([dip.weight, dip.loadBasis, dip.addedKg, dip.totalKg], [100, 'absolute', 25, 105]);
  assert.strictEqual(dip.pointsUnits, units(showcaseE1rm(105, 2), 0.63, 80));
});

// ── Historical bodyweight ───────────────────────────────────────────────────

test('each row uses the bodyweight recorded for ITS date, never the current one', async () => {
  const a = athlete({ weighIns: [['2026-10-30', 80], ['2026-11-10', 84], ['2026-11-25', 90]] });
  for (const d of ['2026-11-02', '2026-11-12']) await a.log(d, workout(row(ID.bench, { weight: 100, reps: 1 })));
  const rows = a.month().categories.horizontalPress.history;
  assert.deepStrictEqual(rows.map((r) => [r.dateKey, r.bodyweightKg, r.bodyweightDateKey]), [
    ['2026-11-12', 84, '2026-11-10'], ['2026-11-02', 80, '2026-10-30'],
  ]);
  assert.deepStrictEqual(rows.map((r) => r.pointsUnits), [units(100, 1, 84), units(100, 1, 80)]);
});

test('adding, editing and deleting a weigh-in updates exactly the affected rows', async () => {
  const a = athlete({ weighIns: [['2026-10-30', 80]] });
  for (const d of ['2026-11-02', '2026-11-12']) await a.log(d, workout(row(ID.bench, { weight: 100, reps: 1 })));
  const view = () => a.month().categories.horizontalPress.history.map((r) => [r.dateKey, r.bodyweightKg, r.pointsUnits]);
  const early = ['2026-11-02', 80, units(100, 1, 80)];

  a.weighIns.push({ id: 'new', dateKey: '2026-11-10', weight: 84 });
  await a.weighInChanged('2026-11-10');
  assert.deepStrictEqual(view(), [['2026-11-12', 84, units(100, 1, 84)], early]);
  assertMatchesEntry(a.month(), a.entry());

  a.weighIns[1].weight = 82;
  await a.weighInChanged('2026-11-10');
  assert.deepStrictEqual(view(), [['2026-11-12', 82, units(100, 1, 82)], early]);

  a.weighIns.pop();
  await a.weighInChanged('2026-11-10');
  assert.deepStrictEqual(view(), [['2026-11-12', 80, units(100, 1, 80)], early]);

  // No bodyweight at all: nothing can be scored, and none is invented.
  a.weighIns.pop();
  await a.weighInChanged('2026-10-30');
  assert.strictEqual(a.month().totalPointsUnits, 0);
  assert.deepStrictEqual(view(), []);
  assertMatchesEntry(a.month(), a.entry());
});

// ── Lifecycle ───────────────────────────────────────────────────────────────

test('editing a workout replaces its row (and winner); deleting it removes the row', async () => {
  const a = athlete();
  await a.log('2026-11-02', workout(row(ID.deadlift, { weight: 200, reps: 1 })));
  await a.log('2026-11-04', workout(row(ID.deadlift, { weight: 180, reps: 1 })));
  await a.log('2026-11-02', workout(row(ID.deadlift, { weight: 100, reps: 1 }), row(ID.sumo, { weight: 150, reps: 1 })));
  const cat = () => a.month().categories.hipHinge;
  assert.deepStrictEqual(cat().history.map((r) => [r.exerciseId, r.weight]), [[ID.deadlift, 180], [ID.sumo, 150]]);
  assertMatchesEntry(a.month(), a.entry());
  await a.log('2026-11-04', null);
  assert.deepStrictEqual(cat().history.map((r) => r.dateKey), ['2026-11-02']);
  assert.strictEqual(cat().best.exerciseId, ID.sumo);
  await a.log('2026-11-02', null);
  assert.strictEqual(a.month().totalPointsUnits, 0);
  assert.strictEqual(a.month().status, MonthStatus.READY, 'an explicit, confirmed empty month');
  assert.strictEqual(a.entry(), null);
});

test('duplicate, retried and out-of-order deliveries converge and write nothing more', async () => {
  const days = {
    '2026-11-03': workout(row(ID.bench, { weight: 100, reps: 1 })),
    '2026-11-05': workout(row(ID.dbBench, { weight: 50, reps: 2 })),
    '2026-11-08': workout(row(ID.squat, { weight: 150, reps: 3 }), row(ID.chin, { weight: 10, reps: 5, setIndex: 0 })),
  };
  const keys = Object.keys(days);
  const a = athlete();
  for (const d of keys) await a.log(d, days[d]);
  const b = athlete();
  for (const d of [...keys].reverse()) await b.log(d, days[d]);
  assert.deepStrictEqual(a.snapshot(), b.snapshot());

  const { writes } = a.lb._monthly;
  for (const d of [...keys, ...keys]) await applyRequest(a.lb, { dateKeys: [d] });
  await applyRequest(a.lb, { sinceDateKey: '' });
  await refreshMonthly(a.lb);
  await recomputeMonth(a.lb, MONTH);
  assert.strictEqual(a.lb._monthly.writes, writes, 'an unchanged snapshot is never rewritten');
  await rebuildUser(a.lb);
  assert.deepStrictEqual(a.snapshot(), b.snapshot(), 'a rebuild reproduces it exactly');
});

test('it equals the leaderboard entry for arbitrary training (seeded)', async () => {
  let seed = 20261129;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const ids = Object.values(ID);
  const a = athlete({ weighIns: [['2026-10-01', 80], ['2026-11-07', 83.4], ['2026-11-19', 79.2]] });
  await a.log('2026-11-01', workout(row(ID.bench, { weight: 60, reps: 5 })));
  for (let i = 0; i < 80; i += 1) {
    const date = `2026-${rnd(4) === 0 ? '12' : '11'}-${String(1 + rnd(28)).padStart(2, '0')}`;
    const rows = Array.from({ length: 1 + rnd(5) }, () =>
      row(ids[rnd(ids.length)], { weight: 20 + rnd(160), reps: 1 + rnd(10), setIndex: 0 }));
    await a.log(date, rnd(6) === 0 ? null : workout(...rows));
    for (const p of [MONTH, NEXT]) assertMatchesEntry(a.month(p), a.entry(p));
  }
  assert.ok(a.month().totalPointsUnits > 0 && a.month(NEXT).totalPointsUnits > 0);
});

// ── Months ──────────────────────────────────────────────────────────────────

test('period arithmetic crosses a year end', () => {
  assert.strictEqual(nextPeriodKey('2026-09'), '2026-10');
  assert.deepStrictEqual(liveWindow('2026-12'), ['2026-12', '2027-01']);
});

test('the next month is already an explicit empty record, so rollover never waits for a workout', async () => {
  const a = athlete();
  await a.log('2026-11-30', workout(row(ID.bench, { weight: 100, reps: 1 })));
  assert.deepStrictEqual(Object.keys(a.snapshot().months), [MONTH, NEXT]);
  assert.deepStrictEqual(
    [a.month(NEXT).periodKey, a.month(NEXT).status, a.month(NEXT).totalPointsUnits],
    [NEXT, MonthStatus.READY, 0],
  );
  for (const k of CATEGORY_KEYS) {
    assert.deepStrictEqual(a.month(NEXT).categories[k], { totalPointsUnits: 0, best: null, history: [] });
  }
});

test('rolling forward drops the finished month and keeps scores already in the new one', async () => {
  const a = athlete();
  await a.log('2026-11-30', workout(row(ID.bench, { weight: 100, reps: 1 })));
  // A device ahead of New Zealand: already the 1st there.
  await a.log('2026-12-01', workout(row(ID.squat, { weight: 150, reps: 1 })));
  assertMatchesEntry(a.month(NEXT), a.entry(NEXT));

  a.clock.period = NEXT;
  assert.strictEqual((await applyRequest(a.lb, { monthly: true })).monthly, 'set');
  assert.strictEqual(a.snapshot().currentPeriodKey, NEXT);
  assert.deepStrictEqual(Object.keys(a.snapshot().months), [NEXT, '2027-01']);
  assertMatchesEntry(a.month(NEXT), a.entry(NEXT));
  assert.strictEqual((await applyRequest(a.lb, { monthly: true })).monthly, 'unchanged');
});

test('a late event for a finished month never brings that month back', async () => {
  const a = athlete();
  await a.log('2026-11-30', workout(row(ID.bench, { weight: 100, reps: 1 })));
  a.clock.period = NEXT;
  await applyRequest(a.lb, { monthly: true });
  const before = clone(a.snapshot());
  await a.log('2026-11-30', workout(row(ID.bench, { weight: 110, reps: 1 })));
  assert.deepStrictEqual(a.snapshot(), before);
  assert.strictEqual(a.entry(MONTH).totalPointsUnits, units(110, 1, 80), 'the closed board still updates');
});

test('daily maintenance rolls snapshots before medals; a roll failure stops nothing', async () => {
  const deps = (roll, calls) => ({
    currentPeriodKey: () => NEXT,
    listOpenPeriods: async () => [],
    listStaleUids: async () => [],
    listQueue: async () => [],
    rollMonthlySnapshots: async (limit) => {
      calls.push(`roll ${limit}`);
      return roll();
    },
    listDirtyMedalBoards: async () => [],
    refreshMedals: async () => calls.push('medals'),
  });
  let calls = [];
  const ok = await runReconciliation(deps(() => ({ rolled: 3, failures: [{ uid: 'x', error: 'boom' }] }), calls));
  assert.deepStrictEqual(calls, ['roll 500', 'medals', 'medals']);
  assert.deepStrictEqual([ok.counts.monthlyRolled, ok.counts.monthlyRollFailed], [3, 1]);
  assert.deepStrictEqual(ok.failures, [{ uid: 'x', error: 'boom' }]);

  calls = [];
  const bad = await runReconciliation(deps(() => { throw new Error('query failed'); }, calls));
  assert.deepStrictEqual(calls, ['roll 500', 'medals', 'medals']);
  assert.strictEqual(bad.failures[0].error, 'query failed');
});

// ── Legacy days and rebuilds ────────────────────────────────────────────────

test('legacy day documents are re-scored from V2 contributions, points unchanged', async () => {
  const a = athlete();
  for (const [d, w] of [['2026-11-02', 100], ['2026-11-05', 105], ['2026-11-09', 102.5]]) {
    await a.log(d, workout(row(ID.bench, { weight: w, reps: 3 }), row(ID.chin, { weight: 15, reps: 4, setIndex: 0 })));
  }
  const expected = clone(a.snapshot());
  const entry = clone(a.entry());
  for (const [d, day] of a.lb._days) a.lb._days.set(d, legacyDay(day));
  assert.ok([...a.lb._days.values()].every(needsPerformance));
  a.lb._monthly.snapshot = null;

  // One new workout completes the whole month, not only its own date.
  assert.deepStrictEqual((await recomputeDates(a.lb, ['2026-11-09'])).days, ['2026-11-02', '2026-11-05', '2026-11-09']);
  assert.deepStrictEqual(a.snapshot(), expected);
  assert.deepStrictEqual(a.entry(), entry, 'the leaderboard entry is identical');
  assert.ok(![...a.lb._days.values()].some(needsPerformance));

  // So does a refresh with no training change (backfill, roll-forward).
  for (const [d, day] of a.lb._days) a.lb._days.set(d, legacyDay(day));
  a.lb._monthly.snapshot = null;
  assert.strictEqual(await refreshMonthly(a.lb), 'set');
  assert.deepStrictEqual(a.snapshot(), expected);
});

test('only live months are completed: an older month keeps its documents as they are', async () => {
  const a = athlete({ weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-10', workout(row(ID.bench, { weight: 100, reps: 1 })));
  await a.log('2026-11-02', workout(row(ID.bench, { weight: 100, reps: 1 })));
  a.lb._days.set('2026-09-10', legacyDay(a.lb._days.get('2026-09-10')));
  assert.ok(needsPerformance(a.lb._days.get('2026-09-10')));
  await recomputeDates(a.lb, ['2026-11-02']);
  assert.ok(needsPerformance(a.lb._days.get('2026-09-10')), 'left alone');
});

test('details that cannot be known are left out and the month says so', () => {
  const bw = { weightKg: 80, dateKey: '2026-11-01' };
  const set = { setKey: 's0', weight: 100, reps: 1 };
  const day = legacyDay(scoreDay('2026-11-02', [{
    slot: 'bench', dateKey: '2026-11-02', exerciseId: ID.bench, bestE1rm: set, heaviest: set, bestPoints: set, sets: [set], bodyweight: bw,
  }], null, Sex.MALE));
  const month = monthPerformance(MONTH, [day]);
  assert.strictEqual(month.status, MonthStatus.PARTIAL);
  const [r] = month.categories.horizontalPress.history;
  for (const f of ['e1rm', 'bodyweightKg', 'bodyweightDateKey']) assert.ok(!(f in r), `${f} is not invented`);
  assertMatchesEntry(month, monthEntryFromDays('a', MONTH, [day], {}));
});

test('a rebuild job publishes the snapshot, an empty month included', async () => {
  for (const history of [[['2026-11-02', workout(row(ID.bench, { weight: 100, reps: 1 }))]], [['2026-03-02', workout(row(ID.bench, { weight: 100, reps: 1 }))]]]) {
    const bw = () => ({ weightKg: 80, dateKey: '2026-01-01' });
    const v2 = memoryStoreV2({ bodyweightAsOf: bw, sex: 'M', workouts: () => history });
    const entries = new Map();
    const lb = memoryLeaderboardStore('a', {
      v2Days: () => [...v2._days.values()],
      bodyweightAsOf: bw,
      sex: 'M',
      publicProfile: async () => ({ profileShowcaseV2: await v2.getSnapshot() }),
      entries,
      currentPeriodKey: MONTH,
    });
    await v2.requestRebuild({ mode: 'full', reason: 'test' });
    const run = await runRebuildToCompletion(memoryIo(v2, lb));
    assert.strictEqual(run.job.status, 'done');
    assert.strictEqual(lb._monthly.snapshot.months[MONTH].status, MonthStatus.READY);
    assertMatchesEntry(lb._monthly.snapshot.months[MONTH], entries.get(`${MONTH}/a`) || null);
  }
});

test('a monthly refresh never mixes formulas: an unbuilt athlete is rebuilt instead', async () => {
  const requested = [];
  const lb = memoryLeaderboardStore('a', { currentPeriodKey: MONTH });
  await lb.setState({ formulaVersion: 'lb2-agg2-re3-e1rm1' });
  lb.requestRebuild = async (r) => requested.push(r);
  const r = await applyRequest(lb, { monthly: true, reason: 'month-roll' });
  assert.strictEqual(r.path, 'queued');
  assert.deepStrictEqual(requested, [{ mode: 'leaderboard', reason: 'month-roll' }]);
  assert.strictEqual(lb._monthly.snapshot, null);
});

// ── Privacy ─────────────────────────────────────────────────────────────────

test('it follows profile visibility: hidden and excluded athletes keep it, off every board', async () => {
  for (const options of [{ visible: false }, { uid: EXCLUDED_LEADERBOARD_UIDS[0] }]) {
    const a = athlete(options);
    await a.log('2026-11-02', workout(row(ID.bench, { weight: 100, reps: 1 })));
    assert.strictEqual(a.month().totalPointsUnits, units(100, 1, 80));
    assert.strictEqual(a.entries.size, 0, 'no public entry on any board');
  }
});

test('the public entry gains none of the private performance fields', async () => {
  const a = athlete();
  await a.log('2026-11-02', workout(row(ID.chin, { weight: 20, reps: 3, setIndex: 0 })));
  const json = JSON.stringify(a.entry());
  for (const f of ['e1rm"', 'bodyweight', 'addedKg', 'totalKg', 'loadBasis', '"weight"', '"reps"', 'setKey', 'fingerprint']) {
    assert.ok(!json.includes(f), f);
  }
});

// ── Contention ──────────────────────────────────────────────────────────────

test('the touched month is read last of the sources: concurrent changes conflict on it', async () => {
  const a = athlete();
  await a.log('2026-11-02', workout(row(ID.bench, { weight: 100, reps: 1 })));
  const reads = [];
  for (const name of ['getV2DaysForDates', 'getScoringSex', 'getPublicProfile', 'getLeaderboardVisible', 'listRePointDaysForPeriod', 'getMonthlySnapshot']) {
    const original = a.lb[name];
    a.lb[name] = (...args) => {
      reads.push(name === 'listRePointDaysForPeriod' ? args[0] : name);
      return original.apply(a.lb, args);
    };
  }
  await recomputeDates(a.lb, ['2026-11-02']);
  assert.deepStrictEqual(reads, [
    'getV2DaysForDates', 'getScoringSex', 'getPublicProfile', 'getLeaderboardVisible', NEXT, MONTH, 'getMonthlySnapshot',
  ]);
});

// ── Size and the shared fixture ─────────────────────────────────────────────

test('the largest possible snapshot is far below the 1 MiB document limit', () => {
  const win = (slot, exerciseId) => ({
    slot, exerciseId, displayName: 'Bulgarian Split Squat, Dumbbell', pointsUnits: 1234567, setKey: 'x'.repeat(36),
    fingerprint: 'f'.repeat(32), weight: 123.456, reps: 10, e1rm: 165.4321987, bodyweightKg: 85.25,
    bodyweightDateKey: '2026-10-01', loadBasis: 'absolute', addedKg: 38.206, totalKg: 123.456,
  });
  const days = Array.from({ length: 31 }, (_, i) => ({
    dateKey: `2026-12-${String(i + 1).padStart(2, '0')}`,
    periodKey: '2026-12',
    totalPointsUnits: 5 * 1234567,
    categories: Object.fromEntries(CATEGORY_KEYS.map((k) => [k, win('chinUp', ID.chin)])),
  }));
  const month = monthPerformance('2026-12', days);
  assert.strictEqual(CATEGORY_KEYS.reduce((n, k) => n + month.categories[k].history.length, 0), 155);
  assert.ok(2 * JSON.stringify(month).length < 200 * 1024);
});

test('fixtures/profile_monthly_sample.json is exactly what the server builds', async () => {
  const a = athlete({ weighIns: [['2026-10-28', 85], ['2026-11-15', 90]] });
  await a.log('2026-11-03', workout(
    row(ID.bench, { id: 'b1', weight: 120, reps: 6 }),
    row(ID.chin, { id: 'c1', weight: 53.5, reps: 3, setIndex: 0 }),
    row(ID.deadlift, { id: 'd1', weight: 220, reps: 2 }),
  ));
  await a.log('2026-11-10', workout(
    row(ID.bench, { id: 'b2', weight: 100, reps: 1 }),
    row(ID.dbBench, { id: 'db1', weight: 60, reps: 1 }), // wins on points, not E1RM
    row(ID.dip, { id: 'dip1', weight: 0, reps: 8, setIndex: 0 }),
  ));
  await a.log('2026-11-27', workout(
    row(ID.bench, { id: 'b3', weight: 120, reps: 6 }), // the same set, heavier athlete
    row(ID.lat, { id: 'l1', weight: 90, reps: 5 }),
    row(ID.sumo, { id: 's1', weight: 230, reps: 1 }),
  ));
  assertMatchesEntry(a.month(), a.entry());
  const snapshot = a.snapshot();
  assert.deepStrictEqual(
    [snapshot.schema, snapshot.version, snapshot.formulaVersion, snapshot.currentPeriodKey],
    [MONTHLY_PERFORMANCE_SCHEMA, MONTHLY_PERFORMANCE_VERSION, LEADERBOARD_FORMULA_VERSION, MONTH],
  );
  const built = {
    snapshot,
    leaderboard: {
      totalPointsUnits: a.entry().totalPointsUnits,
      categoryTotalsUnits: a.entry().categoryTotalsUnits,
      categoryExerciseBreakdown: a.entry().categoryExerciseBreakdown,
    },
  };
  const file = path.join(__dirname, 'fixtures', 'profile_monthly_sample.json');
  if (process.env.UPDATE_FIXTURES) fs.writeFileSync(file, `${JSON.stringify(built, null, 2)}\n`);
  assert.deepStrictEqual(clone(built), JSON.parse(fs.readFileSync(file, 'utf8')));
});

test('the app and the server agree on the NZ month at every pinned instant', () => {
  // test/profile_monthly_test.dart checks the app's own calendar against the
  // same file. This is the server's half, as in firestore_store.js.
  const file = path.join(__dirname, 'fixtures', 'nz_period_vectors.json');
  const vectors = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(vectors.length > 400, `${vectors.length} vectors`);
  for (const [instant, period] of vectors) {
    assert.strictEqual(
      localDateKey(new Date(instant), BODYWEIGHT_TZ).slice(0, 7), period, instant);
  }
});
