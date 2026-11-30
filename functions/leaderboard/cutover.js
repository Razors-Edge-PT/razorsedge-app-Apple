// The authorised cut-over: moves a whole leaderboard board to this code's
// scoring formula, all at once. board_formula.js explains why boards are held
// until then. Run it with scripts/cutover_leaderboard_formula.js, following
// docs/e1rm/ROLLOUT.md. No trigger or schedule ever calls it.
//
// ── What one switch does ────────────────────────────────────────────────────
// ONE transaction per board reads every athlete's private, already rebuilt
// sources and replaces, together:
//   * leaderboards/{p}/entries        every entry, added, changed or removed
//   * leaderboardsAge/{p}/entries     the age-adjusted entries, and silver
//   * leaderboardMedals/{p}           the category medals
//   * leaderboards/{p}.entryFormulaVersion, which opens the board again
// A reader therefore sees the old board or the new one, never a mixture. The
// triggers these writes fire find nothing left to change.
//
// It scores nothing itself. Entries come from the same functions as every live
// update (reducer.js), so a board can only become what those would produce.
//
// ── When it refuses ─────────────────────────────────────────────────────────
// If any visible athlete is not ready, NOTHING is written: never rebuilt on
// this formula, a rebuild still running or failed, or a source still on
// another formula. Inactive athletes are read like everyone else, so none can
// be left behind on the old scale.
//
// On a completed month, an entry whose account is gone cannot be re-scored.
// That also blocks the switch unless dropUnscorable accepts removing it.
// (Deleted accounts are already withdrawn from the live boards.)

'use strict';

const admin = require('firebase-admin');

const showcaseFs = require('../showcase/firestore_store');
const { isActive } = require('../showcase/rebuild_job');
const { canonicalJson } = require('../showcase/store');
const { RE_POINTS_FORMULA_VERSION } = require('../showcase/re_points');
const lbFs = require('./firestore_store');
const ageFs = require('./age_firestore');
const medalsFs = require('./medals_firestore');
const age = require('./age');
const { allocateMedals, medalSnapshot } = require('./medals');
const {
  ALL_TIME_PERIOD,
  CATEGORY_KEYS,
  LEADERBOARD_FORMULA_VERSION,
  isMonthPeriod,
  monthEntryFromDays,
  allTimeEntryFromSnapshot,
} = require('./reducer');
const { isBuilt, recomputeMonth, refreshAllTime } = require('./store');
const {
  isLeaderboardEligibleUid,
  isLeaderboardVisible,
  LEADERBOARD_VISIBLE_FIELD,
} = require('./eligibility');
const { BOARD_FORMULA_FIELD, boardRef } = require('./board_formula');

/** Kept well inside one Firestore commit. A bigger board needs a new design. */
const MAX_WRITES = 450;
const READ_CONCURRENCY = 10;

function db() {
  return admin.firestore();
}
function serverTime() {
  return admin.firestore.FieldValue.serverTimestamp();
}

function assertBoard(periodKey) {
  if (periodKey !== ALL_TIME_PERIOD && !isMonthPeriod(periodKey)) {
    throw new Error(`not a leaderboard board: ${periodKey}`);
  }
}

/** True for a month that has ended. Such a board is a completed competition. */
function isClosedMonth(periodKey, nowMs) {
  return isMonthPeriod(periodKey) && periodKey < lbFs.currentPeriodKey(nowMs);
}

/** Today, or the month's last day, so a closed board keeps its own silver. */
function asOfKey(periodKey, nowMs) {
  if (!isClosedMonth(periodKey, nowMs)) return ageFs.todayKeyOf(nowMs);
  const [y, m] = periodKey.split('-').map(Number);
  return `${periodKey}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

const withoutStamp = (doc) => {
  if (!doc) return null;
  const copy = Object.assign({}, doc);
  delete copy.updatedAt;
  return copy;
};
const sameDoc = (a, b) => canonicalJson(withoutStamp(a)) === canonicalJson(withoutStamp(b));

async function inBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

/**
 * What one athlete puts on the board (pure). Returns
 *   { block }        not ready: the whole board waits
 *   { entry }        their new entry
 *   { none: why }    nothing to publish: excluded | hidden | no-account |
 *                    no-training | no-score
 *
 * a: { uid, hasAccount, visible, state, job, hasWorkouts, hasEntry, profile,
 *      snapshot, days }
 */
function planAthlete(periodKey, a) {
  if (!isLeaderboardEligibleUid(a.uid)) return { none: 'excluded' };
  if (!a.hasAccount) return { none: 'no-account' };
  if (!a.visible) return { none: 'hidden' };
  if (isActive(a.job)) return { block: 'a rebuild is still running' };
  if (!isBuilt(a.state)) {
    return a.hasWorkouts || a.hasEntry
      ? { block: `not rebuilt on ${LEADERBOARD_FORMULA_VERSION}` }
      : { none: 'no-training' };
  }
  if (a.job && a.job.status === 'error') return { block: 'the last rebuild failed' };
  if (periodKey === ALL_TIME_PERIOD) {
    const res = allTimeEntryFromSnapshot(a.uid, a.snapshot, a.profile);
    if (res.stale) return { block: 'the profile is on another formula' };
    return res.entry ? { entry: res.entry } : { none: 'no-score' };
  }
  const old = (a.days || []).find((d) => d && d.formulaVersion !== LEADERBOARD_FORMULA_VERSION);
  if (old) return { block: `the score for ${old.dateKey} is on ${old.formulaVersion || 'no formula'}` };
  const entry = monthEntryFromDays(a.uid, periodKey, a.days, a.profile);
  return entry ? { entry } : { none: 'no-score' };
}

/** The age entry that belongs with [entry] (pure). */
function planAge(periodKey, a, entry, asOf) {
  const result = periodKey === ALL_TIME_PERIOD
    ? age.adjustAllTime(entry, a.dob, asOf)
    : age.adjustMonth(Object.assign({ periodKey }, entry), a.days, a.dob, asOf);
  const silver = age.silverEligible(a.dob, asOf, periodKey, entry.totalPointsUnits);
  return ageFs.ageEntryDoc(a.uid, periodKey, entry, result, silver);
}

const rankOrder = (x, y) =>
  (y.totalPointsUnits - x.totalPointsUnits) ||
  (x.tieBreakDateKey < y.tieBreakDateKey ? -1 : x.tieBreakDateKey > y.tieBreakDateKey ? 1 : 0) ||
  (x.uid < y.uid ? -1 : x.uid > y.uid ? 1 : 0);

function ranksOf(entries) {
  const ranked = entries.filter((e) => e.totalPointsUnits > 0).sort(rankOrder);
  return new Map(ranked.map((e, i) => [e.uid, i + 1]));
}

/**
 * The whole board's replacement (pure).
 *
 * input: { athletes, entries: Map(uid → stored), ages: Map(uid → stored),
 *          board, ageBoard, medals, closed, live, asOf, dropUnscorable }
 */
function planBoard(periodKey, input) {
  const { athletes, entries, ages, closed } = input;
  const blockers = [];
  const next = new Map();
  const nextAge = new Map();
  const none = {};
  // An older month may never have had an age board. Never invent one.
  const withAge = input.live || ages.size > 0;
  for (const a of athletes) {
    const p = planAthlete(periodKey, a);
    if (p.block) {
      blockers.push({ uid: a.uid, reason: p.block });
    } else if (p.entry) {
      next.set(a.uid, p.entry);
      if (withAge) nextAge.set(a.uid, planAge(periodKey, a, p.entry, input.asOf));
    } else {
      none[p.none] = (none[p.none] || 0) + 1;
      if (closed && p.none === 'no-account' && entries.has(a.uid) && !input.dropUnscorable) {
        blockers.push({ uid: a.uid, reason: 'this account is gone, so its entry cannot be re-scored' });
      }
    }
  }

  const changed = [...next].filter(([uid, e]) => !sameDoc(e, entries.get(uid))).map(([uid]) => uid);
  const removed = [...entries.keys()].filter((uid) => !next.has(uid));
  const ageChanged = [...nextAge].filter(([uid, e]) => !sameDoc(e, ages.get(uid))).map(([uid]) => uid);
  const ageRemoved = [...ages.keys()].filter((uid) => !nextAge.has(uid));

  const list = [...next.values()];
  const medals = medalSnapshot(
    periodKey,
    allocateMedals(
      Object.fromEntries(CATEGORY_KEYS.map((k) => [k, list])),
      { allTime: periodKey === ALL_TIME_PERIOD },
    ),
    {
      formulaVersion: LEADERBOARD_FORMULA_VERSION,
      rePointsFormulaVersion: RE_POINTS_FORMULA_VERSION,
      prev: input.medals,
    },
  );

  const silverUids = [...nextAge.values()].filter((e) => e.silverEligible).map((e) => e.uid).sort();
  const storedSilver = [...((input.ageBoard && input.ageBoard.silverUids) || [])].sort();
  const complete = [...nextAge.values()].filter((e) => e.ageComplete).length;
  const ageBoardChanged = withAge && (
    ageChanged.length > 0 || ageRemoved.length > 0 ||
    canonicalJson(silverUids) !== canonicalJson(storedSilver) ||
    (input.ageBoard || {}).ageModelVersion !== age.AGE_MODEL_VERSION
  );

  const from = {};
  for (const e of entries.values()) {
    const v = String(e.formulaVersion || '(none)');
    from[v] = (from[v] || 0) + 1;
  }
  const open = !!input.board && input.board[BOARD_FORMULA_FIELD] === LEADERBOARD_FORMULA_VERSION;

  const before = ranksOf([...entries].map(([uid, e]) => Object.assign({}, e, { uid })));
  const after = ranksOf(list);
  let rankChanges = 0;
  let largestChangePct = 0;
  for (const [uid, e] of next) {
    if (before.get(uid) !== after.get(uid)) rankChanges += 1;
    const old = entries.get(uid);
    if (old && old.totalPointsUnits > 0) {
      const pct = (100 * (e.totalPointsUnits - old.totalPointsUnits)) / old.totalPointsUnits;
      if (Math.abs(pct) > Math.abs(largestChangePct)) largestChangePct = pct;
    }
  }

  return {
    periodKey,
    closed,
    blockers,
    open,
    from,
    none,
    athletes: next.size,
    next,
    nextAge,
    changed,
    removed,
    ageChanged,
    ageRemoved,
    ageBoard: ageBoardChanged
      ? { silverUids, rankedCount: complete, incompleteCount: nextAge.size - complete }
      : null,
    medals,
    rankChanges,
    largestChangePct,
    writes:
      changed.length + removed.length + ageChanged.length + ageRemoved.length +
      (medals ? 1 : 0) + (ageBoardChanged ? 1 : 0) + (open ? 0 : 1),
  };
}

/** True when nothing on the board needs to change, and it is on this formula. */
function isSettled(plan) {
  return plan.blockers.length === 0 && plan.writes === 0;
}

/** Every account, plus anyone the board still lists. */
async function candidateUids(periodKey) {
  const [users, entries, ages] = await Promise.all([
    db().collection('users').select().get(),
    boardRef(periodKey).collection('entries').select().get(),
    ageFs.ageBoardRef(periodKey).collection('entries').select().get(),
  ]);
  return [...new Set([...users.docs, ...entries.docs, ...ages.docs].map((d) => d.id))].sort();
}

/** One athlete's sources, all read through the transaction. */
async function readAthlete(tx, periodKey, uid, hasEntry, nowMs) {
  const base = { uid, hasEntry };
  if (!isLeaderboardEligibleUid(uid)) return base;
  const store = lbFs.leaderboardStore(uid, showcaseFs.transactionReader(tx), nowMs);
  const userRef = db().collection('users').doc(uid);
  const [[userSnap], profile, state, job] = await Promise.all([
    tx.getAll(userRef, { fieldMask: ['dob', LEADERBOARD_VISIBLE_FIELD] }),
    store.getPublicProfile(),
    store.getState(),
    store.getRebuildJob(),
  ]);
  const user = userSnap.exists ? userSnap.data() : null;
  const out = Object.assign(base, {
    hasAccount: userSnap.exists || !!profile,
    visible: isLeaderboardVisible(user),
    dob: user ? user.dob : undefined,
    profile,
    state,
    job,
  });
  if (!out.hasAccount || !out.visible) return out;
  if (!isBuilt(state)) {
    out.hasWorkouts = !(await tx.get(userRef.collection('workouts').limit(1))).empty;
    return out;
  }
  if (periodKey === ALL_TIME_PERIOD) out.snapshot = await store.getShowcaseSnapshotV2();
  else out.days = await store.listRePointDaysForPeriod(periodKey);
  return out;
}

async function planInTransaction(tx, periodKey, uids, opts) {
  const board = boardRef(periodKey);
  const ageBoard = ageFs.ageBoardRef(periodKey);
  const [boardSnap, entrySnap, ageSnap, ageBoardSnap, medalSnap] = await Promise.all([
    tx.get(board),
    tx.get(board.collection('entries')),
    tx.get(ageBoard.collection('entries')),
    tx.get(ageBoard),
    tx.get(medalsFs.medalsRef(periodKey)),
  ]);
  const byId = (q) => new Map(q.docs.map((d) => [d.id, d.data()]));
  const entries = byId(entrySnap);
  const ages = byId(ageSnap);
  const all = [...new Set([...uids, ...entries.keys(), ...ages.keys()])].sort();
  const athletes = await inBatches(all, READ_CONCURRENCY, (uid) =>
    readAthlete(tx, periodKey, uid, entries.has(uid), opts.nowMs));
  const data = (s) => (s.exists ? s.data() : null);
  return planBoard(periodKey, {
    athletes,
    entries,
    ages,
    board: data(boardSnap),
    ageBoard: data(ageBoardSnap),
    medals: data(medalSnap),
    closed: isClosedMonth(periodKey, opts.nowMs),
    live: ageFs.liveBoards(opts.nowMs).includes(periodKey),
    asOf: asOfKey(periodKey, opts.nowMs),
    dropUnscorable: !!opts.dropUnscorable,
  });
}

function writePlan(tx, plan) {
  const board = boardRef(plan.periodKey);
  const ageBoard = ageFs.ageBoardRef(plan.periodKey);
  for (const uid of plan.changed) {
    tx.set(board.collection('entries').doc(uid),
      Object.assign({}, plan.next.get(uid), { updatedAt: serverTime() }));
  }
  for (const uid of plan.removed) tx.delete(board.collection('entries').doc(uid));
  for (const uid of plan.ageChanged) {
    tx.set(ageBoard.collection('entries').doc(uid),
      Object.assign({}, plan.nextAge.get(uid), { updatedAt: serverTime() }));
  }
  for (const uid of plan.ageRemoved) tx.delete(ageBoard.collection('entries').doc(uid));
  if (plan.ageBoard) {
    tx.set(ageBoard, Object.assign({
      periodKey: plan.periodKey,
      ageModelVersion: age.AGE_MODEL_VERSION,
      countsUpdatedAt: serverTime(),
    }, plan.ageBoard), { merge: true });
  }
  if (plan.medals) {
    tx.set(medalsFs.medalsRef(plan.periodKey),
      Object.assign({}, plan.medals, { updatedAt: serverTime() }));
  }
  if (!plan.open) {
    const month = isMonthPeriod(plan.periodKey);
    tx.set(board, {
      periodKey: plan.periodKey,
      kind: month ? 'month' : 'allTime',
      status: plan.closed ? 'closed' : 'open',
      [BOARD_FORMULA_FIELD]: LEADERBOARD_FORMULA_VERSION,
      previousEntryFormulas: Object.keys(plan.from)
        .filter((v) => v !== LEADERBOARD_FORMULA_VERSION).sort(),
      entryFormulaSwitchedAt: serverTime(),
      updatedAt: serverTime(),
    }, { merge: true });
  }
}

/** The plan for [periodKey] from one consistent read. Writes nothing. */
async function previewBoard(periodKey, options) {
  assertBoard(periodKey);
  const opts = Object.assign({ nowMs: Date.now() }, options);
  const uids = await candidateUids(periodKey);
  return db().runTransaction((tx) => planInTransaction(tx, periodKey, uids, opts), { readOnly: true });
}

/**
 * Switches [periodKey] in one transaction. Returns the plan with `applied`:
 * false when it was blocked, too large, or already settled. Safe to run again.
 *
 * `beforeCommit` lets a test make a competing change after the reads.
 */
async function switchBoard(periodKey, options) {
  assertBoard(periodKey);
  const opts = Object.assign({ nowMs: Date.now() }, options);
  const uids = await candidateUids(periodKey);
  return db().runTransaction(async (tx) => {
    const plan = await planInTransaction(tx, periodKey, uids, opts);
    if (plan.blockers.length || plan.writes > MAX_WRITES || isSettled(plan)) {
      return Object.assign(plan, { applied: false });
    }
    if (typeof opts.beforeCommit === 'function') await opts.beforeCommit();
    writePlan(tx, plan);
    return Object.assign(plan, { applied: true });
  });
}

/**
 * After a switch, runs each athlete's ordinary update for [periodKey] once. It
 * picks up anyone who joined while the switch was being prepared, and changes
 * nothing for anyone else. Athletes who are not ready are left to their own
 * rebuild, which now finds the board open.
 */
async function settleBoard(periodKey, options) {
  assertBoard(periodKey);
  const { nowMs } = Object.assign({ nowMs: Date.now() }, options);
  const uids = (await candidateUids(periodKey)).filter(isLeaderboardEligibleUid);
  const results = await inBatches(uids, READ_CONCURRENCY, (uid) =>
    db().runTransaction(async (tx) => {
      const store = lbFs.leaderboardStore(uid, showcaseFs.transactionReader(tx), nowMs);
      if (isActive(await store.getRebuildJob()) || !isBuilt(await store.getState())) return 'skipped';
      if (periodKey === ALL_TIME_PERIOD) await refreshAllTime(store);
      else await recomputeMonth(store, periodKey);
      await store.flush();
      return 'refreshed';
    }));
  return { refreshed: results.filter((r) => r === 'refreshed').length, checked: uids.length };
}

module.exports = {
  MAX_WRITES,
  planAthlete,
  planBoard,
  isSettled,
  isClosedMonth,
  asOfKey,
  previewBoard,
  switchBoard,
  settleBoard,
};
