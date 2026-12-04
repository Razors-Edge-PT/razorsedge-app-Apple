// The authorised cut-over: makes this code the scoring release, then moves each
// approved board to its formula, one whole board at a time. board_formula.js
// explains the authority, and why nothing is scored until then. Run it with
// scripts/cutover_leaderboard_formula.js, following docs/e1rm/ROLLOUT.md. No
// trigger or schedule ever calls it.
//
// ── Approval ────────────────────────────────────────────────────────────────
// In ONE transaction, approve() moves the authority to this formula, as the
// next generation, and saves the exact boards to switch. From then on, every
// older release scores nothing. The boards are:
//   * the current New Zealand month and all time;
//   * the next month, which every monthly profile already covers;
//   * any later month that already has a board. Otherwise it would stay on the
//     old formula after its month began.
// Later months without a board are covered too: each opens empty on this
// formula. A month that is over is never approved. It also refuses while a
// month is settling, because that month is still being scored on the formula
// this approval would replace.
//
// The list is saved before the first switch, so a retry uses the same one,
// even after midnight on the 1st.
//
// Every step below reads the authority again, in the same transaction as its
// write. If another release has been approved since, it refuses.
//
// ── A switch that was interrupted ───────────────────────────────────────────
// A closed month is never scored again by anything here (board_formula.js).
// If an approved month closes before its switch, its closer (closer.js)
// switches and finalises it in ONE transaction, from the database as it was
// committed before its deadline, and records it as settled. Until then this
// refuses to touch it. If the closer could not prove it, it lapses: it keeps
// its old result, marked unresolved, and the other boards can still be
// finished. A month that had switched before it closed is final by its
// closer, and only recorded here.
//
// ── Steps ───────────────────────────────────────────────────────────────────
// An approved run has three steps, and a stop can come between any two:
//   switch    each board, one transaction each (its marker records it)
//   settle    settleBoard() for each board  → phases.settled.{periodKey}
//   publish   the website and app snapshots → phases.published
// Each step is recorded on the approval once it is done, and is safe to
// repeat. Until all are done the state is 'part-way', even if every score is
// right. Running --apply again does whatever is left.
//
// ── What one switch does ────────────────────────────────────────────────────
// ONE transaction per board reads every athlete's private, already rebuilt
// sources and replaces, together:
//   * leaderboards/{p}/entries        every entry, added, changed or removed
//   * leaderboardsAge/{p}/entries     the age-adjusted entries, and silver
//   * leaderboardMedals/{p}           the category medals
//   * leaderboards/{p}.entryFormulaVersion and entryGeneration, which open
//     the board again
// It refuses a board that is not on the approved list. A
// reader therefore sees the old board or the new one, never a mixture. The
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
// The boards are built from private day scores, so one that is missing or
// wrong would look right everywhere else. Before anything is approved,
// checkAgainstWorkouts() therefore compares every athlete with a fresh replay
// of their original workouts, and the script stops on any difference.

'use strict';

const admin = require('firebase-admin');

const showcaseFs = require('../showcase/firestore_store');
const { isActive } = require('../showcase/rebuild_job');
const { checkAll, checkV2, describeProblem } = require('../showcase/replay_check');
const { canonicalJson } = require('../showcase/store');
const { RE_POINTS_FORMULA_VERSION } = require('../showcase/re_points');
const lbFs = require('./firestore_store');
const ageFs = require('./age_firestore');
const medalsFs = require('./medals_firestore');
const age = require('./age');
const { MEDALS_COLLECTION, allocateMedals, medalSnapshot } = require('./medals');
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
const {
  AUTHORITY_ID,
  BASE_FORMULA,
  BOARD_FORMULA_FIELD,
  BOARD_GENERATION_FIELD,
  MAX_GENERATION,
  Phase,
  Role,
  activationCollection,
  approvalFrom,
  verifyHistory,
  activationRef,
  authorityFrom,
  authorityRef,
  baseAuthorityDoc,
  belongsTo,
  boardRef,
  clock,
  currentMonthKey,
  isBoardPeriod,
  markerFields,
  phaseOf,
  previousMonthKey,
  readScoring,
  settlingMonth,
  whyNotScoring,
} = require('./board_formula');
const { liveWindow } = require('./monthly_performance');

/** Kept well inside one Firestore commit. A bigger board needs a new design. */
const MAX_WRITES = 450;
const READ_CONCURRENCY = 10;

function db() {
  return admin.firestore();
}
/**
 * The time for one decision (CR02.b). A test may fix it with options.nowMs.
 * Otherwise the clock is read again by every call, so each transaction
 * attempt, including a retry, decides with the time it commits at.
 */
function timeOf(options) {
  const fixed = options && options.nowMs;
  return () => (typeof fixed === 'number' ? fixed : clock.now());
}
function serverTime() {
  return admin.firestore.FieldValue.serverTimestamp();
}

function assertBoard(periodKey) {
  if (!isBoardPeriod(periodKey)) {
    throw new Error(`not a leaderboard board: ${periodKey}`);
  }
}

/** True for a month that has ended. It may still be settling. */
function isOver(periodKey, nowMs) {
  return isMonthPeriod(periodKey) && periodKey < currentMonthKey(nowMs);
}

/**
 * What may still happen to an approved board, when it is a closed month (pure).
 * See "A switch that was interrupted". null means it is not closed.
 *   done         it is final
 *   interrupted  its closer can still switch and finalise it, once
 *   lapsed       it was not switched in time
 */
function closedStep(periodKey, approval, nowMs) {
  if (phaseOf(periodKey, nowMs) !== Phase.CLOSED) return null;
  if (((approval.phases || {}).settled || {})[periodKey]) return 'done';
  return periodKey === previousMonthKey(currentMonthKey(nowMs)) ? 'interrupted' : 'lapsed';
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
 *          board, ageBoard, medals, authority, over, live, asOf }
 */
function planBoard(periodKey, input) {
  const { athletes, entries, ages, over, authority } = input;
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
  const rankedCount = [...nextAge.values()].filter((e) => e.ageComplete).length;
  const incompleteCount = nextAge.size - rankedCount;
  const storedAge = input.ageBoard || {};
  const ageBoardChanged = withAge && (
    ageChanged.length > 0 || ageRemoved.length > 0 ||
    canonicalJson(silverUids) !== canonicalJson(storedSilver) ||
    storedAge.ageModelVersion !== age.AGE_MODEL_VERSION ||
    // Even when every row is right. An empty board must say zero.
    storedAge.rankedCount !== rankedCount ||
    storedAge.incompleteCount !== incompleteCount
  );

  const from = {};
  for (const e of entries.values()) {
    const v = String(e.formulaVersion || '(none)');
    from[v] = (from[v] || 0) + 1;
  }
  // Before approval, the authority still names another formula.
  const open = !!authority && authority.formulaVersion === LEADERBOARD_FORMULA_VERSION &&
    belongsTo(input.board, authority);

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
    over,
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
      ? { silverUids, rankedCount, incompleteCount }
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

// ── Inventory and approval ──────────────────────────────────────────────────

const NO_VERSION = '(none)';

/** { formula: count }. A document that names no formula counts as '(none)'. */
function countBy(docs, field) {
  const out = {};
  for (const d of docs) {
    const v = d.get(field);
    const key = typeof v === 'string' && v ? v : NO_VERSION;
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

/**
 * What every board actually holds, read from its entries, age entries, medals
 * and marker. Read-only. It includes a board whose own document is missing or
 * unmarked, so no score can be overlooked.
 */
async function inventory(options) {
  const { nowMs } = Object.assign({ nowMs: clock.now() }, options);
  const ids = new Set();
  for (const name of ['leaderboards', ageFs.AGE_COLLECTION, MEDALS_COLLECTION]) {
    for (const ref of await db().collection(name).listDocuments()) {
      if (isBoardPeriod(ref.id)) ids.add(ref.id);
    }
  }
  const current = currentMonthKey(nowMs);
  const kindOf = (p) => {
    if (!isMonthPeriod(p)) return 'all time';
    const phase = phaseOf(p, nowMs);
    if (phase !== Phase.LIVE) return phase;
    return p === current ? 'current' : 'future';
  };
  const boards = [];
  for (const periodKey of [...ids].sort()) {
    const [board, entries, ages, medals] = await Promise.all([
      boardRef(periodKey).get(),
      boardRef(periodKey).collection('entries').select('formulaVersion').get(),
      ageFs.ageBoardRef(periodKey).collection('entries').select('leaderboardFormulaVersion').get(),
      medalsFs.medalsRef(periodKey).get(),
    ]);
    boards.push({
      periodKey,
      kind: kindOf(periodKey),
      marker: (board.exists && board.get(BOARD_FORMULA_FIELD)) || null,
      generation: (board.exists && board.get(BOARD_GENERATION_FIELD)) || null,
      entries: countBy(entries.docs, 'formulaVersion'),
      ages: countBy(ages.docs, 'leaderboardFormulaVersion'),
      medals: (medals.exists && medals.get('formulaVersion')) || null,
    });
  }
  const scoring = await readScoring();
  return {
    current,
    settling: settlingMonth(nowMs),
    boards,
    ...scoring,
    // What can still happen to each approved month that has closed.
    closedSteps: Object.fromEntries(((scoring.approval || {}).periods || [])
      .map((p) => [p, closedStep(p, scoring.approval, nowMs)])),
  };
}

/** The boards to approve now (pure): see the top of this file. */
function proposedPeriods(inv) {
  const months = new Set(liveWindow(inv.current));
  for (const b of inv.boards) if (b.kind === 'future') months.add(b.periodKey);
  return [...months].sort().concat(ALL_TIME_PERIOD);
}

/** Whether anything on board [b] already uses this code's formula (pure). */
function usesThisFormula(b) {
  return b.marker === LEADERBOARD_FORMULA_VERSION ||
    b.medals === LEADERBOARD_FORMULA_VERSION ||
    !!b.entries[LEADERBOARD_FORMULA_VERSION] ||
    !!b.ages[LEADERBOARD_FORMULA_VERSION];
}

/** What is wrong with how one board is marked, or uses this code's formula (pure). */
function boardProblems(b, { authority, approval }) {
  const out = [];
  if (!b.marker !== !b.generation) out.push('its marker and generation do not go together');
  // The base formula was never approved, and never marked its boards.
  if (LEADERBOARD_FORMULA_VERSION === BASE_FORMULA) {
    if (authority && authority.generation === 0 && (b.marker || b.generation)) {
      out.push('it is marked, but no formula has been approved');
    }
    return out;
  }
  if (!usesThisFormula(b)) return out;
  const approved = !!approval && (approval.periods.includes(b.periodKey) ||
    (isMonthPeriod(b.periodKey) && b.periodKey > approval.firstMonth));
  if (!approved) out.push('it uses the new formula, but is not approved for it');
  if (b.marker !== LEADERBOARD_FORMULA_VERSION) {
    out.push('it uses the new formula, but is not marked with it');
    return out;
  }
  if (approval && b.generation !== approval.generation) {
    out.push('it is not marked with the approved generation');
  }
  const others = (counts) => Object.keys(counts).some((v) => v !== LEADERBOARD_FORMULA_VERSION);
  if (others(b.entries)) out.push('some of its entries are not on the new formula');
  if (others(b.ages)) out.push('some of its age entries are not on the new formula');
  if (b.medals && b.medals !== LEADERBOARD_FORMULA_VERSION) {
    out.push('its medals are not on the new formula');
  }
  return out;
}

/** Approved months that closed before their switch, too long ago (pure). */
function lapsedMonths(inv) {
  const markers = new Map(inv.boards.map((b) => [b.periodKey, b.marker]));
  return Object.keys(inv.closedSteps || {}).sort().filter((p) =>
    inv.closedSteps[p] === 'lapsed' && markers.get(p) !== LEADERBOARD_FORMULA_VERSION);
}

/** The steps of the approved run that are not done yet, in order (pure). */
function unfinishedSteps(inv) {
  if (!inv.approval) return [];
  const { periods, phases } = inv.approval;
  const steps = inv.closedSteps || {};
  const markerOf = new Map(inv.boards.map((b) => [b.periodKey, b.marker]));
  const settled = (phases && phases.settled) || {};
  const switched = (p) => markerOf.get(p) === LEADERBOARD_FORMULA_VERSION;
  // Nothing more can happen to a closed month, unless its switch was interrupted.
  const left = periods.filter((p) => !steps[p] || steps[p] === 'interrupted');
  return [
    ...left.filter((p) => !switched(p)).map((p) => `switch ${p}`),
    ...left.filter((p) => !settled[p]).map((p) => `settle ${p}`),
    ...(phases && phases.published ? [] : ['publish']),
  ];
}

/**
 * Where a release is, and how to recover from there (pure). Works from what
 * the boards hold, so a missing marker can never make a rollback look safe:
 *   not-started  nothing is approved, and no board uses this formula
 *   part-way     approved, but a step of the run is not done (`waiting`)
 *   switched     every step is done
 *   superseded   another release has been approved since. Use that one.
 *   unclear      something does not add up. Treat it as switched.
 *
 * `problems` is [{ periodKey, problem }]. A mixture of earlier formulas is not
 * one: a completed month can hold it already, and it stays as it is.
 *
 * Functions from before this guard are never safe to restore, in any state.
 * `refusals` says why. They publish to every month an athlete has, so one
 * rebuild, or one opt-in, could change a completed result.
 */
function recoveryState(inv) {
  const problems = [];
  for (const b of inv.boards) {
    for (const problem of boardProblems(b, inv)) {
      problems.push({ periodKey: b.periodKey, problem });
    }
  }
  if (inv.history && !inv.history.positive) {
    problems.push({
      periodKey: null,
      problem: `${inv.history.why}. Never bootstrap or approve now: see Recovery (--restore-authority)`,
    });
  } else if (inv.role === Role.UNKNOWN) {
    problems.push({ periodKey: null, problem: whyNotScoring(inv) });
  }
  const waiting = unfinishedSteps(inv);
  let state = 'not-started';
  if (inv.role === Role.SUPERSEDED) state = 'superseded';
  else if (problems.length) state = 'unclear';
  else if (inv.approval) state = waiting.length ? 'part-way' : 'switched';

  const refusals = ['they publish new scores without an approval'];
  const onThis = inv.boards.filter(usesThisFormula).map((b) => b.periodKey);
  if (onThis.length) refusals.push(`they would mix formulas on ${onThis.join(', ')}`);
  const completed = inv.boards.filter((b) => b.kind === 'closed' && Object.keys(b.entries).length);
  if (completed.length) refusals.push(`they could change ${completed.length} completed month(s)`);
  return { state, waiting, lapsed: lapsedMonths(inv), problems, refusals };
}

/**
 * Why the legacy authority (generation 0) cannot be created now, as a list
 * (pure). Empty when it can, or `already` when this exact one exists.
 *   activation  { id → data } of leaderboardActivation
 *   boards      [{ id, marker, generation }] of leaderboards
 */
function bootstrapProblems(activation, boards) {
  const problems = [];
  let already = false;
  for (const [id, data] of Object.entries(activation)) {
    if (id !== AUTHORITY_ID) {
      problems.push(`an approval exists (${id}), so the authority was lost, not never created`);
    } else if (authorityFrom(data) && authorityFrom(data).generation === 0) {
      already = true;
    } else {
      problems.push('an authority already exists, and it is not generation 0');
    }
  }
  for (const b of boards) {
    if (b.marker || b.generation) problems.push(`${b.id} is marked by a release, so a formula was approved`);
  }
  return { problems, already: already && problems.length === 0 };
}

/**
 * Creates the legacy authority, generation 0, in one transaction: the formula
 * production used before there was an authority (board_formula.js, section 1).
 * Run it once, before the guard release is deployed. Until then the guard
 * release scores nothing. 1.7.61 never reads it.
 *
 * It refuses if any approval exists or any board is marked: then the
 * authority was lost after an activation, and must never be replaced by
 * generation 0. Returns { created, already, problems }. [apply] false: reads
 * only.
 */
async function bootstrapAuthority(options) {
  const { apply } = Object.assign({ apply: false }, options);
  const inspect = async (reader) => {
    const [activation, boards] = await Promise.all([
      reader.get(activationCollection()),
      reader.get(db().collection('leaderboards')),
    ]);
    return bootstrapProblems(
      Object.fromEntries(activation.docs.map((d) => [d.id, d.data()])),
      boards.docs.map((d) => ({
        id: d.id, marker: d.get(BOARD_FORMULA_FIELD) || null, generation: d.get(BOARD_GENERATION_FIELD) || null,
      })),
    );
  };
  if (!apply) {
    const found = await inspect({ get: (q) => q.get() });
    return { created: false, ...found };
  }
  return db().runTransaction(async (tx) => {
    const found = await inspect(tx);
    if (found.problems.length || found.already) return { created: false, ...found };
    tx.create(authorityRef(), Object.assign(baseAuthorityDoc(), { createdAt: serverTime() }));
    return { created: true, ...found };
  });
}

/**
 * What `--restore-authority` would write, or why it refuses (pure). [docs] is
 * the whole activation history. [expect] is what the operator says the
 * authority must become, "<formulaVersion>@<generation>": a repair needs
 * positive evidence AND the operator's separate approval of that exact
 * result. It never bootstraps, and never repairs a history whose approvals do
 * not form one chain.
 */
function restorePlan(docs, boards, expect) {
  const approvals = [];
  for (const { id, data } of docs) {
    if (id === AUTHORITY_ID) continue;
    const a = approvalFrom(id, data);
    if (!a) return { refused: `the approval ${id} is damaged, so the history is not evidence` };
    approvals.push(a);
  }
  if (!approvals.length) {
    return { refused: 'no approval exists. Only a first installation is bootstrapped, never restored' };
  }
  approvals.sort((a, b) => a.generation - b.generation);
  const head = approvals[approvals.length - 1];
  const authority = {
    generation: head.generation,
    formulaVersion: head.formulaVersion,
    previousFormula: head.previousFormula,
    approvedOn: head.approvedOn || null,
  };
  const trial = docs.filter((d) => d.id !== AUTHORITY_ID).concat([{ id: AUTHORITY_ID, data: authority }]);
  const checked = verifyHistory(trial);
  if (!checked.positive) return { refused: `the approvals are not one verified chain: ${checked.why}` };
  const current = docs.find((d) => d.id === AUTHORITY_ID);
  if (current && verifyHistory(docs).positive) return { refused: 'the scoring authority is already positive' };
  for (const b of boards) {
    if (b.generation && b.generation > head.generation) {
      return { refused: `${b.id} is marked with generation ${b.generation}, beyond the latest approval` };
    }
  }
  const wanted = `${authority.formulaVersion}@${authority.generation}`;
  if (expect !== wanted) {
    return { refused: `the history shows the authority must be ${wanted}. Approve exactly that with --expect ${wanted}` };
  }
  return { authority };
}

/**
 * Repairs a missing, damaged or rolled-back authority from the verified chain
 * of approvals, in one transaction (CR01.a). Owner-approved and operator-run
 * only (ROLLOUT.md, Recovery). Returns { restored, authority } or throws an
 * error with `refused` set. [apply] false: reads only.
 */
async function restoreAuthority(options) {
  const { apply, expect } = Object.assign({ apply: false }, options);
  const result = await db().runTransaction(async (tx) => {
    const docs = (await tx.get(activationCollection())).docs.map((d) => ({ id: d.id, data: d.data() }));
    const boards = (await tx.get(db().collection('leaderboards'))).docs.map((d) => ({
      id: d.id, generation: d.get(BOARD_GENERATION_FIELD) || null,
    }));
    const plan = restorePlan(docs, boards, expect);
    if (plan.refused) return plan;
    if (apply) {
      tx.set(authorityRef(), Object.assign({}, plan.authority, {
        restoredAt: serverTime(), updatedAt: serverTime(),
      }));
    }
    return { restored: !!apply, authority: plan.authority };
  }, apply ? undefined : { readOnly: true });
  if (result.refused) throw Object.assign(new Error(result.refused), { refused: true });
  return result;
}

/**
 * Runs [fn] in a transaction. When it returns { refused: why }, throws an
 * error with `refused` set, and nothing has been written.
 *
 * It refuses by returning, not by throwing inside the transaction. The script
 * exits as soon as it has an answer, which could leave the lock behind and
 * make a corrected retry wait for it.
 */
async function transactionOrRefuse(fn) {
  const result = await db().runTransaction(fn);
  if (!result.refused) return result;
  throw Object.assign(new Error(result.refused), { refused: true });
}

/**
 * Makes this formula the scoring authority for exactly [periods], or confirms
 * the saved approval. Returns { approval, created, added }, or throws an error
 * with `refused` set.
 *
 * Only a release that has never been approved can be. A replaced one refuses,
 * so it can never take the boards back. The first approval must match
 * proposedPeriods(), and lists the boards again in its own transaction, so it
 * cannot miss one that was just created. After that the list never changes by
 * itself. Naming a longer one can only add months that are not over.
 */
async function approve(periods, options) {
  const now = timeOf(options);
  const wanted = [...new Set(periods)].sort();
  wanted.forEach(assertBoard);
  const inv = await inventory({ nowMs: now() });
  return transactionOrRefuse(async (tx) => {
    // Every attempt works out the month, its settling and the proposed list
    // again with the time it commits at (CR02.b). Crossing midnight or noon
    // on the 1st after the inventory can only make it refuse.
    const nowMs = now();
    const current = currentMonthKey(nowMs);
    if (current !== inv.current) {
      return { refused: `the New Zealand month changed to ${current} since the boards were listed. Run the dry run again` };
    }
    const settling = settlingMonth(nowMs);
    const proposed = proposedPeriods(Object.assign({}, inv, { current }));
    const scoring = await readScoring(tx);
    const { role, authority, approval: saved } = scoring;
    if (role === Role.ACTIVE && saved) {
      if (options && options.referenceHash) {
        const bound = await tx.get(require('./observed_legacy').receiptRef());
        if (!bound.exists || saved.observedLegacyHash !== options.referenceHash ||
          bound.get('sha256') !== options.referenceHash || bound.get('g') !== options.artifact ||
          bound.get('project') !== admin.app().options.projectId) {
          return { refused: 'retry must match the approved observed November reference and exact G' };
        }
      }
      const missing = saved.periods.filter((p) => !wanted.includes(p));
      if (missing.length) {
        return { refused: `already approved, so it cannot be left out: ${missing.join(', ')}` };
      }
      const added = wanted.filter((p) => !saved.periods.includes(p));
      const over = added.filter((p) => p < saved.firstMonth || isOver(p, nowMs));
      if (over.length) return { refused: `a completed month cannot be approved: ${over.join(', ')}` };
      if (added.length) {
        tx.update(activationRef(), { periods: wanted, extendedAt: serverTime() });
      }
      return { approval: Object.assign({}, saved, { periods: wanted }), created: false, added };
    }
    if (role === Role.ACTIVE) {
      return { refused: `${LEADERBOARD_FORMULA_VERSION} already scores every board` };
    }
    if (role !== Role.CANDIDATE) return { refused: whyNotScoring(scoring) };
    if (settling) {
      return { refused: `${settling} is still settling on ${authority.formulaVersion}` };
    }
    if (canonicalJson(wanted) !== canonicalJson([...proposed].sort())) {
      return { refused: `the boards to approve are ${proposed.join(',')} and not ${wanted.join(',')}` };
    }
    const boards = await tx.get(db().collection('leaderboards').select());
    const missed = boards.docs.map((d) => d.id)
      .filter((id) => isMonthPeriod(id) && id > current && !proposed.includes(id));
    if (missed.length) {
      return { refused: `a new board has just been created: ${missed.join(', ')}. Run the dry run again` };
    }
    const legacy = require('./observed_legacy');
    let observation = null;
    if (current === legacy.FIRST && authority.generation === 0) {
      const previous = await tx.get(require('./closer').docRef(legacy.LAST));
      const bound = await tx.get(legacy.receiptRef());
      if (bound.exists && previous.exists) return { refused: 'closer history conflicts with the observed November reference' };
      if (!previous.exists) {
        if (!bound.exists || !options || bound.get('sha256') !== options.referenceHash ||
          bound.get('g') !== options.artifact || bound.get('project') !== admin.app().options.projectId) {
          return { refused: 'December first activation needs the approved observed November reference and exact G' };
        }
        observation = bound.get('sha256');
      }
    }
    if (options && options.referenceHash && !observation) return { refused: 'observed legacy is only for first December activation' };
    const closing = await require('./closer').whyMayNotApprove(tx, nowMs);
    if (closing) return { refused: closing };
    if (authority.generation + 1 > MAX_GENERATION) {
      return { refused: `generation ${authority.generation + 1} would make the activation history too long to verify` };
    }
    const next = {
      generation: authority.generation + 1,
      formulaVersion: LEADERBOARD_FORMULA_VERSION,
    };
    const approval = {
      ...next,
      // The chain verifyHistory checks (CR01.a).
      previousFormula: authority.formulaVersion,
      firstMonth: current,
      periods: wanted,
      approvedOn: ageFs.todayKeyOf(nowMs),
      ...(observation ? { observedLegacyHash: observation } : {}),
    };
    tx.create(activationRef(), Object.assign({ createdAt: serverTime() }, approval));
    tx.set(authorityRef(), {
      ...next,
      previousFormula: authority.formulaVersion,
      approvedOn: approval.approvedOn,
      updatedAt: serverTime(),
    });
    return { approval, created: true, added: [] };
  });
}

// ── Reading and switching one board ─────────────────────────────────────────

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
  const reader = showcaseFs.transactionReader(tx);
  const store = lbFs.leaderboardStore(uid, reader, nowMs);
  const userRef = db().collection('users').doc(uid);
  const [[userSnap], profile, state, job] = await Promise.all([
    tx.getAll(userRef, { fieldMask: ['dob', LEADERBOARD_VISIBLE_FIELD] }),
    store.getPublicProfile(),
    store.getState(),
    store.getRebuildJob(),
  ]);
  const user = userSnap.exists ? userSnap.data() : null;
  const out = Object.assign(base, {
    // The account is users/{uid}. A public profile that outlives it never
    // lists anyone (CR05.b).
    hasAccount: userSnap.exists,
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

async function planInTransaction(tx, periodKey, uids, opts, authority) {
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
    authority,
    over: isOver(periodKey, opts.nowMs),
    live: ageFs.ageBoards(opts.nowMs).includes(periodKey),
    asOf: ageFs.asOfKey(periodKey, opts.nowMs),
  });
}

function writePlan(tx, plan, authority) {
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
      status: plan.over ? 'closed' : 'open',
      ...markerFields(authority),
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
  const now = timeOf(options);
  const uids = await candidateUids(periodKey);
  return db().runTransaction(async (tx) => {
    const { authority } = await readScoring(tx);
    return planInTransaction(tx, periodKey, uids, { nowMs: now() }, authority);
  }, { readOnly: true });
}

/**
 * Compares every athlete who may be listed, and their planned entry on each of
 * [periods], with a fresh replay of their workouts (showcase/replay_check.js).
 * Read-only. Someone no board may list is checked only for a planned entry.
 *
 * Returns { checked, problems: [{ uid, reason }] }.
 */
async function checkAgainstWorkouts(periods, options) {
  const opts = Object.assign({ nowMs: clock.now() }, options);
  const uids = new Set();
  for (const p of periods) for (const uid of await candidateUids(p)) uids.add(uid);
  const planEntry = (periodKey, athlete) => planAthlete(periodKey, athlete).entry || null;
  const results = await checkAll(
    [...uids].sort(),
    async (uid) => {
      const r = await checkV2(uid, { nowMs: opts.nowMs, periods, planEntry });
      const problems = r.shown === false
        ? r.problems.filter((p) => p.what === 'planned entry')
        : r.problems;
      return { uid, problems };
    },
    opts.delaysMs ? { delaysMs: opts.delaysMs } : undefined,
  );
  return {
    checked: results.length,
    problems: results.flatMap((r) => r.problems.map((p) => ({ uid: r.uid, reason: describeProblem(p) }))),
  };
}

/** Why this release cannot change [periodKey] in this run, or null (pure). */
function whyNotApproved(periodKey, scoring) {
  const why = whyNotScoring(scoring);
  if (why) return why;
  if (!scoring.approval || !scoring.approval.periods.includes(periodKey)) {
    return `${periodKey} is not approved for ${LEADERBOARD_FORMULA_VERSION}`;
  }
  return null;
}

const settledField = (periodKey) => new admin.firestore.FieldPath('phases', 'settled', periodKey);

/**
 * Switches [periodKey] in one transaction. Returns the plan with `applied`:
 * false when it was blocked, too large, or already settled. Safe to run again.
 * Throws, before reading any scores, unless this release is the authority and
 * the board is on its approved list.
 *
 * A closed month returns { closed: true, applied: false } once it is final. See
 * "A switch that was interrupted" for the one time it can change.
 *
 * `beforeCommit` lets a test make a competing change after the reads.
 */
async function switchBoard(periodKey, options) {
  assertBoard(periodKey);
  const now = timeOf(options);
  const uids = await candidateUids(periodKey);
  return transactionOrRefuse(async (tx) => {
    // Every attempt decides with the time it commits at (CR02.b).
    const opts = Object.assign({}, options, { nowMs: now() });
    const scoring = await readScoring(tx);
    const why = whyNotApproved(periodKey, scoring);
    if (why) return { refused: why };
    const { authority, approval } = scoring;
    const step = closedStep(periodKey, approval, opts.nowMs);
    const final = { periodKey, closed: true, applied: false };
    if (step === 'done') return final;
    if (step) {
      const board = await tx.get(boardRef(periodKey));
      if (belongsTo(board.exists ? board.data() : null, authority)) {
        // It had switched before it closed. Its closer makes it final.
        tx.update(activationRef(), settledField(periodKey), serverTime());
        return final;
      }
      if (step === 'lapsed') {
        return { refused: `${periodKey} closed before its switch, and its closer could not finish it. It keeps its old result` };
      }
      return { refused: `${periodKey} closed before its switch. Its closer switches and finalises it from the database as it was at its deadline (closer.js)` };
    }
    const plan = await planInTransaction(tx, periodKey, uids, opts, authority);
    if (plan.blockers.length || plan.writes > MAX_WRITES || isSettled(plan)) {
      return Object.assign(plan, { applied: false });
    }
    if (typeof opts.beforeCommit === 'function') await opts.beforeCommit();
    writePlan(tx, plan, authority);
    return Object.assign(plan, { applied: true });
  });
}

/**
 * Throws unless this release is the authority and [periodKey] is approved and
 * has switched to it. [reader] is optional.
 */
async function assertSwitched(periodKey, reader) {
  const scoring = await readScoring(reader);
  const why = whyNotApproved(periodKey, scoring);
  const board = await (reader ? reader.get(boardRef(periodKey)) : boardRef(periodKey).get());
  if (!why && belongsTo(board.exists ? board.data() : null, scoring.authority)) return;
  throw Object.assign(
    new Error(why || `${periodKey} has not been switched`),
    { refused: true },
  );
}

/**
 * Records on the approval that a step is done, after [check] has passed in the
 * same transaction. A release that was replaced part-way cannot record one.
 */
function recordStep(field, check) {
  return db().runTransaction(async (tx) => {
    await check(tx);
    tx.update(activationRef(), field, serverTime());
  });
}

/**
 * After a switch, runs each athlete's ordinary update for [periodKey] once,
 * then records the step. It picks up anyone who joined while the switch was
 * being prepared, and changes nothing for anyone else. Athletes who are not
 * ready are left to their own rebuild, which now finds the board open.
 *
 * A closed month is left alone. Its switch was its last step.
 */
async function settleBoard(periodKey, options) {
  assertBoard(periodKey);
  const now = timeOf(options);
  if (phaseOf(periodKey, now()) === Phase.CLOSED) return { refreshed: 0, checked: 0, closed: true };
  await assertSwitched(periodKey);
  const uids = (await candidateUids(periodKey)).filter(isLeaderboardEligibleUid);
  const results = await inBatches(uids, READ_CONCURRENCY, (uid) => lbFs.rebuildInstead(uid, () =>
    db().runTransaction(async (tx) => {
      // A month that closes while this runs is never refreshed: it would be
      // scored from today's training (CR02.b).
      const nowMs = now();
      if (phaseOf(periodKey, nowMs) === Phase.CLOSED) return 'closed';
      const reader = showcaseFs.transactionReader(tx);
      await assertSwitched(periodKey, reader);
      const store = lbFs.leaderboardStore(uid, reader, nowMs);
      if (isActive(await store.getRebuildJob()) || !isBuilt(await store.getState())) return 'skipped';
      if (periodKey === ALL_TIME_PERIOD) await refreshAllTime(store);
      else await recomputeMonth(store, periodKey);
      await store.flush();
      return 'refreshed';
    })));
  await recordStep(settledField(periodKey), (tx) => assertSwitched(periodKey, tx));
  const closedNow = results.includes('closed');
  return { refreshed: results.filter((r) => r === 'refreshed').length, checked: uids.length, closed: closedNow };
}

/**
 * Publishes the live website and app snapshots, then records the step. Only
 * after every approved board has switched. A month that has lapsed never will.
 */
async function publishLive(options) {
  const now = timeOf(options);
  const check = async (reader) => {
    const nowMs = now();
    const { approval } = await readScoring(reader);
    const periods = approval ? approval.periods : [ALL_TIME_PERIOD];
    for (const p of periods) {
      // A closed month is never published, and its closer finishes it.
      if (approval && closedStep(p, approval, nowMs)) continue;
      await assertSwitched(p, reader);
    }
  };
  await check();
  const results = await ageFs.publishAll(now());
  await recordStep(new admin.firestore.FieldPath('phases', 'published'), check);
  return results;
}

/**
 * Compares every live snapshot and count with its board. Read-only. Returns
 * [{ periodKey, problem }]. See ageFs.checkPublished for what it cannot see.
 */
async function checkLive(options) {
  const { nowMs } = Object.assign({ nowMs: clock.now() }, options);
  const out = [];
  for (const periodKey of ageFs.liveBoards(nowMs)) {
    for (const problem of await ageFs.checkPublished(periodKey, nowMs)) out.push({ periodKey, problem });
  }
  return out;
}

module.exports = {
  MAX_WRITES,
  bootstrapAuthority,
  restoreAuthority,
  restorePlan,
  bootstrapProblems,
  planAthlete,
  planBoard,
  isSettled,
  isOver,
  closedStep,
  inventory,
  lapsedMonths,
  proposedPeriods,
  boardProblems,
  unfinishedSteps,
  recoveryState,
  approve,
  previewBoard,
  checkAgainstWorkouts,
  switchBoard,
  settleBoard,
  publishLive,
  checkLive,
};
