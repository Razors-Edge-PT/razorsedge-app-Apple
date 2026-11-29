// The profile's THIS MONTH snapshot: what each credited daily category winner
// was, from the same day documents the monthly leaderboard sums. Pure: no
// Firebase imports, and no scoring — nothing here turns a load into points.
//
// ── Where it comes from ─────────────────────────────────────────────────────
// users/{uid}/rePointDays/{dateKey} holds, per category, the ONE exercise that
// won that date and its integer points units (reducer.scoreDay). The monthly
// leaderboard entry is the sum of those winners (reducer.monthEntryFromDays);
// this is the list of them, with the same filter. store.js publishes both from
// the same reads in the same transaction, so their totals cannot disagree.
//
// ── Where it is published ───────────────────────────────────────────────────
// users_showcase_monthly/{uid}, and nowhere else. It has exactly the audience
// of the lifetime showcase (firestore.rules). Dates, loads and bodyweight must
// never reach users_public, a leaderboard entry or the website feed. It does
// not depend on leaderboard visibility: an athlete hidden from the boards
// still has a monthly profile.
//
// A document of its own, not a field of users_showcase/{uid}: the V1 and V2
// showcase transactions read and write that one, and a leaderboard transaction
// that joined them made concurrent workout writes by one athlete take about
// twice as long in the emulator (median 7.2 s against 3.7 s; 3.9 s with its
// own document). It also means this can never create or alter that document,
// whose mere existence tells installed apps where the lifetime records are.
//
// ── The live window ─────────────────────────────────────────────────────────
// A snapshot always covers two whole months: the current one (Pacific/Auckland
// calendar) and the next. Each is stored explicitly, an empty one included, so
// at midnight on the 1st the app already holds a server-written record of the
// new month and never has to read "absent" as "zero". The next month can
// already hold scores: a training date is the athlete's own, and some devices
// are ahead of New Zealand. Older months are dropped, which bounds the
// document to two months of at most 31 dates × 5 categories.

'use strict';

const { RE_CATEGORIES, RE_EXERCISES, reExerciseBySlot } = require('../showcase/re_catalog');

/** Schema of users_showcase_monthly/{uid}. */
const MONTHLY_PERFORMANCE_SCHEMA = 'profileMonthlyV1';

/**
 * Version of this snapshot's shape and aggregation. Independent of the
 * leaderboard formula version, which is stamped beside it: changing what the
 * profile shows must never make a leaderboard document stale.
 */
const MONTHLY_PERFORMANCE_VERSION = 1;

const MonthStatus = {
  /** Every credited winner carries its full performance. */
  READY: 'ready',
  /** Points are complete and exact; some winner's details are not recorded. */
  PARTIAL: 'partial',
};

const CATEGORY_KEYS = RE_CATEGORIES.map((c) => c.key);
const CATALOGUE_ORDER = new Map(RE_EXERCISES.map((e, i) => [e.slot, i]));

/** Winner fields that only a bodyweight-loaded exercise carries. */
const LOAD_FIELDS = ['loadBasis', 'addedKg', 'totalKg'];

/** Details of the winning set, beyond its identity, load and reps. */
const PERFORMANCE_FIELDS = ['e1rm', 'bodyweightKg', 'bodyweightDateKey', ...LOAD_FIELDS];

/** 'YYYY-MM' → the following month's key. */
function nextPeriodKey(periodKey) {
  const [y, m] = String(periodKey).split('-').map(Number);
  return m === 12
    ? `${String(y + 1).padStart(4, '0')}-01`
    : `${String(y).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}`;
}

/** The months a snapshot covers when [currentPeriodKey] is the current one. */
function liveWindow(currentPeriodKey) {
  return [currentPeriodKey, nextPeriodKey(currentPeriodKey)];
}

/**
 * The performance a day winner keeps, from the RECORD that was scored for it
 * (reducer_v2.pointsRecordOf) and the bodyweight it was scored at.
 *
 *   e1rm          the E1RM the points were calculated from — for a
 *                 bodyweight-loaded exercise, that of the combined load
 *   bodyweightKg  the recorded weigh-in used for that date, never a later one
 *   loadBasis / addedKg / totalKg   bodyweight-loaded exercises only
 *
 * [bodyweight] is `{ weightKg, dateKey }`. A bodyweight-loaded record already
 * carries the bodyweight it was normalised with, and that one is used.
 * Unknown values are omitted, never defaulted.
 */
function winnerPerformance(def, record, bodyweight) {
  const out = { e1rm: record.e1rm };
  if (def.bodyweightLoaded) {
    for (const f of ['bodyweightKg', 'bodyweightDateKey', ...LOAD_FIELDS]) {
      if (record[f] !== undefined) out[f] = record[f];
    }
  } else if (bodyweight) {
    out.bodyweightKg = bodyweight.weightKg;
    out.bodyweightDateKey = bodyweight.dateKey;
  }
  return out;
}

function positive(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/** True when day winner [c] carries everything its history row shows. */
function hasPerformance(c) {
  if (!positive(c.e1rm) || !positive(c.bodyweightKg) || typeof c.bodyweightDateKey !== 'string') return false;
  const def = reExerciseBySlot(c.slot);
  return !(def && def.bodyweightLoaded) || (typeof c.loadBasis === 'string' && typeof c.addedKg === 'number');
}

/**
 * The credited winners of one month, as [dateKey, category, winner] — exactly
 * what reducer.monthEntryFromDays sums.
 */
function creditedWinners(periodKey, dayDocs) {
  const out = [];
  for (const d of dayDocs || []) {
    if (!d || d.periodKey !== periodKey) continue;
    if (!Number.isInteger(d.totalPointsUnits) || d.totalPointsUnits <= 0) continue;
    for (const k of CATEGORY_KEYS) {
      const c = d.categories && d.categories[k];
      if (c && Number.isInteger(c.pointsUnits) && c.pointsUnits > 0) out.push([d.dateKey, k, c]);
    }
  }
  return out;
}

/**
 * True for a day document written before winners kept their performance. Such
 * a day is re-scored from its V2 contributions (store.recomputeDates).
 */
function needsPerformance(day) {
  return !!day && creditedWinners(day.periodKey, [day]).some(([, , c]) => !hasPerformance(c));
}

/** One published history row. Only what the profile shows, plus provenance. */
function historyRow(dateKey, c) {
  const row = {
    dateKey,
    slot: c.slot,
    exerciseId: c.exerciseId,
    displayName: c.displayName,
    pointsUnits: c.pointsUnits,
    setKey: c.setKey,
    fingerprint: c.fingerprint,
    weight: c.weight,
    reps: c.reps,
  };
  for (const f of PERFORMANCE_FIELDS) if (c[f] !== undefined && c[f] !== null) row[f] = c[f];
  return row;
}

/** Higher points; equal → the EARLIER date, then catalogue order. */
function betterRow(a, b) {
  if (!b) return true;
  if (a.pointsUnits !== b.pointsUnits) return a.pointsUnits > b.pointsUnits;
  if (a.dateKey !== b.dateKey) return a.dateKey < b.dateKey;
  return CATALOGUE_ORDER.get(a.slot) < CATALOGUE_ORDER.get(b.slot);
}

/**
 * One month of the snapshot from EVERY day document of that month. Independent
 * of their order; an empty month is a complete, explicit record.
 */
function monthPerformance(periodKey, dayDocs) {
  const categories = {};
  for (const k of CATEGORY_KEYS) categories[k] = { totalPointsUnits: 0, best: null, history: [] };
  let total = 0;
  let complete = true;
  for (const [dateKey, k, c] of creditedWinners(periodKey, dayDocs)) {
    if (!hasPerformance(c)) complete = false;
    const row = historyRow(dateKey, c);
    const cat = categories[k];
    cat.history.push(row);
    cat.totalPointsUnits += c.pointsUnits;
    total += c.pointsUnits;
    if (betterRow(row, cat.best)) cat.best = row;
  }
  for (const k of CATEGORY_KEYS) {
    const cat = categories[k];
    cat.history.sort((a, b) => (a.dateKey < b.dateKey ? 1 : a.dateKey > b.dateKey ? -1 : 0));
    const b = cat.best;
    cat.best = b && { dateKey: b.dateKey, exerciseId: b.exerciseId, pointsUnits: b.pointsUnits };
  }
  return {
    periodKey,
    status: complete ? MonthStatus.READY : MonthStatus.PARTIAL,
    totalPointsUnits: total,
    categories,
  };
}

/**
 * The whole snapshot for [window] (liveWindow), from each month's day
 * documents. [formulaVersion] is the leaderboard formula its points are under.
 */
function monthlySnapshot(window, daysByPeriod, formulaVersion) {
  const months = {};
  for (const p of window) months[p] = monthPerformance(p, daysByPeriod.get(p));
  return {
    schema: MONTHLY_PERFORMANCE_SCHEMA,
    version: MONTHLY_PERFORMANCE_VERSION,
    formulaVersion,
    currentPeriodKey: window[0],
    months,
  };
}

module.exports = {
  MONTHLY_PERFORMANCE_SCHEMA,
  MONTHLY_PERFORMANCE_VERSION,
  MonthStatus,
  nextPeriodKey,
  liveWindow,
  winnerPerformance,
  hasPerformance,
  needsPerformance,
  monthPerformance,
  monthlySnapshot,
};
