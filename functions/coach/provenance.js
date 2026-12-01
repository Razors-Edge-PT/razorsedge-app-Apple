// Tells a real E1RM PB from one that only a formula change created. Pure module.
//
// When the E1RM formula changes, an athlete's whole history is worked out
// again. A set from before can then become a PB although nothing was achieved:
// it only overtook another old set. Praising it would be wrong. A date cannot
// tell the two apart, because someone can train on the day of the change both
// before and after it. So the rebuild saves what had been recorded:
//
//   coachAnalytics/{uid}/baselines/e1rm
//     formulaVersion    the new formula
//     previousVersion   the formula before it
//     atKey             the date of the change
//     fromKey           the first date covered (BASELINE_DAYS earlier)
//     days              { dateKey: { exerciseId: [set] } }, as typed
//     bestBefore        { dateKey: { exerciseId: E1RM } }: the best on any
//                       earlier day, under the previous formula
//
// `days` is read in the SAME transaction that claims the rebuild, so a set
// saved one moment later is already new. If a rebuild fails and is claimed
// again, the first record stays, or training done in between would look old.
//
// ── The rule ────────────────────────────────────────────────────────────────
// After a change, an E1RM PB counts as a real achievement when:
//   * its set was recorded after the change (even later the same day, or
//     back-dated); or
//   * its set was also a PB under the previous formula, so the change did not
//     create it.
// Any other is marked `formulaOnly`. So is one that cannot be decided: it is
// from before `fromKey`, or the previous formula is unknown. Coaches still see
// it, but it is never added to a client draft (draft.js). Heaviest-weight and
// rep PBs do not use the formula and are never affected.

'use strict';

const { approxEqual, canonicalExerciseId, strictlyGreater } = require('./pb_engine');
const { e1rmUnder } = require('./e1rm_versions');
const { addDaysKey } = require('./coverage');
const { setLoadBasis, typedAddedKg } = require('../showcase/bodyweight');

/**
 * How far back the record goes. A report covers the week before its
 * checkpoint, and missed checkpoints are caught up, so this is several weeks.
 */
const BASELINE_DAYS = 42;

function num(v) {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/**
 * Every set in one workout as it was typed:
 *   { exerciseId: [{ r: reps, w: stored weight, a?: added weight }] }
 *
 * A bodyweight set's total changes whenever a weigh-in is corrected. Its added
 * weight does not, so that is what identifies it.
 */
function recordedSets(workoutData) {
  const out = {};
  const exercises = Array.isArray(workoutData && workoutData.exercises) ? workoutData.exercises : [];
  for (const ex of exercises) {
    const id = canonicalExerciseId(ex && (ex.exerciseId || ex.id));
    if (!id || !Array.isArray(ex.sets)) continue;
    for (const s of ex.sets) {
      if (!s || typeof s !== 'object') continue;
      const w = num(s.weight != null ? s.weight : s.actualWeight);
      const r = num(s.reps != null ? s.reps : s.actualReps);
      if (w === null || r === null || r <= 0) continue;
      const added = setLoadBasis(s) === 'added' ? w : num(typedAddedKg(s));
      (out[id] = out[id] || []).push({ r: Math.round(r), w, ...(added === null ? {} : { a: added }) });
    }
  }
  return out;
}

/** Whether PB [event] was set by the recorded set [s]. */
function isSameSet(event, s) {
  if (s.r !== Math.round(event.reps)) return false;
  // A bodyweight PB carries its total load, and the bodyweight in that total.
  if (typeof event.bodyweightKg === 'number' && typeof s.a === 'number') {
    return approxEqual(s.a, event.weightKg - event.bodyweightKg);
  }
  return approxEqual(s.w, event.weightKg);
}

/**
 * For each day from [fromKey], each exercise's best E1RM on any earlier day
 * under [version]. [histories] is { exerciseId: { dateKey: day summary } }.
 * A day's `bestByReps` holds its heaviest set at every rep count, so the best
 * of those is exact. Returns {} when the version is unknown.
 */
function bestBeforeEachDay(histories, version, fromKey) {
  const out = {};
  if (e1rmUnder(version, 100, 1) === null) return out;
  for (const [exerciseId, history] of Object.entries(histories)) {
    let best = 0;
    for (const dateKey of Object.keys(history).sort()) {
      if (dateKey >= fromKey) (out[dateKey] = out[dateKey] || {})[exerciseId] = best;
      for (const [reps, weight] of Object.entries(history[dateKey].bestByReps || {})) {
        const e1rm = e1rmUnder(version, Number(weight), Number(reps));
        if (strictlyGreater(e1rm, best)) best = e1rm;
      }
    }
  }
  return out;
}

/** Whether [baseline] is the finished record of the change to [formulaVersion]. */
function isUsable(baseline, formulaVersion) {
  return !!baseline && baseline.formulaVersion === formulaVersion &&
    typeof baseline.fromKey === 'string' && !!baseline.days && !!baseline.bestBefore;
}

/** Whether E1RM PB [event] exists only because of the change. See the rule. */
function isFormulaOnly(event, baseline) {
  if (event.dateKey < baseline.fromKey) return true;
  const at = (map) => (map[event.dateKey] || {})[event.exerciseId];
  if (!(at(baseline.days) || []).some((s) => isSameSet(event, s))) return false;
  const before = at(baseline.bestBefore);
  const previously = e1rmUnder(baseline.previousVersion, event.weightKg, event.reps);
  return typeof before !== 'number' || previously === null || !strictlyGreater(previously, before);
}

/**
 * [events] with every formula-only E1RM PB marked, and the praise floor the
 * draft must use:
 *   { events, e1rmPraiseFloorKey }
 *
 * Normally the marks are enough, so there is no floor. If the formula changed
 * but its record is missing or unfinished, nothing up to and including that
 * whole day can be told apart, so praise starts the day after.
 */
function eventsForReport(events, state, baseline, formulaVersion) {
  const changedAt = state && state.e1rmRebaselinedAtKey;
  if (!changedAt) return { events, e1rmPraiseFloorKey: null };
  if (!isUsable(baseline, formulaVersion)) {
    return { events, e1rmPraiseFloorKey: addDaysKey(changedAt, 1) };
  }
  return {
    events: events.map((e) => (e && e.type === 'e1rmPB' && isFormulaOnly(e, baseline)
      ? { ...e, formulaOnly: true }
      : e)),
    e1rmPraiseFloorKey: null,
  };
}

module.exports = {
  BASELINE_DAYS,
  recordedSets,
  isSameSet,
  bestBeforeEachDay,
  isUsable,
  isFormulaOnly,
  eventsForReport,
};
