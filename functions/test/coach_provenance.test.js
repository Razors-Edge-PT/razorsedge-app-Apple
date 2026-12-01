'use strict';

// Which E1RM PBs are real after a formula change, and which only exist because
// of it (coach/provenance.js). Firestore is covered by
// test-emulator/coach_rebaseline.spec.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { e1rmUnder } = require('../coach/e1rm_versions');
const { coachE1rm, E1RM_FORMULA_VERSION } = require('../coach/e1rm');
const { summarizeWorkoutDay, deriveExerciseEvents } = require('../coach/pb_engine');
const { buildDraftText } = require('../coach/draft');
const p = require('../coach/provenance');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const CHIN = 'XM9026peNIu0R8qh7UqY';
const bench = BENCH.toLowerCase();
const chin = CHIN.toLowerCase();
const AT = '2026-12-02';

const workout = (id, ...sets) => ({
  exercises: [{ exerciseId: id, name: 'Lift', sets: sets.map((s) => (Array.isArray(s)
    ? { weight: s[0], reps: s[1] } : s)) }],
});

/** Every PB event for one exercise, from { dateKey: workout }. */
function eventsOf(id, workouts, bodyweights = {}) {
  const history = {};
  for (const [dateKey, w] of Object.entries(workouts)) {
    history[dateKey] = summarizeWorkoutDay(w, { bodyweightKg: bodyweights[dateKey] || null })[id];
  }
  return { history, events: deriveExerciseEvents(id, history).events };
}

/** The finished record of a change on [AT], made when these workouts existed. */
function baselineOf(id, workouts, { bodyweights, previousVersion = 1, fromKey = '2026-10-21' } = {}) {
  const { history } = eventsOf(id, workouts, bodyweights);
  const days = {};
  for (const [dateKey, w] of Object.entries(workouts)) {
    if (dateKey >= fromKey) days[dateKey] = p.recordedSets(w);
  }
  // Exactly what Firestore gives back.
  return JSON.parse(JSON.stringify({
    formulaVersion: E1RM_FORMULA_VERSION,
    previousVersion,
    atKey: AT,
    fromKey,
    days,
    bestBefore: p.bestBeforeEachDay({ [id]: history }, previousVersion, fromKey),
  }));
}

const report = (events, baseline) => p.eventsForReport(
  events, { e1rmRebaselinedAtKey: AT }, baseline, E1RM_FORMULA_VERSION);

/** The client draft for the week that includes [AT]. */
const draft = ({ events, e1rmPraiseFloorKey }) => buildDraftText({
  events,
  e1rmPraiseFloorKey,
  settings: {},
  bodyweight: null,
  coverageStart: '2026-11-30',
  coverageEnd: '2026-12-07',
  variantSeed: 1,
});

const marked = (events) => events.filter((e) => e.formulaOnly).map((e) => e.id);

// ── The curves ──────────────────────────────────────────────────────────────

test('the current curve is listed and gives exactly the official results', () => {
  for (const weight of [0.5, 20, 61.25, 102.5, 285.763]) {
    for (let reps = 1; reps <= 130; reps += 1) {
      assert.equal(e1rmUnder(E1RM_FORMULA_VERSION, weight, reps), coachE1rm(weight, reps),
        `${weight} x ${reps}: add this version to coach/e1rm_versions.js`);
    }
  }
});

test('earlier curves keep their results; an unknown one has none', () => {
  // 1.7.61: Brzycki up to 25 reps, then Epley with 0.0333.
  for (const [weight, reps, expected] of [
    [130, 1, 130], [60, 25, 180], [100, 10, (100 * 36) / 27], [100, 26, 100 * (1 + 0.0333 * 26)],
  ]) {
    assert.ok(Math.abs(e1rmUnder(1, weight, reps) - expected) < 1e-9, `${weight} x ${reps}`);
  }
  for (const version of [0, 99, undefined, null, 'toString', '__proto__']) {
    assert.equal(e1rmUnder(version, 100, 5), null, String(version));
  }
  for (const [w, r] of [[0, 5], [-1, 5], [100, 0], [NaN, 5], [100, Infinity], ['100', 5]]) {
    assert.equal(e1rmUnder(1, w, r), 0);
  }
});

// ── The reviewer's case, and what must still be praised ─────────────────────

const HISTORY = {
  '2026-11-10': workout(BENCH, [60, 25]), // 180 before, 113.5 now
  [AT]: workout(BENCH, [130, 1]), // 130 under both: now it looks like a PB
};

test('an old set that only overtook another old set is never praised', () => {
  const { events } = eventsOf(bench, HISTORY);
  const e1rm = events.find((e) => e.type === 'e1rmPB');
  assert.equal(e1rm.e1rmKg, 130, 'the new formula does make it a PB');
  const r = report(events, baselineOf(bench, HISTORY));
  assert.deepEqual(marked(r.events), [e1rm.id]);
  assert.equal(r.e1rmPraiseFloorKey, null);
  assert.doesNotMatch(draft(r), /E1RM/);
  assert.match(draft({ events, e1rmPraiseFloorKey: AT }), /New E1RM PB of 130kg/,
    'what the date alone used to allow');
});

test('its heaviest-weight PB on the same set is still praised', () => {
  const { events } = eventsOf(bench, HISTORY);
  assert.ok(events.some((e) => e.type === 'maxWeightPB'));
  assert.match(draft(report(events, baselineOf(bench, HISTORY))), /130kg/);
});

test('a better set from later the same day is praised', () => {
  const baseline = baselineOf(bench, HISTORY);
  const { events } = eventsOf(bench, { ...HISTORY, [AT]: workout(BENCH, [130, 1], [132.5, 1]) });
  const r = report(events, baseline);
  assert.deepEqual(marked(r.events), []);
  assert.match(draft(r), /New E1RM PB of 132\.5kg/);
});

test('repeating the old set later the same day is not a new achievement', () => {
  const { events } = eventsOf(bench, { ...HISTORY, [AT]: workout(BENCH, [130, 1], [130, 1]) });
  assert.equal(marked(report(events, baselineOf(bench, HISTORY)).events).length, 1);
});

test('a set recorded after the change is praised, even if it is back-dated', () => {
  const before = { '2026-11-10': HISTORY['2026-11-10'] };
  const baseline = baselineOf(bench, before);
  for (const date of ['2026-12-01', AT, '2026-12-04']) {
    const { events } = eventsOf(bench, { ...before, [date]: workout(BENCH, [130, 1]) });
    assert.deepEqual(marked(report(events, baseline).events), [], date);
  }
});

test('a PB under both formulas is praised, although it was already recorded', () => {
  const both = {
    '2026-11-10': workout(BENCH, [100, 5]),
    '2026-12-01': workout(BENCH, [110, 5]),
  };
  const { events } = eventsOf(bench, both);
  const r = report(events, baselineOf(bench, both));
  assert.deepEqual(marked(r.events), []);
  assert.match(draft(r), /New E1RM PB/);
});

test('the same set must beat the previous formula, not just another set that day', () => {
  // That day's 60 x 25 was a PB before. Its 130 x 1 is the PB only now.
  const day = {
    '2026-11-10': workout(BENCH, [50, 25], [100, 5]),
    [AT]: workout(BENCH, [60, 25], [130, 1]),
  };
  const { events } = eventsOf(bench, day);
  const e1rm = events.find((e) => e.type === 'e1rmPB');
  assert.deepEqual([e1rm.weightKg, e1rm.reps], [130, 1]);
  assert.deepEqual(marked(report(events, baselineOf(bench, day)).events), [e1rm.id]);
});

// ── Bodyweight exercises ────────────────────────────────────────────────────

test('a corrected weigh-in never makes an old bodyweight set look new', () => {
  const added = (i, weight, reps) => ({ setIndex: i, weight, reps });
  const workouts = {
    '2026-11-10': workout(CHIN, added(0, 0, 25)),
    [AT]: workout(CHIN, added(0, 80, 1)),
  };
  const at = (kg) => ({ '2026-11-10': kg, [AT]: kg });
  const baseline = baselineOf(chin, workouts, { bodyweights: at(80) });
  for (const kg of [80, 80.3, 85]) {
    const { events } = eventsOf(chin, workouts, at(kg));
    const e1rm = events.find((e) => e.type === 'e1rmPB');
    assert.equal(e1rm.weightKg, kg + 80, 'the total follows the weigh-in');
    assert.deepEqual(marked(report(events, baseline).events), [e1rm.id], `${kg} kg`);
  }
  const more = { ...workouts, [AT]: workout(CHIN, added(0, 80, 1), added(1, 85, 1)) };
  assert.deepEqual(marked(report(eventsOf(chin, more, at(85)).events, baseline).events), []);
});

test('sets are recorded exactly as typed, and bad ones are left out', () => {
  assert.deepEqual(p.recordedSets({ exercises: [
    { exerciseId: ` ${BENCH} `, sets: [{ weight: '100', reps: '5' }, { weight: 90, reps: 5.4 }] },
    { id: BENCH, sets: [{ actualWeight: 80, actualReps: 8 }] },
    { exerciseId: CHIN, sets: [
      { setIndex: 0, weight: 0, reps: 9 }, // WES2: added
      { weight: 95, reps: 5, weightAdded: 15 }, // the old screen: total and added
      { weight: 95, reps: 5 }, // older still: total only
      { weight: 'x', reps: 5 }, { weight: 10, reps: 0 }, null, 'set',
    ] },
    { name: 'no id', sets: [{ weight: 1, reps: 1 }] },
    null,
    { exerciseId: 'x' },
  ] }), {
    [bench]: [{ r: 5, w: 100 }, { r: 5, w: 90 }, { r: 8, w: 80 }],
    [chin]: [{ r: 9, w: 0, a: 0 }, { r: 5, w: 95, a: 15 }, { r: 5, w: 95 }],
  });
  for (const bad of [null, undefined, {}, { exercises: 'x' }]) assert.deepEqual(p.recordedSets(bad), {});
});

// ── When it cannot tell ─────────────────────────────────────────────────────

test('what cannot be decided is never praised', () => {
  const { events } = eventsOf(bench, {
    '2026-10-01': workout(BENCH, [100, 5]),
    '2026-10-10': workout(BENCH, [110, 5]),
  });
  const e1rm = events.find((e) => e.type === 'e1rmPB');
  assert.equal(p.isFormulaOnly(e1rm, baselineOf(bench, {})), true, 'before the period covered');

  const both = { '2026-11-10': workout(BENCH, [100, 5]), '2026-12-01': workout(BENCH, [110, 5]) };
  const recorded = eventsOf(bench, both).events.find((e) => e.type === 'e1rmPB');
  const unknown = baselineOf(bench, both, { previousVersion: 99 });
  assert.deepEqual(unknown.bestBefore, {});
  assert.equal(p.isFormulaOnly(recorded, unknown), true, 'an unknown previous formula');
});

test('without a usable record, praise starts the day after the change', () => {
  const { events } = eventsOf(bench, HISTORY);
  const good = baselineOf(bench, HISTORY);
  const { bestBefore, ...unfinished } = good;
  for (const baseline of [null, undefined, {}, unfinished, { ...good, formulaVersion: 1 }, { ...good, days: null }]) {
    const r = report(events, baseline);
    assert.equal(r.e1rmPraiseFloorKey, '2026-12-03');
    assert.equal(r.events, events);
    assert.doesNotMatch(draft(r), /E1RM/);
  }
});

test('with no formula change, nothing is marked and there is no floor', () => {
  const { events } = eventsOf(bench, HISTORY);
  for (const state of [null, {}, { e1rmRebaselinedAtKey: null }]) {
    const r = p.eventsForReport(events, state, baselineOf(bench, HISTORY), E1RM_FORMULA_VERSION);
    assert.deepEqual(r, { events, e1rmPraiseFloorKey: null });
  }
  assert.match(draft({ events, e1rmPraiseFloorKey: null }), /New E1RM PB of 130kg/);
});
