'use strict';

// The RE Points leaderboard: daily category winners, monthly sums, all-time
// from the profile, and the recompute / reconciliation / backfill paths.
//
// Workouts go through the REAL profile V2 store (showcase/store_v2) and the
// leaderboard reads its day contributions, exactly as in production.

const test = require('node:test');
const assert = require('node:assert');

const { applyWorkoutDayV2, refreshV2, memoryStoreV2 } = require('../showcase/store_v2');
const { pickBodyweightAsOf } = require('../showcase/bodyweight');
const { showcaseE1rm } = require('../showcase/e1rm_spec');
const { reCoefficient, Sex, RE_POINTS_FORMULA_VERSION } = require('../showcase/re_points');
const { RE_EXERCISES, reExerciseById } = require('../showcase/re_catalog');
const {
  scoreDay,
  toUnits,
  periodKeyOf,
  monthEntryFromDays,
  allTimeEntryFromSnapshot,
  identityOf,
  sameIdentity,
  LEADERBOARD_FORMULA_VERSION,
  ALL_TIME_PERIOD,
} = require('../leaderboard/reducer');
const { applyRequest, refreshAllTime, memoryLeaderboardStore, isBuilt } = require('../leaderboard/store');
const { runReconciliation, requestsOfItem, mergeQueueItem } = require('../leaderboard/reconcile');
const { parseArgs } = require('../scripts/backfill_leaderboard');
const {
  EXCLUDED_LEADERBOARD_UIDS,
  isLeaderboardEligibleUid,
} = require('../leaderboard/eligibility');

const ID = {
  bench: 'AmfUWbF1DH3I7qPAdh5k',
  dbBench: 'kTs5fLSTKjUkUZL10iii',
  dbBenchIncline: 'jtMoW3Nht1k97YgweteC',
  chin: 'XM9026peNIu0R8qh7UqY',
  lat: '1XOIXxeLFhgmgjZS9Cyq',
  ohpDb: 'RdsGazgdH0xgpjek0n3u',
  dip: 'FtayDmR5BVnGS1FXlXLL',
  deadlift: 'MsGl7e9yanDeEnYX0e4X',
  sumo: '10pEctikt6PP8eAg9Eip',
  hipThrustBarbell: 'LGhFj8o0sG3X12296UAh',
  hipThrustUnilateral: 'visub8iG0LIXYYCv5Qom',
  squat: 'heeBViVINHO6tUScSd6y',
  safetyBarSquat: 'bkFLZMLPvUv3GN1y7QT3',
  bssDb: 'ISXQqOEXLjMrPEs0xjgJ',
  bssBb: 'VUEvvjuo4cxBghNuux66',
  bssDeficit: 'xbePAZEtQIFEjvu2YaPV',
  pullUp: 'RFyjAjezFs8Rf7CQoaXz',
  pullUpWide: '63ryIPxgXVPX7jLtAecC',
  chinNeutral: 'yggnlBfsTeAnhBAhLkqF',
  jumpChin: 'JYl4Zl7wKrJGJOxb7sQP',
};

const row = (exerciseId, sets) => ({ exerciseId, name: 'x', sets });
const workout = (...rows) => ({ exercises: rows });
const units = (e1rm, factor, bw, sex) =>
  toUnits(Number((e1rm * factor * reCoefficient(sex || Sex.MALE, bw)).toFixed(4)));

/** One athlete: profile V2 store + leaderboard store over shared entries. */
function athlete(uid, options) {
  const o = options || {};
  const weighIns = (o.weighIns || []).map(([dateKey, weight], i) => ({ id: `w${i}`, dateKey, weight }));
  let sex = o.sex === undefined ? 'M' : o.sex;
  const bw = (d) => pickBodyweightAsOf(weighIns, d);
  const v2 = memoryStoreV2({ bodyweightAsOf: bw, sex });
  const entries = o.entries || new Map();
  let identity = { username: uid, photoURL: `https://x/${uid}.jpg` };
  const lb = memoryLeaderboardStore(uid, {
    v2Days: () => [...v2._days.values()],
    bodyweightAsOf: bw,
    sex: () => sex,
    publicProfile: async () =>
      Object.assign({}, identity, { email: 'secret@x', sex, profileShowcaseV2: await v2.getSnapshot() }),
    entries,
  });
  return {
    uid,
    v2,
    lb,
    entries,
    weighIns,
    /** A workout write: what showcaseOnWorkoutWrite + the users_public trigger do. */
    async log(dateKey, data) {
      const r = await applyWorkoutDayV2(v2, dateKey, data);
      if (r.changed) {
        await applyRequest(lb, r.path === 'bootstrap' ? { full: true } : { dateKeys: [dateKey] });
        await refreshAllTime(lb); // leaderboardOnPublicProfileWrite
      }
      return r;
    },
    month(p) {
      return entries.get(`${p}/${uid}`) || null;
    },
    allTime() {
      return entries.get(`${ALL_TIME_PERIOD}/${uid}`) || null;
    },
    day(d) {
      return lb._days.get(d) || null;
    },
    setSex(next) {
      sex = next;
      v2.setSex(next);
    },
    setIdentity(next) {
      identity = next;
    },
  };
}

// ── Config parity ───────────────────────────────────────────────────────────

test('scoring config is the profile catalogue (same factors, incl. 0.85 and 2.61)', () => {
  assert.strictEqual(reExerciseById(ID.lat).factor, 0.85);
  assert.strictEqual(reExerciseById(ID.ohpDb).factor, 2.61);
  assert.strictEqual(RE_EXERCISES.length, 20);
  assert.ok(LEADERBOARD_FORMULA_VERSION.includes(`re${RE_POINTS_FORMULA_VERSION}`));
});

test('period key comes from the canonical training date', () => {
  assert.strictEqual(periodKeyOf('2026-09-24'), '2026-09');
  assert.strictEqual(periodKeyOf('2026-10-01'), '2026-10');
  assert.strictEqual(periodKeyOf('bad'), null);
});

test('only the two configured test accounts are excluded from leaderboards', () => {
  assert.deepStrictEqual(EXCLUDED_LEADERBOARD_UIDS, [
    'LWXGJ5SlIzM4OxEkOdTuv6d1c5b2',
    'jhIB7Yi1whYwPvBSmK27KltJGn23',
  ]);
  for (const uid of EXCLUDED_LEADERBOARD_UIDS) {
    assert.strictEqual(isLeaderboardEligibleUid(uid), false);
    assert.strictEqual(isLeaderboardEligibleUid(`${uid}x`), true);
  }
  assert.strictEqual(isLeaderboardEligibleUid('real-athlete'), true);
});

test('excluded accounts produce neither monthly nor all-time entries', () => {
  const uid = EXCLUDED_LEADERBOARD_UIDS[0];
  const day = {
    dateKey: '2026-09-02',
    periodKey: '2026-09',
    totalPointsUnits: 500000,
    categories: { horizontalPress: { pointsUnits: 500000 } },
  };
  assert.strictEqual(
    monthEntryFromDays(uid, '2026-09', [day], { username: 'test' }),
    null,
  );
  assert.deepStrictEqual(
    allTimeEntryFromSnapshot(uid, { categories: {} }, { username: 'test' }),
    { entry: null },
  );
});

// ── Daily winners ───────────────────────────────────────────────────────────

test('best set of an exercise is the one that scores (RIR ignored)', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bench, [
    { weight: 100, reps: 5, rir: 0 },
    { weight: 110, reps: 3, rir: 4 },
    { weight: 90, reps: 8 },
  ])));
  const best = Math.max(showcaseE1rm(100, 5), showcaseE1rm(110, 3), showcaseE1rm(90, 8));
  assert.strictEqual(a.day('2026-09-02').categories.horizontalPress.pointsUnits, units(best, 1, 80));
});

test('best exercise in a category wins the day; only one score per category', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(
    row(ID.bench, [{ weight: 100, reps: 1 }]),
    row(ID.dbBench, [{ weight: 50, reps: 1 }]), // 117.5 > 100
    row(ID.bench, [{ weight: 105, reps: 1 }]), // duplicate row of the same exercise
  ));
  const day = a.day('2026-09-02');
  assert.deepStrictEqual(Object.keys(day.categories), ['horizontalPress']);
  assert.strictEqual(day.categories.horizontalPress.exerciseId, ID.dbBench);
  assert.strictEqual(day.totalPointsUnits, units(50, 2.11, 80));
});

test('multiple workouts on one date still give one category winner', () => {
  // Several workout documents for a date reach the leaderboard already merged
  // into ONE V2 contribution per exercise; two exercises of one category on
  // the date still yield one winner.
  const bw = { weightKg: 80, dateKey: '2026-09-01' };
  const set = (w) => ({ setKey: 's0', weight: w, reps: 1 });
  const v2Days = [
    { slot: 'deadlift', category: 'hipHinge', dateKey: '2026-09-02', exerciseId: ID.deadlift, bestE1rm: set(200), heaviest: set(200), bestPoints: set(200), sets: [set(200)], bodyweight: bw },
    { slot: 'deadliftSumo', category: 'hipHinge', dateKey: '2026-09-02', exerciseId: ID.sumo, bestE1rm: set(210), heaviest: set(210), bestPoints: set(210), sets: [set(210)], bodyweight: bw },
  ];
  const day = scoreDay('2026-09-02', v2Days, null, Sex.MALE);
  assert.deepStrictEqual(Object.keys(day.categories), ['hipHinge']);
  assert.strictEqual(day.categories.hipHinge.exerciseId, ID.sumo);
});

test('equal scores in a category tie-break to catalogue order', () => {
  const bw = { weightKg: 80, dateKey: '2026-09-01' };
  const set = { setKey: 's0', weight: 200, reps: 1 };
  const mk = (slot, id) => ({ slot, dateKey: '2026-09-02', exerciseId: id, bestE1rm: set, heaviest: set, bestPoints: set, sets: [set], bodyweight: bw });
  const day = scoreDay('2026-09-02', [mk('deadliftSumo', ID.sumo), mk('deadlift', ID.deadlift)], null, Sex.MALE);
  assert.strictEqual(day.categories.hipHinge.exerciseId, ID.deadlift);
});

test('different categories on the same date all count', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(
    row(ID.bench, [{ weight: 100, reps: 1 }]),
    row(ID.lat, [{ weight: 80, reps: 1 }]),
    row(ID.ohpDb, [{ weight: 30, reps: 1 }]),
    row(ID.deadlift, [{ weight: 200, reps: 1 }]),
    row(ID.squat, [{ weight: 150, reps: 1 }]),
  ));
  const day = a.day('2026-09-02');
  assert.strictEqual(Object.keys(day.categories).length, 5);
  assert.strictEqual(
    day.totalPointsUnits,
    units(100, 1, 80) + units(80, 0.85, 80) + units(30, 2.61, 80) + units(200, 0.74, 80) + units(150, 0.8, 80),
  );
});

test('Chin-Up and Triceps Dip score the combined bodyweight + added load', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(
    row(ID.chin, [{ weight: 20, reps: 1, setIndex: 0 }]),
    row(ID.dip, [{ weight: 0, reps: 1, setIndex: 0 }]),
  ));
  const day = a.day('2026-09-02');
  assert.strictEqual(day.categories.verticalPull.pointsUnits, units(100, 1, 80));
  assert.strictEqual(day.categories.overheadPress.pointsUnits, units(80, 0.63, 80));
});

test('dumbbell loads are not doubled', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bssDb, [{ weight: 30, reps: 1 }])));
  assert.strictEqual(a.day('2026-09-02').categories.squatPattern.pointsUnits, units(30, 2.5, 80));
});

test('pull/chin grips: monthly and all-time Vertical Pull use the Chin-Up scoring', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  // Day 1: a weighted wide-arm pull-up beats the chin-up; a jump chin-up never scores.
  await a.log('2026-09-02', workout(
    row(ID.chin, [{ weight: 10, reps: 1, setIndex: 0 }]),
    row(ID.pullUpWide, [{ weight: 20, reps: 1, setIndex: 0 }]),
    row(ID.jumpChin, [{ weight: 40, reps: 1, setIndex: 0 }]),
  ));
  // Day 2: bodyweight-only pull-up; day 3: neutral grip with added load.
  await a.log('2026-09-03', workout(row(ID.pullUp, [{ weight: 0, reps: 1, setIndex: 0 }])));
  await a.log('2026-09-04', workout(row(ID.chinNeutral, [{ weight: 15, reps: 1, setIndex: 0 }])));
  assert.strictEqual(a.day('2026-09-02').categories.verticalPull.exerciseId, ID.pullUpWide);
  assert.strictEqual(a.day('2026-09-02').categories.verticalPull.pointsUnits, units(100, 1, 80));
  assert.strictEqual(a.day('2026-09-03').categories.verticalPull.pointsUnits, units(80, 1, 80));
  assert.strictEqual(a.day('2026-09-04').categories.verticalPull.pointsUnits, units(95, 1, 80));
  const m = a.month('2026-09');
  assert.strictEqual(m.categoryTotalsUnits.verticalPull, units(100, 1, 80) + units(80, 1, 80) + units(95, 1, 80));
  const at = a.allTime();
  assert.strictEqual(at.categoryBestUnits.verticalPull, units(100, 1, 80));
  assert.strictEqual(at.winningExerciseIds.verticalPull, ID.pullUpWide);
});

test('Bulgarian variants: base factor on each, dumbbell vs barbell load as stored', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bssDeficit, [{ weight: 30, reps: 1 }])));
  await a.log('2026-09-03', workout(row(ID.bssBb, [{ weight: 70, reps: 1 }])));
  assert.strictEqual(a.day('2026-09-02').categories.squatPattern.pointsUnits, units(30, 2.5, 80));
  assert.strictEqual(a.day('2026-09-03').categories.squatPattern.pointsUnits, units(70, 2.5, 80));
  assert.strictEqual(a.month('2026-09').categoryTotalsUnits.squatPattern, units(30, 2.5, 80) + units(70, 2.5, 80));
  assert.strictEqual(a.allTime().winningExerciseIds.squatPattern, ID.bssBb);
});

test('incline press, safety bar squat and single-leg hip thrust score from the recorded load', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  const unilateral = row(ID.hipThrustUnilateral, [{ weight: 44, reps: 1 }]);
  await a.log('2026-09-02', workout(
    row(ID.dbBenchIncline, [{ weight: 40, reps: 1 }]),
    row(ID.safetyBarSquat, [{ weight: 150, reps: 1 }]),
    unilateral,
  ));
  await a.log('2026-09-03', workout(
    row(ID.hipThrustBarbell, [{ weight: 149, reps: 1 }]),
    unilateral,
  ));

  const inclinePoints = units(40, 2.11, 80);
  const safetyBarPoints = units(150, 0.8, 80);
  const unilateralPoints = units(44, 1.10, 80);
  const bilateralPoints = units(149, 0.55, 80);
  const { horizontalPress, squatPattern, hipHinge } = a.day('2026-09-02').categories;
  assert.strictEqual(horizontalPress.exerciseId, ID.dbBenchIncline);
  assert.strictEqual(horizontalPress.pointsUnits, inclinePoints);
  assert.strictEqual(squatPattern.exerciseId, ID.safetyBarSquat);
  assert.strictEqual(squatPattern.pointsUnits, safetyBarPoints);
  assert.strictEqual(hipHinge.exerciseId, ID.hipThrustUnilateral);
  assert.strictEqual(hipHinge.pointsUnits, unilateralPoints);
  assert.strictEqual(a.day('2026-09-03').categories.hipHinge.exerciseId, ID.hipThrustBarbell);
  assert.strictEqual(a.month('2026-09').totalPointsUnits, inclinePoints + safetyBarPoints + unilateralPoints + bilateralPoints);
  assert.deepStrictEqual(a.allTime().winningExerciseIds, {
    horizontalPress: ID.dbBenchIncline,
    verticalPull: null,
    overheadPress: null,
    hipHinge: ID.hipThrustBarbell,
    squatPattern: ID.safetyBarSquat,
  });
});

test('GoodLift invalidates the previous competition generation', () => {
  assert.strictEqual(RE_POINTS_FORMULA_VERSION, 5);
  assert.ok(LEADERBOARD_FORMULA_VERSION.includes('-re5-e1rm2'));
});

test('missing bodyweight scores nothing, exactly as on the profile', async () => {
  const a = athlete('a', { weighIns: [] });
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  const day = a.day('2026-09-02');
  assert.strictEqual(day.totalPointsUnits, 0);
  assert.deepStrictEqual(day.categories, {});
  assert.strictEqual(a.month('2026-09'), null);
  const snap = await a.v2.getSnapshot();
  assert.strictEqual(snap.categories.horizontalPress.exercises[ID.bench].rePoints, null);
});

// ── Monthly ─────────────────────────────────────────────────────────────────

test('monthly total sums the daily category winners; a second day adds more', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  assert.strictEqual(a.month('2026-09').totalPointsUnits, units(100, 1, 80));
  // Same category, a weaker lift on another day: it still adds its own day's winner.
  await a.log('2026-09-05', workout(row(ID.bench, [{ weight: 90, reps: 1 }]), row(ID.squat, [{ weight: 120, reps: 1 }])));
  const m = a.month('2026-09');
  assert.strictEqual(m.totalPointsUnits, units(100, 1, 80) + units(90, 1, 80) + units(120, 0.8, 80));
  assert.strictEqual(m.categoryTotalsUnits.horizontalPress, units(100, 1, 80) + units(90, 1, 80));
  assert.strictEqual(m.scoredDayCount, 2);
  assert.strictEqual(m.tieBreakDateKey, '2026-09-05');
  assert.ok(Number.isInteger(m.totalPointsUnits));
});

test('a new month writes a new period and keeps the previous one', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-30', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  await a.log('2026-10-01', workout(row(ID.bench, [{ weight: 102, reps: 1 }])));
  assert.strictEqual(a.month('2026-09').totalPointsUnits, units(100, 1, 80));
  assert.strictEqual(a.month('2026-10').totalPointsUnits, units(102, 1, 80));
  assert.ok(a.lb._periods.has('2026-09') && a.lb._periods.has('2026-10'));
});

test('an edit replaces the prior winner with the next-best surviving set', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 120, reps: 1 }]), row(ID.dbBench, [{ weight: 45, reps: 1 }])));
  assert.strictEqual(a.day('2026-09-02').categories.horizontalPress.exerciseId, ID.bench);
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 60, reps: 1 }]), row(ID.dbBench, [{ weight: 45, reps: 1 }])));
  assert.strictEqual(a.day('2026-09-02').categories.horizontalPress.exerciseId, ID.dbBench);
  assert.strictEqual(a.month('2026-09').totalPointsUnits, units(45, 2.11, 80));
});

test('deletion removes the contribution; deleting the only scored day zeroes the month', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  await a.log('2026-09-03', workout(row(ID.squat, [{ weight: 100, reps: 1 }])));
  await a.log('2026-09-03', null);
  assert.strictEqual(a.day('2026-09-03'), null);
  assert.strictEqual(a.month('2026-09').totalPointsUnits, units(100, 1, 80));
  await a.log('2026-09-02', null);
  assert.strictEqual(a.month('2026-09'), null, 'no scored day left: the entry is withdrawn');
});

test('duplicate and out-of-order delivery never double-counts', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  const w1 = workout(row(ID.bench, [{ weight: 100, reps: 1 }]));
  const w2 = workout(row(ID.squat, [{ weight: 150, reps: 1 }]));
  await a.log('2026-09-10', w2);
  await a.log('2026-09-02', w1);
  const once = a.month('2026-09').totalPointsUnits;
  // Replays of both, and forced recomputes of the same dates.
  await a.log('2026-09-02', w1);
  await a.log('2026-09-10', w2);
  await applyRequest(a.lb, { dateKeys: ['2026-09-02', '2026-09-10'] });
  await applyRequest(a.lb, { dateKeys: ['2026-09-02'] });
  assert.strictEqual(a.month('2026-09').totalPointsUnits, once);
  assert.strictEqual(once, units(100, 1, 80) + units(150, 0.8, 80));
});

test('a targeted recompute equals a full rebuild', async () => {
  const a = athlete('a', { weighIns: [['2026-08-01', 80], ['2026-09-15', 82]] });
  await a.log('2026-08-20', workout(row(ID.deadlift, [{ weight: 180, reps: 3 }])));
  await a.log('2026-09-10', workout(row(ID.bench, [{ weight: 100, reps: 5 }]), row(ID.chin, [{ weight: 10, reps: 5, setIndex: 0 }])));
  await a.log('2026-09-20', workout(row(ID.sumo, [{ weight: 190, reps: 2 }])));
  const incremental = JSON.stringify([...a.entries.entries()].sort());
  const days = JSON.stringify([...a.lb._days.entries()].sort());
  await applyRequest(a.lb, { full: true });
  assert.strictEqual(JSON.stringify([...a.entries.entries()].sort()), incremental);
  assert.strictEqual(JSON.stringify([...a.lb._days.entries()].sort()), days);
});

// ── All time ────────────────────────────────────────────────────────────────

test('all time is one best-ever score per category and matches the profile winners', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 100, reps: 1 }]), row(ID.deadlift, [{ weight: 200, reps: 1 }])));
  await a.log('2026-09-03', workout(row(ID.bench, [{ weight: 110, reps: 1 }]), row(ID.dbBench, [{ weight: 40, reps: 1 }])));
  await a.log('2026-09-04', workout(row(ID.sumo, [{ weight: 190, reps: 1 }])));
  const at = a.allTime();
  assert.strictEqual(at.totalPointsUnits, units(110, 1, 80) + units(200, 0.74, 80));
  assert.strictEqual(at.winningExerciseIds.horizontalPress, ID.bench);
  assert.strictEqual(at.winningExerciseIds.hipHinge, ID.deadlift);
  // Profile agreement, category by category.
  const snap = await a.v2.getSnapshot();
  for (const [cat, c] of Object.entries(snap.categories)) {
    const best = c.exercises[c.bestExerciseId];
    assert.strictEqual(at.categoryBestUnits[cat], toUnits(best.rePoints) || 0, cat);
  }
  // Never the monthly sum.
  assert.ok(at.totalPointsUnits < a.month('2026-09').totalPointsUnits);
});

test('all time refuses a snapshot from another formula version', () => {
  const res = allTimeEntryFromSnapshot('u', { schema: 'profileShowcaseV2', e1rmFormulaVersion: 1, rePointsFormulaVersion: 999, categories: {} }, {});
  assert.strictEqual(res.stale, true);
  assert.strictEqual(res.entry, null);
});

// ── Bodyweight and sex ──────────────────────────────────────────────────────

test('a weigh-in recomputes the affected date range for every exercise', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-05', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  await a.log('2026-09-12', workout(row(ID.squat, [{ weight: 150, reps: 1 }])));
  await a.log('2026-09-20', workout(row(ID.deadlift, [{ weight: 200, reps: 1 }])));
  // A back-dated weigh-in on 09-10, superseded by one on 09-18.
  a.weighIns.push({ id: 'b', dateKey: '2026-09-10', weight: 90 });
  a.weighIns.push({ id: 'c', dateKey: '2026-09-18', weight: 80 });
  await refreshV2(a.v2, { bodyweight: true, sinceDateKey: '2026-09-10' });
  const res = await applyRequest(a.lb, { sinceDateKey: '2026-09-10', untilDateKey: '2026-09-18' });
  assert.strictEqual(res.path, 'range');
  assert.deepStrictEqual(res.days, ['2026-09-12']);
  assert.strictEqual(a.day('2026-09-05').totalPointsUnits, units(100, 1, 80));
  assert.strictEqual(a.day('2026-09-12').totalPointsUnits, units(150, 0.8, 90));
  assert.strictEqual(a.day('2026-09-20').totalPointsUnits, units(200, 0.74, 80));
  assert.strictEqual(
    a.month('2026-09').totalPointsUnits,
    units(100, 1, 80) + units(150, 0.8, 90) + units(200, 0.74, 80),
  );
});

test('a sex change re-scores every day', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 63]] });
  await a.log('2026-09-02', workout(row(ID.lat, [{ weight: 60, reps: 1 }])));
  const male = a.month('2026-09').totalPointsUnits;
  a.setSex('F');
  await refreshV2(a.v2, { sex: true });
  await applyRequest(a.lb, { full: true });
  assert.strictEqual(a.month('2026-09').totalPointsUnits, units(60, 0.85, 63, Sex.FEMALE));
  assert.notStrictEqual(a.month('2026-09').totalPointsUnits, male);
});

// ── Versioning and privacy ──────────────────────────────────────────────────

test('a stale formula version is detected and rebuilt, never mixed', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  assert.ok(isBuilt(await a.lb.getState()));
  await a.lb.setState({ formulaVersion: 'lb0-old' });
  a.lb._days.set('2026-09-02', Object.assign({}, a.day('2026-09-02'), { formulaVersion: 'lb0-old', totalPointsUnits: 1 }));
  const res = await applyRequest(a.lb, { dateKeys: ['2026-09-02'] });
  assert.strictEqual(res.path, 'rebuild');
  assert.strictEqual(a.day('2026-09-02').formulaVersion, LEADERBOARD_FORMULA_VERSION);
  assert.strictEqual(a.month('2026-09').totalPointsUnits, units(100, 1, 80));
  assert.strictEqual(a.month('2026-09').formulaVersion, LEADERBOARD_FORMULA_VERSION);
});

test('public entries carry only uid, identity and points — no private data', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.chin, [{ weight: 20, reps: 1, setIndex: 0 }])));
  for (const e of [a.month('2026-09'), a.allTime()]) {
    const json = JSON.stringify(e);
    assert.ok(!/secret@x|"sex"|bodyweight|"email"/.test(json), json);
    assert.strictEqual(e.username, 'a');
    assert.strictEqual(e.photoURL, 'https://x/a.jpg');
  }
  assert.deepStrictEqual(identityOf({ displayName: ' Bo ', photoUrl: 'p', email: 'e' }), { username: 'Bo', photoURL: 'p' });
});

test('leaderboard is not marked built before the profile V2 exists', async () => {
  const lb = memoryLeaderboardStore('u', { v2Built: false });
  await applyRequest(lb, { dateKeys: ['2026-09-01'] });
  assert.strictEqual(await lb.getState(), null);
});

test('identity display fallback: username → displayName → fullName → null', () => {
  // Username stays preferred over everything.
  assert.deepStrictEqual(identityOf({ username: 'NZBench', displayName: 'Other', fullName: 'Full Name' }).username, 'NZBench');
  // displayName is second.
  assert.strictEqual(identityOf({ displayName: 'Dyl', fullName: 'Dylan Gale' }).username, 'Dyl');
  // fullName only when neither exists; empty and whitespace values are skipped.
  assert.strictEqual(identityOf({ fullName: ' Julien Powell ' }).username, 'Julien Powell');
  assert.strictEqual(identityOf({ username: '  ', displayName: '', fullName: 'Ann Lee' }).username, 'Ann Lee');
  assert.strictEqual(identityOf({ username: ' ', displayName: '	', fullName: '  ' }).username, null);
  assert.strictEqual(identityOf({}).username, null);
  assert.strictEqual(identityOf(null).username, null);
  // Nothing private is ever copied, whatever the document carries.
  const id = identityOf({ fullName: 'Ann Lee', email: 'ann@example.com', emailLower: 'ann@example.com', dob: '1990-01-01', uid: 'x' });
  assert.deepStrictEqual(Object.keys(id).sort(), ['photoURL', 'username']);
  assert.ok(!JSON.stringify(id).includes('@'));
  // A fullName change is an identity change (so the entry refreshes); a
  // username-bearing profile is unaffected by it.
  assert.strictEqual(sameIdentity({ fullName: 'A B' }, { fullName: 'A C' }), false);
  assert.strictEqual(sameIdentity({ username: 'u', fullName: 'A B' }, { username: 'u', fullName: 'A C' }), true);
});

test('monthEntryFromDays is order-independent and exact in integers', () => {
  const d = (dateKey, t) => ({ dateKey, periodKey: '2026-09', totalPointsUnits: t, categories: { hipHinge: { pointsUnits: t } } });
  const a = monthEntryFromDays('u', '2026-09', [d('2026-09-01', 333333), d('2026-09-02', 666667)], {});
  const b = monthEntryFromDays('u', '2026-09', [d('2026-09-02', 666667), d('2026-09-01', 333333)], {});
  assert.deepStrictEqual(a, b);
  assert.strictEqual(a.totalPointsUnits, 1000000);
});

// ── Reconciliation ──────────────────────────────────────────────────────────

function fakeQueue(items) {
  const queue = items.map((x) => Object.assign({ attempts: 0 }, x));
  const log = { processed: [], done: [], failed: [], closed: [], enqueued: [] };
  return {
    queue,
    log,
    deps: (over) => Object.assign({
      currentPeriodKey: () => '2026-10',
      listOpenPeriods: async () => ['2026-08', '2026-09', '2026-10', ALL_TIME_PERIOD],
      closePeriod: async (p) => log.closed.push(p),
      listStaleUids: async () => [],
      enqueue: async (uid) => log.enqueued.push(uid),
      async listQueue(size, after) {
        const start = after ? queue.indexOf(after) + 1 : 0;
        return queue.slice(start, start + size);
      },
      async processItem(item) {
        log.processed.push(item.uid);
        if (item.fail) throw new Error('boom');
      },
      async markDone(item) {
        log.done.push(item.uid);
        queue.splice(queue.indexOf(item), 1);
      },
      async markFailed(item) {
        log.failed.push(item.uid);
        item.attempts += 1;
      },
    }, over || {}),
  };
}

test('reconciliation processes only queued users, bounded and paginated', async () => {
  const f = fakeQueue(Array.from({ length: 7 }, (_, i) => ({ uid: `u${i}` })));
  const { counts } = await runReconciliation(f.deps(), { maxUsers: 5, pageSize: 2 });
  assert.strictEqual(counts.processed, 5);
  assert.deepStrictEqual(f.log.processed, ['u0', 'u1', 'u2', 'u3', 'u4']);
  assert.strictEqual(f.queue.length, 2, 'the rest waits for the next run');
  // Resumable: the next run picks up where the queue stands.
  await runReconciliation(f.deps(), { maxUsers: 5, pageSize: 2 });
  assert.strictEqual(f.queue.length, 0);
});

test('reconciliation closes past months only and keeps them', async () => {
  const f = fakeQueue([]);
  const { counts } = await runReconciliation(f.deps());
  assert.deepStrictEqual(f.log.closed, ['2026-08', '2026-09']);
  assert.strictEqual(counts.periodsClosed, 2);
});

test('reconciliation retries failures, then skips exhausted items without blocking', async () => {
  const f = fakeQueue([{ uid: 'bad', fail: true }, { uid: 'ok' }]);
  for (let i = 0; i < 6; i += 1) await runReconciliation(f.deps(), { maxAttempts: 3 });
  assert.strictEqual(f.log.failed.filter((u) => u === 'bad').length, 3);
  assert.ok(f.log.done.includes('ok'));
  const last = await runReconciliation(f.deps(), { maxAttempts: 3 });
  assert.strictEqual(last.counts.skippedExhausted, 1);
});

test('stale entries are queued for a full rebuild', async () => {
  const f = fakeQueue([]);
  const { counts } = await runReconciliation(f.deps({ listStaleUids: async () => ['s1', 's2'] }));
  assert.strictEqual(counts.staleEnqueued, 2);
  assert.deepStrictEqual(f.log.enqueued, ['s1', 's2']);
});

test('queue items merge; too many dates collapse into a full rebuild', () => {
  let item = mergeQueueItem(null, { dateKeys: ['2026-09-02'] }, 'workout');
  item = mergeQueueItem(item, { sinceDateKey: '2026-09-10' }, 'weigh-in');
  item = mergeQueueItem(item, { sinceDateKey: '2026-09-01' }, 'weigh-in');
  assert.deepStrictEqual(requestsOfItem(item), [{ sinceDateKey: '2026-09-01' }, { dateKeys: ['2026-09-02'] }]);
  const many = Array.from({ length: 70 }, (_, i) => `2026-01-${String((i % 28) + 1).padStart(2, '0')}-${i}`);
  assert.strictEqual(mergeQueueItem(null, { dateKeys: many }, 'x').full, true);
  assert.deepStrictEqual(requestsOfItem({ full: true }), [{ full: true }]);
});

// ── Backfill ────────────────────────────────────────────────────────────────

test('backfill is a dry run by default; apply is explicit', () => {
  const d = parseArgs([]);
  assert.strictEqual(d.apply, false);
  assert.ok(d.concurrency >= 1 && d.concurrency <= 8);
  assert.strictEqual(parseArgs(['--apply']).apply, true);
  assert.throws(() => parseArgs(['--nope']));
  assert.throws(() => parseArgs(['--concurrency', '50']));
});

test('a rebuild twice produces identical documents (no accumulation)', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  await applyRequest(a.lb, { full: true });
  const first = JSON.stringify([...a.entries.entries()].sort());
  await applyRequest(a.lb, { full: true });
  await applyRequest(a.lb, { full: true });
  assert.strictEqual(JSON.stringify([...a.entries.entries()].sort()), first);
});

// ── Monthly exercise breakdown (medal detail) ───────────────────────────────

const {
  planEntry,
  assertCurrentMonth,
  breakdownMatchesTotals,
  contributingDates,
  parseArgs: parseBreakdownArgs,
} = require('../scripts/backfill_month_exercise_breakdown');

const nameOf = (id) => reExerciseById(id).displayName;
const breakdownOf = (entry, k) => entry.categoryExerciseBreakdown[k];
const sumOf = (rows) => rows.reduce((s, r) => s + r.pointsUnits, 0);
/** A stored rePointDays document with one winner per listed category. */
const dayDoc = (dateKey, winners) => {
  const categories = {};
  let total = 0;
  for (const [k, slot, pointsUnits] of winners) {
    const def = RE_EXERCISES.find((e) => e.slot === slot);
    categories[k] = { slot, exerciseId: def.exerciseId, displayName: def.displayName, pointsUnits, setKey: 's0', weight: 100, reps: 5, fingerprint: 'f' };
    total += pointsUnits;
  }
  return { dateKey, periodKey: dateKey.slice(0, 7), categories, totalPointsUnits: total };
};

test('breakdown aggregates the daily winners by exercise, sorted by points', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  // 09-02: both bench variants — only the winner (dumbbell) contributes.
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 100, reps: 1 }]), row(ID.dbBench, [{ weight: 50, reps: 1 }])));
  await a.log('2026-09-03', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  await a.log('2026-09-04', workout(row(ID.bench, [{ weight: 105, reps: 1 }])));
  await a.log('2026-09-05', workout(row(ID.dbBench, [{ weight: 45, reps: 1 }])));
  const m = a.month('2026-09');
  assert.deepStrictEqual(breakdownOf(m, 'horizontalPress'), [
    { exerciseId: ID.bench, displayName: nameOf(ID.bench), pointsUnits: units(100, 1, 80) + units(105, 1, 80), sessionCount: 2 },
    { exerciseId: ID.dbBench, displayName: nameOf(ID.dbBench), pointsUnits: units(50, 2.11, 80) + units(45, 2.11, 80), sessionCount: 2 },
  ]);
  for (const k of Object.keys(m.categoryTotalsUnits)) assert.strictEqual(sumOf(breakdownOf(m, k)), m.categoryTotalsUnits[k]);
});

test('breakdown counts a date once however many rows, sets or saves it held', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  const sets = [{ weight: 90, reps: 1 }, { weight: 100, reps: 1 }, { weight: 95, reps: 1 }];
  await a.log('2026-09-02', workout(row(ID.bench, sets), row(ID.bench, [{ weight: 98, reps: 1 }])));
  // A second save of the same date (another workout write) replaces, never adds.
  await a.log('2026-09-02', workout(row(ID.bench, sets), row(ID.bench, [{ weight: 98, reps: 1 }])));
  await a.log('2026-09-09', workout(row(ID.bench, [{ weight: 100, reps: 1 }])));
  assert.deepStrictEqual(breakdownOf(a.month('2026-09'), 'horizontalPress'), [
    { exerciseId: ID.bench, displayName: nameOf(ID.bench), pointsUnits: 2 * units(100, 1, 80), sessionCount: 2 },
  ]);
});

test('breakdown attributes a same-day score tie to the catalogue-order winner', () => {
  const bw = { weightKg: 80, dateKey: '2026-09-01' };
  const set = { setKey: 's0', weight: 200, reps: 1 };
  const mk = (slot, id) => ({ slot, dateKey: '2026-09-02', exerciseId: id, bestE1rm: set, heaviest: set, bestPoints: set, sets: [set], bodyweight: bw });
  const day = scoreDay('2026-09-02', [mk('deadliftSumo', ID.sumo), mk('deadlift', ID.deadlift)], null, Sex.MALE);
  const m = monthEntryFromDays('u', '2026-09', [day], {});
  assert.deepStrictEqual(breakdownOf(m, 'hipHinge').map((r) => r.exerciseId), [ID.deadlift]);
  assert.strictEqual(breakdownOf(m, 'hipHinge')[0].sessionCount, 1);
});

test('breakdown rows with equal points sort by canonical name, deterministically', () => {
  const days = [
    dayDoc('2026-09-02', [['hipHinge', 'deadliftSumo', 1000]]),
    dayDoc('2026-09-03', [['hipHinge', 'deadlift', 1000]]),
  ];
  const a = monthEntryFromDays('u', '2026-09', days, {});
  const b = monthEntryFromDays('u', '2026-09', [...days].reverse(), {});
  const names = [nameOf(ID.deadlift), nameOf(ID.sumo)].sort();
  assert.deepStrictEqual(breakdownOf(a, 'hipHinge').map((r) => r.displayName), names);
  assert.deepStrictEqual(a.categoryExerciseBreakdown, b.categoryExerciseBreakdown);
});

test('breakdown is exact in integer units; display rounding is per row only', () => {
  const m = monthEntryFromDays('u', '2026-09', [
    dayDoc('2026-09-01', [['squatPattern', 'squat', 3333]]),
    dayDoc('2026-09-02', [['squatPattern', 'bulgarianSplitSquatDumbbell', 3333]]),
    dayDoc('2026-09-03', [['squatPattern', 'bulgarianSplitSquatBarbell', 3334]]),
  ], {});
  const rows = breakdownOf(m, 'squatPattern');
  assert.strictEqual(sumOf(rows), 10000);
  assert.strictEqual(m.categoryTotalsUnits.squatPattern, 10000);
  assert.ok(rows.every((r) => Number.isInteger(r.pointsUnits)));
});

test('a single contributing exercise gives one row; empty categories give none', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.squat, [{ weight: 150, reps: 1 }])));
  const m = a.month('2026-09');
  assert.deepStrictEqual(breakdownOf(m, 'squatPattern'), [
    { exerciseId: ID.squat, displayName: nameOf(ID.squat), pointsUnits: units(150, 0.8, 80), sessionCount: 1 },
  ]);
  for (const k of ['horizontalPress', 'verticalPull', 'overheadPress', 'hipHinge']) assert.deepStrictEqual(breakdownOf(m, k), []);
});

test('zero, absent and non-positive contributions are never listed', () => {
  const zeroDay = dayDoc('2026-09-01', [['hipHinge', 'deadlift', 0]]);
  const m = monthEntryFromDays('u', '2026-09', [
    zeroDay,
    { dateKey: '2026-09-02', periodKey: '2026-09', totalPointsUnits: 500, categories: { hipHinge: { slot: 'deadlift', exerciseId: ID.deadlift, pointsUnits: 500 }, squatPattern: { slot: 'squat', exerciseId: ID.squat, pointsUnits: 0 } } },
    { dateKey: '2026-09-03', periodKey: '2026-09', totalPointsUnits: 0, categories: {} },
    dayDoc('2026-08-31', [['hipHinge', 'deadliftSumo', 900]]), // another month
  ], {});
  assert.deepStrictEqual(breakdownOf(m, 'hipHinge'), [
    { exerciseId: ID.deadlift, displayName: nameOf(ID.deadlift), pointsUnits: 500, sessionCount: 1 },
  ]);
  assert.deepStrictEqual(breakdownOf(m, 'squatPattern'), []);
  assert.strictEqual(monthEntryFromDays('u', '2026-09', [zeroDay], {}), null);
});

test('breakdown resolves the canonical name from the catalogue, not the stored name', () => {
  const d = dayDoc('2026-09-02', [['hipHinge', 'deadlift', 700]]);
  d.categories.hipHinge.displayName = 'an old name';
  delete d.categories.hipHinge.slot; // legacy day: the id alone decides
  const rows = breakdownOf(monthEntryFromDays('u', '2026-09', [d], {}), 'hipHinge');
  assert.deepStrictEqual(rows, [{ exerciseId: ID.deadlift, displayName: nameOf(ID.deadlift), pointsUnits: 700, sessionCount: 1 }]);
});

test('breakdown rows carry only id, canonical name, points and session count', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.chin, [{ weight: 20, reps: 5, setIndex: 0, rir: 2, notes: 'secret note' }])));
  const m = a.month('2026-09');
  for (const rows of Object.values(m.categoryExerciseBreakdown)) {
    for (const r of rows) assert.deepStrictEqual(Object.keys(r).sort(), ['displayName', 'exerciseId', 'pointsUnits', 'sessionCount']);
  }
  const json = JSON.stringify(m.categoryExerciseBreakdown);
  assert.ok(!/2026-09-02|weight|reps|rir|note|secret|fingerprint|setKey|bodyweight/i.test(json), json);
  // All time is unchanged: no monthly breakdown there.
  assert.ok(!('categoryExerciseBreakdown' in a.allTime()));
});

test('excluded accounts get no breakdown and are never patched by the backfill', () => {
  const uid = EXCLUDED_LEADERBOARD_UIDS[1];
  const days = [dayDoc('2026-09-02', [['hipHinge', 'deadlift', 700]])];
  assert.strictEqual(monthEntryFromDays(uid, '2026-09', days, {}), null);
  assert.deepStrictEqual(planEntry(uid, '2026-09', { uid }, days, {}), { status: 'excluded' });
});

test('rebuild, retry, replay and profile paths keep the same breakdown', async () => {
  const a = athlete('a', { weighIns: [['2026-09-01', 80]] });
  await a.log('2026-09-02', workout(row(ID.bench, [{ weight: 100, reps: 1 }]), row(ID.dbBench, [{ weight: 50, reps: 1 }])));
  await a.log('2026-09-10', workout(row(ID.bench, [{ weight: 110, reps: 1 }])));
  const incremental = a.month('2026-09').categoryExerciseBreakdown;
  assert.strictEqual(incremental.horizontalPress.length, 2);
  // Full rebuild (showcaseRebuildWorker / stale formula), a queued range retry
  // (leaderboardReconcileDaily) and a duplicate trigger delivery.
  await applyRequest(a.lb, { full: true });
  assert.deepStrictEqual(a.month('2026-09').categoryExerciseBreakdown, incremental);
  await applyRequest(a.lb, { sinceDateKey: '2026-09-01' });
  assert.deepStrictEqual(a.month('2026-09').categoryExerciseBreakdown, incremental);
  await applyRequest(a.lb, { dateKeys: ['2026-09-02', '2026-09-10'] });
  assert.deepStrictEqual(a.month('2026-09').categoryExerciseBreakdown, incremental);
  // A profile write (leaderboardOnPublicProfileWrite) re-derives all time
  // only; the monthly entry and its breakdown are kept.
  a.setIdentity({ username: 'renamed', photoURL: null });
  await refreshAllTime(a.lb);
  assert.deepStrictEqual(a.month('2026-09').categoryExerciseBreakdown, incremental);
  // A weigh-in re-scores the range: the breakdown follows the new scores.
  a.weighIns.push({ id: 'w9', dateKey: '2026-09-05', weight: 90 });
  await applyRequest(a.lb, { sinceDateKey: '2026-09-05' });
  const m = a.month('2026-09');
  assert.strictEqual(sumOf(m.categoryExerciseBreakdown.horizontalPress), m.categoryTotalsUnits.horizontalPress);
});

test('breakdown backfill: dry run by default, current month only', () => {
  assert.strictEqual(parseBreakdownArgs([]).apply, false);
  assert.strictEqual(parseBreakdownArgs(['--apply']).apply, true);
  assert.throws(() => parseBreakdownArgs(['--apply', '--verify']));
  assert.throws(() => parseBreakdownArgs(['--all']));
  assert.strictEqual(assertCurrentMonth(null, '2026-09'), '2026-09');
  assert.strictEqual(assertCurrentMonth('2026-09', '2026-09'), '2026-09');
  assert.throws(() => assertCurrentMonth('2026-08', '2026-09'), /only the current month/);
  assert.throws(() => assertCurrentMonth('all_time', '2026-09'), /only the current month/);
});

test('breakdown backfill patches only the new field, only on drift-free entries', () => {
  const days = [
    dayDoc('2026-09-02', [['hipHinge', 'deadlift', 700], ['squatPattern', 'squat', 300]]),
    dayDoc('2026-09-04', [['hipHinge', 'deadliftSumo', 900]]),
  ];
  const full = monthEntryFromDays('u', '2026-09', days, { username: 'u' });
  const legacy = Object.assign({}, full);
  delete legacy.categoryExerciseBreakdown;
  const plan = planEntry('u', '2026-09', legacy, days, { username: 'u' });
  assert.strictEqual(plan.status, 'patch');
  assert.deepStrictEqual(Object.keys(plan.patch), ['categoryExerciseBreakdown']);
  assert.deepStrictEqual(plan.patch.categoryExerciseBreakdown, full.categoryExerciseBreakdown);
  assert.ok(breakdownMatchesTotals(plan.patch.categoryExerciseBreakdown, full.categoryTotalsUnits));
  // Idempotent: once patched there is nothing left to do.
  assert.deepStrictEqual(planEntry('u', '2026-09', full, days, { username: 'u' }), { status: 'ok' });
  // Drift in any score field: reported, never patched.
  const drifted = Object.assign({}, legacy, { totalPointsUnits: 1 });
  assert.strictEqual(planEntry('u', '2026-09', drifted, days, {}).status, 'drift');
  // Session counts equal the distinct contributing dates.
  const dates = contributingDates(days, '2026-09');
  for (const r of full.categoryExerciseBreakdown.hipHinge) assert.strictEqual(dates.hipHinge.get(r.exerciseId).size, r.sessionCount);
});
