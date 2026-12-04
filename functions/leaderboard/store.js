// Storage-shape core for the RE Points leaderboard. Pure: persistence goes
// through an injected store, so the same code runs against Firestore (plain or
// transactional) and in memory.
//
// ── Documents ───────────────────────────────────────────────────────────────
//   users/{uid}/rePointDays/{dateKey}          private derived day score
//   users/{uid}/showcase/leaderboardState      { formulaVersion, builtAtMs }
//   leaderboards/{periodKey}                   period doc (YYYY-MM | all_time)
//   leaderboards/{periodKey}/entries/{uid}     public ranked entry
//   users_showcase_monthly/{uid}               friend-gated monthly profile
//                                              snapshot (monthly_performance.js)
//
// Every one of them is derived — from the V2 day contributions, the weigh-ins,
// the athlete's sex, profileShowcaseV2 and the public identity — and can be
// deleted and rebuilt at any time.
//
// ── Idempotence ─────────────────────────────────────────────────────────────
// Nothing ever does "read total, add points". A changed date's day document is
// recomputed from its surviving sources, and each affected month's entry is
// RE-SUMMED from all of that month's day documents (at most 31). Duplicate,
// retried or out-of-order deliveries therefore converge on the same values.
// The monthly profile snapshot is rebuilt from those same reads, in the same
// transaction, so its totals always equal the leaderboard's — and, unlike an
// entry, it does not depend on leaderboard visibility.
//
// ── Cost ────────────────────────────────────────────────────────────────────
// A workout write touches one date: its V2 contributions, one bounded weigh-in
// query, the month's day documents and a handful of writes. A weigh-in touches
// only the dates whose as-of bodyweight it can change. Only a first build, a
// formula change or a change of sex rebuilds an athlete's whole history — from
// the derived V2 day contributions, never by re-reading workouts.

'use strict';

const {
  LEADERBOARD_FORMULA_VERSION,
  ALL_TIME_PERIOD,
  scoreDay,
  periodKeyOf,
  monthEntryFromDays,
  allTimeEntryFromSnapshot,
} = require('./reducer');
const { isLeaderboardEligibleUid } = require('./eligibility');
const { liveWindow, nextPeriodKey, needsPerformance, monthlySnapshot } = require('./monthly_performance');
const { scoringSexOf } = require('../showcase/re_points');
const { resolveBodyweights, canonicalJson } = require('../showcase/store');

function withoutStamps(doc) {
  if (!doc) return null;
  const copy = Object.assign({}, doc);
  delete copy.updatedAt;
  delete copy.updatedAtMs;
  return copy;
}

function sameDoc(a, b) {
  return canonicalJson(withoutStamps(a)) === canonicalJson(withoutStamps(b));
}

/**
 * As-of bodyweights for [dateKeys]. A few dates (the per-workout path) use the
 * store's BOUNDED single-date query each; many dates use one bulk read.
 */
async function bodyweightsFor(store, dateKeys) {
  if (dateKeys.length <= 3 && typeof store.getBodyweightAsOf === 'function') {
    const out = new Map();
    for (const d of dateKeys) out.set(d, (await store.getBodyweightAsOf(d)) || null);
    return out;
  }
  return resolveBodyweights(store, dateKeys);
}

function groupByDate(v2Days) {
  const out = new Map();
  for (const d of v2Days || []) {
    if (!d || typeof d.dateKey !== 'string') continue;
    if (!out.has(d.dateKey)) out.set(d.dateKey, []);
    out.get(d.dateKey).push(d);
  }
  return out;
}

/**
 * The athlete's own leaderboard choice (users/{uid}.leaderboardVisible, see
 * eligibility.js), read in the same read phase — and, for the Firestore
 * store, the same transaction — as every other input. A hidden athlete gets
 * no entry: each producer below then takes its existing delete path, while
 * the private day documents are still kept up to date for a later opt-in.
 */
async function visibleOf(store) {
  return (await store.getLeaderboardVisible()) !== false;
}

/**
 * The profileShowcaseV2 snapshot the all-time entry is built from. The
 * Firestore store reads the friend-gated users_showcase/{uid} document; the
 * in-memory store keeps it on its public profile.
 */
async function showcaseV2Of(store, profile) {
  if (typeof store.getShowcaseSnapshotV2 === 'function') return store.getShowcaseSnapshotV2();
  return profile ? profile.profileShowcaseV2 || null : null;
}

/** True when the athlete's leaderboard has been fully built under this formula. */
function isBuilt(state) {
  return !!(state && state.formulaVersion === LEADERBOARD_FORMULA_VERSION);
}

/**
 * The months the monthly profile snapshot covers, or [] for a store that does
 * not publish one.
 */
function liveMonthsOf(store) {
  return typeof store.liveMonths === 'function' ? store.liveMonths() : [];
}

/** Lists the day documents of every month in [periods] not yet in [monthDays]. */
async function loadMonths(store, periods, monthDays) {
  for (const p of periods) {
    if (!monthDays.has(p)) monthDays.set(p, await store.listRePointDaysForPeriod(p));
  }
}

/** The dates of [live] whose day documents predate winner performance. */
function legacyDates(live, monthDays) {
  return live.flatMap((p) => monthDays.get(p).filter(needsPerformance).map((d) => d.dateKey));
}

/** The first day score that another formula made, or undefined (pure). */
function otherFormula(days) {
  return days.find((d) => d && d.formulaVersion !== LEADERBOARD_FORMULA_VERSION);
}

/**
 * Throws an error with `staleDays` set unless every day score in [days] used
 * this code's formula. A total carries one formula, so adding up any other
 * would mix formulas and hide it. This can happen while two releases run side
 * by side. The caller's transaction writes nothing, and a full rebuild must be
 * requested instead.
 *
 * Call it only for a score that is about to be shown. Removing a hidden or
 * excluded athlete shows none, so nothing may stop it.
 */
function assertOneFormula(days, periodKey) {
  const other = otherFormula(days);
  if (!other) return;
  throw Object.assign(
    new Error(`a score in ${periodKey} is on ${other.formulaVersion || 'no formula'}`),
    { staleDays: true },
  );
}

/**
 * Publishes the monthly profile snapshot from [monthDays], which must hold
 * every live month. Returns 'set', 'unchanged' (nothing is written), or
 * 'stale': its day scores mix formulas, so nothing is written and the caller
 * must request a full rebuild. It does not throw, because that would also undo
 * a removal in the same transaction.
 */
async function publishMonthly(store, live, monthDays) {
  if (live.some((p) => otherFormula(monthDays.get(p)))) return 'stale';
  const next = monthlySnapshot(live, monthDays, LEADERBOARD_FORMULA_VERSION);
  if (sameDoc(next, await store.getMonthlySnapshot())) return 'unchanged';
  await store.setMonthlySnapshot(next);
  return 'set';
}

/**
 * Rebuilds the monthly profile snapshot without a training change: the final
 * step of a rebuild job, the daily month roll-forward and the backfill. Days
 * written before winners kept their performance are re-scored first.
 *
 * Returns publishMonthly's result, or 'unsupported'.
 */
async function refreshMonthly(store) {
  const live = liveMonthsOf(store);
  if (live.length === 0) return 'unsupported';
  const monthDays = new Map();
  await loadMonths(store, live, monthDays);
  const legacy = legacyDates(live, monthDays);
  if (legacy.length) return (await recomputeDates(store, legacy)).monthly;
  return publishMonthly(store, live, monthDays);
}

/**
 * Recomputes the day documents of [dateKeys] and re-sums every month they
 * belong to. `v2ByDate` optionally supplies the dates' V2 contributions (a
 * range read already made them available).
 *
 * When a live month is touched, the monthly profile snapshot is republished
 * too, and any of its days written before winners kept their performance are
 * recomputed with the rest — the same deterministic recomputation, from the
 * same V2 contributions, read as one range bounded by the live months.
 *
 * Returns { days: [changed dateKeys], periods: [re-summed periodKeys],
 * monthly: publishMonthly's result, or null when no live month is touched }.
 */
async function recomputeDates(store, dateKeys, v2ByDate) {
  let keys = [...new Set(dateKeys.filter((d) => periodKeyOf(d)))].sort();
  if (keys.length === 0) return { days: [], periods: [], monthly: null };
  let periods = [...new Set(keys.map(periodKeyOf))].sort();

  // Reads first (transaction contract): sources, then the months' days. The
  // month queries come last, and the touched months last of all: they are what
  // two changes by one athlete conflict on, so nothing that can be read
  // earlier is read while they are held.
  let byDate = v2ByDate || (await store.getV2DaysForDates(keys));
  const sex = scoringSexOf(await store.getScoringSex());
  const identity = await store.getPublicProfile();
  const visible = await visibleOf(store);
  const liveMonths = liveMonthsOf(store);
  const live = periods.some((p) => liveMonths.includes(p)) ? liveMonths : [];
  const monthDays = new Map();
  await loadMonths(store, live.filter((p) => !periods.includes(p)), monthDays);
  await loadMonths(store, periods, monthDays);

  const requested = new Set(keys);
  const legacy = legacyDates(live, monthDays).filter((d) => !requested.has(d)).sort();
  if (legacy.length) {
    const last = periodKeyOf(legacy[legacy.length - 1]);
    const stored = groupByDate(await store.listV2DaysInRange(legacy[0], `${nextPeriodKey(last)}-01`));
    byDate = new Map(byDate);
    for (const d of legacy) byDate.set(d, stored.get(d) || []);
    keys = [...keys, ...legacy].sort();
    periods = [...new Set(keys.map(periodKeyOf))].sort();
  }
  // V2 day contributions carry the bodyweight recorded for their date; only a
  // contribution stored without one needs a lookup.
  const needBw = keys.filter((d) => (byDate.get(d) || []).some((x) => !('bodyweight' in x)));
  const bwByDate = await bodyweightsFor(store, needBw);

  const changedDays = [];
  for (const d of keys) {
    const next = scoreDay(d, byDate.get(d) || [], bwByDate.get(d) || null, sex);
    const p = periodKeyOf(d);
    const list = monthDays.get(p);
    const i = list.findIndex((x) => x.dateKey === d);
    const prev = i >= 0 ? list[i] : null;
    if (sameDoc(next, prev)) continue;
    changedDays.push(d);
    if (next) {
      await store.setRePointDay(d, next);
      if (i >= 0) list[i] = next;
      else list.push(next);
    } else {
      await store.deleteRePointDay(d);
      list.splice(i, 1);
    }
  }

  const listed = visible && isLeaderboardEligibleUid(store.uid);
  for (const p of periods) {
    if (listed) assertOneFormula(monthDays.get(p), p);
    const entry = visible ? monthEntryFromDays(store.uid, p, monthDays.get(p), identity) : null;
    if (entry) await store.setEntry(p, entry);
    else await store.deleteEntry(p);
  }
  const monthly = live.length ? await publishMonthly(store, live, monthDays) : null;
  if (typeof store.notePeriods === 'function') store.notePeriods(periods);
  return { days: changedDays, periods, monthly };
}

/**
 * Re-sums ONE month's entry from all of that month's day documents and, for a
 * live month, republishes the monthly profile snapshot with it.
 */
async function recomputeMonth(store, periodKey) {
  const days = await store.listRePointDaysForPeriod(periodKey);
  const identity = await store.getPublicProfile();
  const visible = await visibleOf(store);
  if (visible && isLeaderboardEligibleUid(store.uid)) assertOneFormula(days, periodKey);
  const entry = visible ? monthEntryFromDays(store.uid, periodKey, days, identity) : null;
  if (entry) await store.setEntry(periodKey, entry);
  else await store.deleteEntry(periodKey);
  const live = liveMonthsOf(store);
  if (live.includes(periodKey)) {
    const monthDays = new Map([[periodKey, days]]);
    await loadMonths(store, live, monthDays);
    await publishMonthly(store, live, monthDays);
  }
  if (typeof store.notePeriods === 'function') store.notePeriods([periodKey]);
  return entry;
}

/**
 * Rewrites the all-time entry from the published profileShowcaseV2.
 * Returns 'set' | 'deleted' | 'hidden' (withdrawn: the athlete opted out) |
 * 'stale' (left alone: another formula version).
 */
async function refreshAllTime(store) {
  const profile = await store.getPublicProfile();
  const snapshot = await showcaseV2Of(store, profile);
  if (!(await visibleOf(store))) {
    await store.deleteEntry(ALL_TIME_PERIOD);
    return 'hidden';
  }
  const res = allTimeEntryFromSnapshot(store.uid, snapshot, profile);
  if (res.stale) return 'stale';
  if (res.entry) {
    await store.setEntry(ALL_TIME_PERIOD, res.entry);
    if (typeof store.notePeriods === 'function') store.notePeriods([ALL_TIME_PERIOD]);
    return 'set';
  }
  await store.deleteEntry(ALL_TIME_PERIOD);
  return 'deleted';
}

/**
 * Deterministic whole-athlete rebuild from the V2 day contributions: every day
 * document, every month the athlete has (or had) entries for, the all-time
 * entry, and the state marker. Day documents no source produces any more are
 * deleted.
 */
async function rebuildUser(store) {
  const byDate = groupByDate(await store.listAllV2Days());
  const existing = await store.listAllRePointDays();
  const needBw = [...byDate.keys()].filter((d) => byDate.get(d).some((x) => !('bodyweight' in x)));
  const bwByDate = await resolveBodyweights(store, needBw);
  const sex = scoringSexOf(await store.getScoringSex());
  const identity = await store.getPublicProfile();
  const visible = await visibleOf(store);

  const next = new Map();
  for (const [d, days] of byDate) {
    const doc = scoreDay(d, days, bwByDate.get(d) || null, sex);
    if (doc) next.set(d, doc);
  }
  const periods = new Set();
  for (const doc of existing) if (doc && doc.periodKey) periods.add(doc.periodKey);
  for (const doc of next.values()) periods.add(doc.periodKey);

  const prevByDate = new Map(existing.map((d) => [d.dateKey, d]));
  for (const [d, doc] of next) {
    if (!sameDoc(doc, prevByDate.get(d))) await store.setRePointDay(d, doc);
  }
  for (const d of prevByDate.keys()) {
    if (!next.has(d)) await store.deleteRePointDay(d);
  }
  const all = [...next.values()];
  for (const p of [...periods].sort()) {
    const entry = visible ? monthEntryFromDays(store.uid, p, all.filter((x) => x.periodKey === p), identity) : null;
    if (entry) await store.setEntry(p, entry);
    else await store.deleteEntry(p);
  }
  if (typeof store.notePeriods === 'function') store.notePeriods([...periods]);
  const live = liveMonthsOf(store);
  if (live.length) {
    await publishMonthly(store, live, new Map(live.map((p) => [p, all.filter((x) => x.periodKey === p)])));
  }
  const allTime = await refreshAllTime(store);
  // Only mark the athlete built once their profile V2 exists: a build from no
  // V2 at all must not stop the first real V2 build from being picked up.
  const v2Built = typeof store.getV2State === 'function' ? !!(await store.getV2State()) : true;
  if (v2Built) await store.setState({ formulaVersion: LEADERBOARD_FORMULA_VERSION });
  return { days: next.size, periods: [...periods].sort(), allTime, built: v2Built };
}

/**
 * The single entry point for a change of a date or range. Rebuilds the whole
 * athlete when their leaderboard was never built or was built under another
 * formula; otherwise recomputes only the requested dates.
 *
 * request: { dateKeys?: string[], sinceDateKey?, untilDateKey?, full?, monthly? }
 *   sinceDateKey/untilDateKey select every date with V2 contributions in
 *   [since, until) — until exclusive, absent = open-ended.
 *   monthly refreshes only the monthly profile snapshot (the month rolled over).
 */
async function applyRequest(store, request) {
  const req = request || {};
  const state = await store.getState();
  if (req.full || !isBuilt(state)) {
    // Production stores hand a whole-history rebuild to the bounded rebuild
    // job (showcase/rebuild_job.js); the in-memory store rebuilds in place.
    if (typeof store.requestRebuild === 'function') {
      await store.requestRebuild({ mode: 'leaderboard', reason: req.reason || (req.full ? 'full' : 'unbuilt') });
      return { path: 'queued', days: [], periods: [] };
    }
    return Object.assign({ path: 'rebuild' }, await rebuildUser(store));
  }
  if (req.monthly) return { path: 'monthly', days: [], periods: [], monthly: await refreshMonthly(store) };
  if (req.sinceDateKey !== undefined) {
    const v2 = await store.listV2DaysInRange(req.sinceDateKey || '', req.untilDateKey || null);
    const byDate = groupByDate(v2);
    // A date whose last contribution vanished still has a day document to drop.
    const existing = await store.listRePointDaysInRange(req.sinceDateKey || '', req.untilDateKey || null);
    const dates = [...new Set([...byDate.keys(), ...existing.map((d) => d.dateKey)])];
    return Object.assign({ path: 'range' }, await recomputeDates(store, dates, byDate));
  }
  return Object.assign({ path: 'dates' }, await recomputeDates(store, req.dateKeys || []));
}

/**
 * In-memory store for unit tests and the backfill dry run.
 *
 * `v2Days()` returns the athlete's V2 day contributions (array); the other
 * options mirror memoryStoreV2 (bodyweightAsOf, sex) plus `publicProfile()` and
 * `leaderboardVisible` (value or function; absent = visible).
 * `currentPeriodKey` (value or function) turns on the monthly profile
 * snapshot, kept in `_monthly`.
 * `entries` may be shared between several athletes' stores to model the
 * leaderboard collections.
 */
function memoryLeaderboardStore(uid, options) {
  const o = options || {};
  const days = new Map();
  const entries = o.entries || new Map(); // `${periodKey}/${uid}` -> entry
  let state = null;
  const periods = o.periods || new Set();
  const v2 = () => (typeof o.v2Days === 'function' ? o.v2Days() : []);
  const valueOf = (v) => (typeof v === 'function' ? v() : v);
  const monthly = { snapshot: null, writes: 0 };
  return {
    uid,
    ...(o.currentPeriodKey === undefined
      ? {}
      : { liveMonths: () => liveWindow(valueOf(o.currentPeriodKey)) }),
    async getMonthlySnapshot() {
      return monthly.snapshot;
    },
    async setMonthlySnapshot(next) {
      monthly.snapshot = JSON.parse(JSON.stringify(next));
      monthly.writes += 1;
    },
    async getState() {
      return state;
    },
    async getV2State() {
      return o.v2Built === false ? null : { schema: 'profileShowcaseV2' };
    },
    async setState(next) {
      state = Object.assign({}, next);
    },
    async getV2DaysForDates(dateKeys) {
      const out = new Map();
      const all = v2();
      for (const d of dateKeys) out.set(d, all.filter((x) => x.dateKey === d));
      return out;
    },
    async listV2DaysInRange(since, until) {
      return v2().filter((x) => x.dateKey >= since && (!until || x.dateKey < until));
    },
    async listAllV2Days() {
      return v2();
    },
    async getScoringSex() {
      return typeof o.sex === 'function' ? o.sex() : o.sex === undefined ? null : o.sex;
    },
    async getPublicProfile() {
      return typeof o.publicProfile === 'function' ? o.publicProfile() : o.publicProfile || null;
    },
    async getLeaderboardVisible() {
      const v = typeof o.leaderboardVisible === 'function' ? o.leaderboardVisible() : o.leaderboardVisible;
      return v !== false;
    },
    async listRePointDaysForPeriod(p) {
      return [...days.values()].filter((d) => d.periodKey === p);
    },
    async listRePointDaysInRange(since, until) {
      return [...days.values()].filter((d) => d.dateKey >= since && (!until || d.dateKey < until));
    },
    async listAllRePointDays() {
      return [...days.values()];
    },
    async setRePointDay(d, doc) {
      days.set(d, doc);
    },
    async deleteRePointDay(d) {
      days.delete(d);
    },
    async setEntry(p, entry) {
      entries.set(`${p}/${uid}`, entry);
    },
    async deleteEntry(p) {
      entries.delete(`${p}/${uid}`);
    },
    notePeriods(list) {
      for (const p of list) periods.add(p);
    },
    ...(typeof o.bodyweightAsOf === 'function'
      ? { getBodyweightAsOf: (d) => o.bodyweightAsOf(d) }
      : {}),
    async flush() {},
    _days: days,
    _entries: entries,
    _periods: periods,
    _monthly: monthly,
  };
}

module.exports = {
  isBuilt,
  sameDoc,
  recomputeMonth,
  recomputeDates,
  refreshMonthly,
  refreshAllTime,
  rebuildUser,
  applyRequest,
  memoryLeaderboardStore,
};
