'use strict';

// The pure rules of closing a month by when its changes were saved
// (leaderboard/closing.js, CR02.a). Firestore is covered by
// test-emulator/leaderboard_closing.spec.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const closing = require('../leaderboard/closing');
const { scoreDay } = require('../leaderboard/reducer');
const { summarizeWorkoutDayV2 } = require('../showcase/reducer_v2');
const { scoringSexOf } = require('../showcase/re_points');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const SQUAT = 'heeBViVINHO6tUScSd6y';
const workout = (...rows) => ({
  exercises: rows.map(([exerciseId, weight, reps]) => ({ exerciseId, name: 'x', sets: [{ weight, reps }] })),
});
const BW = { weightKg: 90, dateKey: '2026-12-01' };
const record = () => closing.newRecord({
  periodKey: '2026-12', closesAtMs: 1000, generation: 1, createdAtMs: 2000, sex: 'M',
});
const day = (kg, d = '2026-12-05') => closing.scoreVersion(d, workout([BENCH, kg, 5]), BW, 'M');

test('a month has every one of its dates, and only them', () => {
  assert.equal(closing.datesOf('2026-12').length, 31);
  assert.equal(closing.datesOf('2028-02').length, 29);
  assert.equal(closing.datesOf('2027-02')[27], '2027-02-28');
  const r = record();
  assert.equal(closing.placeEvidence(r, '2027-01-01', { day: day(100), versionMs: 5, final: true }), false,
    'a date in another month is never placed');
  assert.deepEqual(r.days, {});
});

test('a version is scored exactly as the live pipeline scores it', () => {
  for (const sexRaw of ['M', 'F', null]) {
    for (const data of [workout([BENCH, 100, 5]), workout([BENCH, 100, 5], [SQUAT, 140, 3]), workout()]) {
      const sex = scoringSexOf(sexRaw);
      const pipeline = scoreDay('2026-12-05',
        Object.values(summarizeWorkoutDayV2('2026-12-05', data, { bodyweight: BW, sex })), BW, sex);
      assert.deepEqual(closing.scoreVersion('2026-12-05', data, BW, sexRaw), pipeline);
    }
  }
  assert.equal(closing.scoreVersion('2026-12-05', null, BW, 'M'), null, 'a deleted workout scores nothing');
});

test('newer evidence replaces older, and a final version is never replaced', () => {
  const r = record();
  const d = '2026-12-05';
  assert.equal(closing.placeEvidence(r, d, { day: day(80), versionMs: 100, final: false, source: 'processed' }), true);
  // Older evidence (a delayed duplicate) changes nothing.
  assert.equal(closing.placeEvidence(r, d, { day: day(60), versionMs: 50, final: false }), false);
  assert.equal(r.days[d].day.totalPointsUnits, day(80).totalPointsUnits);
  // A newer pre-close save, delivered late, replaces it.
  assert.equal(closing.placeEvidence(r, d, { day: day(120), versionMs: 900, final: false }), true);
  // Final evidence wins over anything that is not final, even an older time.
  assert.equal(closing.placeEvidence(r, d, { day: day(110), versionMs: 800, final: true }), true);
  assert.equal(r.days[d].final, true);
  // After that, nothing replaces it: not a newer non-final, not a deletion.
  assert.equal(closing.placeEvidence(r, d, { day: day(130), versionMs: 950, final: false }), false);
  assert.equal(closing.placeEvidence(r, d, { day: null, versionMs: 990, final: false }), false);
  // The same final version again is not a conflict.
  assert.equal(closing.placeEvidence(r, d, { day: day(110), versionMs: 800, final: true }), false);
  assert.deepEqual(r.unresolved, []);
  // Two different "last versions before the deadline" cannot both be true.
  assert.equal(closing.placeEvidence(r, d, { day: day(115), versionMs: 801, final: true }), true);
  assert.equal(r.unresolved.length, 1);
  assert.match(closing.whyNotUsable(r), /could not be placed/);
});

test('a late deletion removes a date only if it is newer than the version held', () => {
  const r = record();
  const d = '2026-12-07';
  closing.placeEvidence(r, d, { day: day(100, d), versionMs: 300, final: false });
  assert.equal(closing.placeEvidence(r, d, { day: null, versionMs: 200, final: false }), false);
  assert.equal(closing.eligibleDays(r).length, 1);
  assert.equal(closing.placeEvidence(r, d, { day: null, versionMs: 400, final: false }), true);
  assert.deepEqual(closing.eligibleDays(r), []);
});

test('the eligible days are those with points, in date order', () => {
  const r = record();
  closing.placeEvidence(r, '2026-12-09', { day: day(100, '2026-12-09'), versionMs: 1, final: true });
  closing.placeEvidence(r, '2026-12-02', { day: day(90, '2026-12-02'), versionMs: 1, final: true });
  closing.placeEvidence(r, '2026-12-04', { day: null, versionMs: 1, final: true });
  assert.deepEqual(closing.eligibleDays(r).map((x) => x.dateKey), ['2026-12-02', '2026-12-09']);
});

test('a date is pending until a final version arrives for a workout saved after the deadline', () => {
  const r = record();
  closing.placeEvidence(r, '2026-12-05', { day: day(80), versionMs: 10, final: false });
  closing.placeEvidence(r, '2026-12-06', { day: day(80, '2026-12-06'), versionMs: 10, final: true });
  assert.deepEqual(closing.pendingDates(r, ['2026-12-05', '2026-12-06']), ['2026-12-05']);
  assert.deepEqual(closing.pendingDates(null, ['2026-12-05']), ['2026-12-05']);
});

test('a record on another formula, or with anything unresolved, is never used', () => {
  assert.equal(closing.whyNotUsable(null), null);
  const r = record();
  assert.equal(closing.whyNotUsable(r), null);
  assert.match(closing.whyNotUsable(Object.assign({}, r, { formulaVersion: 'lb9-agg9-re9-e1rm9' })),
    /eligible state is on lb9-agg9-re9-e1rm9/);
  closing.markUnresolved(r, 'a weigh-in change saved before the deadline arrived late');
  assert.equal(closing.markUnresolved(r, 'a weigh-in change saved before the deadline arrived late'), false,
    'recorded once');
  assert.match(closing.whyNotUsable(r), /weigh-in/);
});
