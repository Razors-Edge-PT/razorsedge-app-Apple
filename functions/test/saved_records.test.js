'use strict';

// How saved workout records compare (showcase/saved_records.js), for the
// inventory (CR03). The app's viewer must give the same answers (CR09), so both
// use showcase/saved_record_vectors.json. Every expected answer in it was
// written by hand. See also test/saved_record_match_test.dart.

const test = require('node:test');
const assert = require('node:assert/strict');

const { matchRecords, recordDayKey } = require('../showcase/saved_records');
const { classifyLegacyWorkouts } = require('../showcase/replay_check');
const { cases } = require('../showcase/saved_record_vectors.json');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';

for (const c of cases) {
  test(c.name, () => {
    const records = Object.entries(c.records);
    const before = JSON.stringify(records);
    // The order in which they are read must not matter.
    for (const list of [records, [...records].reverse()]) {
      assert.deepEqual(Object.fromEntries(matchRecords(list)), c.expect);
    }
    assert.equal(JSON.stringify(records), before, 'read-only');
    for (const [id, day] of Object.entries(c.days || {})) {
      assert.equal(recordDayKey(id, c.records[id].date), day);
    }
  });
}

test('the cases cover every answer', () => {
  assert.deepEqual([...new Set(cases.flatMap((c) => Object.values(c.expect)))].sort(),
    ['ambiguous', 'exact', 'noDate', 'similar', 'unique', 'wrongDay']);
});

test('a moment in time is read in New Zealand, and a local date as it is', () => {
  const stamp = (iso) => ({ toDate: () => new Date(iso) });
  for (const [date, day] of [
    [stamp('2026-11-10T10:59:59Z'), '2026-11-10'], // 11:59 pm, daylight saving time
    [stamp('2026-11-10T11:00:00Z'), '2026-11-11'],
    [stamp('2026-06-10T11:59:59Z'), '2026-06-10'], // standard time
    [stamp('2026-06-10T12:00:00Z'), '2026-06-11'],
    ['2026-11-10T11:00:00Z', '2026-11-11'],
    ['2026-11-10T11:00:00.123456+00:00', '2026-11-11'],
    ['2026-11-10 23:59:59+1300', '2026-11-10'],
    ['2026-11-11T00:00:00+13:00', '2026-11-11'],
    ['2026-11-10T23:59:59', '2026-11-10'],
    [' 2026-11-10 ', '2026-11-10'],
    ['2026-02-29', null],
    ['2026-11-10T24:00:00', null],
    ['2026-11-10T12:60:00', null],
    ['2026-11-10T12:00:00+24:00', null],
    [null, null], [undefined, null], [{}, null], [20261110, null],
  ]) {
    assert.equal(recordDayKey('x', date), day, JSON.stringify(date));
  }
  assert.equal(recordDayKey('2026-11-31', '2026-11-10'), null);
  assert.equal(recordDayKey('2026-11-30', '2026-11-10'), '2026-11-30', 'scoring uses the id');
});

// The reviewer's example. Both records have the same best set.
test('the same best set never hides training found nowhere else', () => {
  const row = (sets, extra) => ({ exerciseId: BENCH, name: 'Bench Press', sets, ...extra });
  const own = { exercises: [row([{ weight: 150, reps: 3, rir: 0 }])] };
  const count = (exercises) => classifyLegacyWorkouts(
    [['2026-11-10', own], ['copy', { date: '2026-11-10T00:00:00.000', exercises }]], 'M');
  const only = (key) => ({
    total: 1, nonScoring: 0, noDate: 0, exact: 0, ambiguous: 0, wrongDay: 0, similar: 0, unique: 0, [key]: 1,
  });
  const same = { weight: 150, reps: 3, rir: 0 };
  assert.deepEqual(count([row([same])]), only('exact'));
  assert.deepEqual(count([row([same, { weight: 52.5, reps: 10, rir: 0 }])]), only('similar'));
  assert.deepEqual(count([row([{ ...same, rir: 2 }])]), only('similar'));
  assert.deepEqual(count([row([same, same])]), only('similar'));
  assert.deepEqual(count([row([{ weight: 100, reps: 5 }])]), only('unique'));
  assert.deepEqual(count([{ exerciseId: 'other', name: 'Plank', sets: [same] }]), only('nonScoring'));
});
