// Decides whether this code may write a score to a board. Every writer asks
// here, in the same transaction as its write.
//
// Every installed app version ranks leaderboards/{period}/entries straight from
// Firestore and cannot tell which formula an entry used. A mixed board would
// rank athletes on different scales, so only the server can prevent one.
//
// The design, and every writer it covers, is in docs/e1rm/LIFECYCLE.md.
//
// ── 1. One release scores at a time ─────────────────────────────────────────
//   leaderboardActivation/authority = { generation, formulaVersion }
//
// Only an approval (cutover.js) changes it, and the generation only goes up.
// Without this document, the generation is 0: the formula production used
// before there was one (BASE_FORMULA). A damaged document holds every board.
//
// Each approval is saved in the same transaction, under its formula. A formula
// can be approved only once:
//
//   leaderboardActivation/{formulaVersion}
//       generation   the generation this approval created
//       firstMonth   the New Zealand month that was current at approval
//       periods      the boards approved for the switch: that month, all time,
//                    the next month, and any later month that already existed.
//                    Retries use this list. It can only grow, and only with a
//                    month that is not over.
//
// Together, these give this code its role:
//   active      the authority names its formula. Only this role scores.
//   candidate   never approved. It prepares private data and scores nothing.
//   superseded  the authority has moved on. It scores nothing and rebuilds
//               nothing. It hands training over to the current release.
//   unknown     the documents do not agree. It scores nothing.
//
// ── 2. A month closes, whatever its formula ─────────────────────────────────
//   live      until the New Zealand month ends (later months count as live)
//   settling  until noon on the 1st. A change saved just before midnight can
//             still be processed late, or retried, and must not be lost.
//   closed    from then on, for good. Its points, rankings and awards never
//             change again. Only privacy can change it (archive.js), or a
//             named, hash-checked repair (archive_baseline.js).
//
// Only the clock decides this. A marker, an approval or a missed nightly job
// can never keep a month open. The one exception is a switch that was
// interrupted, and only cutover.js can use it.
//
// ── 3. A board belongs to a generation ──────────────────────────────────────
//   leaderboards/{periodKey}.entryFormulaVersion   the formula it switched to
//   leaderboards/{periodKey}.entryGeneration       the generation that did it
//
// They are always written together. From generation 1, a board is open only
// when BOTH match the authority. A marker left behind, or copied from
// somewhere else, never opens one. Generation 0 never marked its boards.
//
// ── The three states ────────────────────────────────────────────────────────
//   open      this code may score it. This includes an unmarked, empty month
//             that is not on the approved list. Its first score marks it, in
//             the same transaction.
//   archived  a closed month
//   held      anything else. It waits for its approved switch, or belongs to
//             another release, or has entries nobody approved.
//
// On a held board:
//   * removals still happen: opting out, account deletion, exclusion, or
//     nothing left to score. They can never mix formulas;
//   * names and photos still update, and change no score;
//   * its medals and age entries stay on the formula its entries use;
//   * everything private (day scores, profile) keeps moving to a candidate's
//     formula, which gets each athlete ready for the switch.
//
// The marker decides, not the entries, so one late entry from an old function
// instance cannot hold a board that has already switched. The daily
// reconciliation re-scores it. (`formulaVersion` on the same document is only
// the formula the board was CREATED under.)
//
// ── Why it is always read inside the writing transaction ────────────────────
// A recomputation that saw "held" and raced the cut-over would drop its entry.
// Reading the state through the transaction makes the two conflict: either it
// commits first, and the cut-over (which reads the same source documents in
// its own transaction) includes it, or it retries and finds the board open.
// In the same way, an old release's write either commits before an approval or
// sees it. Nothing is remembered between transactions.

'use strict';

const admin = require('firebase-admin');

const { localDateKey } = require('../coach/coverage');
const { BODYWEIGHT_TZ } = require('../showcase/bodyweight');
const { ALL_TIME_PERIOD, LEADERBOARD_FORMULA_VERSION, isMonthPeriod } = require('./reducer');

const BOARD_FORMULA_FIELD = 'entryFormulaVersion';
const BOARD_GENERATION_FIELD = 'entryGeneration';
const ACTIVATION_COLLECTION = 'leaderboardActivation';
const AUTHORITY_ID = 'authority';

/** Generation 0: what production used before there was an authority (1.7.61). */
const BASE_FORMULA = 'lb2-agg2-re4-e1rm1';

/** How long a month still settles after it ends, in hours. See section 2. */
const SETTLING_HOURS = 12;
const SETTLING_MS = SETTLING_HOURS * 60 * 60 * 1000;

const BoardState = Object.freeze({ OPEN: 'open', HELD: 'held', ARCHIVED: 'archived' });
const Role = Object.freeze({
  ACTIVE: 'active', CANDIDATE: 'candidate', SUPERSEDED: 'superseded', UNKNOWN: 'unknown',
});
const Phase = Object.freeze({ LIVE: 'live', SETTLING: 'settling', CLOSED: 'closed' });

function db() {
  return admin.firestore();
}
function boardRef(periodKey) {
  return db().collection('leaderboards').doc(periodKey);
}
function authorityRef() {
  return db().collection(ACTIVATION_COLLECTION).doc(AUTHORITY_ID);
}
/** The approval of this code's formula. */
function activationRef() {
  return db().collection(ACTIVATION_COLLECTION).doc(LEADERBOARD_FORMULA_VERSION);
}

/** A leaderboard board: a month or all time (never `_male` or `_female`). */
function isBoardPeriod(id) {
  return id === ALL_TIME_PERIOD || isMonthPeriod(id);
}

// ── Months ──────────────────────────────────────────────────────────────────

/** The server's clock. Only tests ever replace `now`. */
const clock = { now: () => Date.now() };

/** The current month in New Zealand, where competitions start and end. */
function currentMonthKey(nowMs) {
  return localDateKey(new Date(nowMs || clock.now()), BODYWEIGHT_TZ).slice(0, 7);
}

/** Where [periodKey] is in its life. All time is always live. */
function phaseOf(periodKey, nowMs) {
  const now = nowMs || clock.now();
  if (!isMonthPeriod(periodKey) || periodKey >= currentMonthKey(now)) return Phase.LIVE;
  return periodKey >= currentMonthKey(now - SETTLING_MS) ? Phase.SETTLING : Phase.CLOSED;
}

/** The month before [periodKey]. */
function previousMonthKey(periodKey) {
  const [y, m] = periodKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

/** The month that is settling now, or null. */
function settlingMonth(nowMs) {
  const last = previousMonthKey(currentMonthKey(nowMs));
  return phaseOf(last, nowMs) === Phase.SETTLING ? last : null;
}

// ── Authority ───────────────────────────────────────────────────────────────

const isGeneration = (g) => Number.isInteger(g) && g >= 1;

/**
 * The authority in [data] (null = no document), or null when it is damaged
 * (pure). Generation 0 exists only as a missing document.
 */
function authorityFrom(data) {
  if (!data) return { generation: 0, formulaVersion: BASE_FORMULA };
  const { generation, formulaVersion } = data;
  const named = typeof formulaVersion === 'string' && formulaVersion && formulaVersion !== BASE_FORMULA;
  return isGeneration(generation) && named ? { generation, formulaVersion } : null;
}

/**
 * The approval in [data], or null (pure). Anything incomplete counts as no
 * approval, so a damaged document can never open a board.
 */
function activationFrom(data) {
  if (!data || data.formulaVersion !== LEADERBOARD_FORMULA_VERSION) return null;
  const { generation, firstMonth, periods } = data;
  if (!isGeneration(generation)) return null;
  if (!isMonthPeriod(firstMonth) || !Array.isArray(periods)) return null;
  if (!periods.includes(firstMonth) || !periods.includes(ALL_TIME_PERIOD)) return null;
  const valid = (p) => p === ALL_TIME_PERIOD || (isMonthPeriod(p) && p >= firstMonth);
  return periods.every(valid) ? data : null;
}

/** This code's role (pure). See section 1. [approved]: its approval document exists. */
function roleFrom(authority, approval, approved) {
  if (!authority) return Role.UNKNOWN;
  const mine = authority.formulaVersion === LEADERBOARD_FORMULA_VERSION;
  if (authority.generation === 0) {
    // An approval without its authority means the authority was lost.
    if (approved) return Role.UNKNOWN;
    return mine ? Role.ACTIVE : Role.CANDIDATE;
  }
  if (mine) {
    return approval && approval.generation === authority.generation ? Role.ACTIVE : Role.UNKNOWN;
  }
  return approved || LEADERBOARD_FORMULA_VERSION === BASE_FORMULA ? Role.SUPERSEDED : Role.CANDIDATE;
}

/** [target].get() through [reader] when there is one: a transaction, or a store's reader. */
function read(reader, target) {
  return reader ? reader.get(target) : target.get();
}
const dataOf = (snap) => (snap.exists ? snap.data() : null);

/**
 * { role, authority, approval, approvalExists }, read through [reader].
 * `authority` is null when it is damaged. `approval` is this code's own, or
 * null when it is missing or damaged.
 */
async function readScoring(reader) {
  const authority = authorityFrom(dataOf(await read(reader, authorityRef())));
  const approvalSnap = await read(reader, activationRef());
  const approval = activationFrom(dataOf(approvalSnap));
  return {
    role: roleFrom(authority, approval, approvalSnap.exists),
    authority,
    approval,
    approvalExists: approvalSnap.exists,
  };
}

/** Why a release with [role] may not score, or null when it may (pure). */
function whyNotScoring({ role, authority }) {
  if (role === Role.ACTIVE) return null;
  if (role === Role.CANDIDATE) return `${LEADERBOARD_FORMULA_VERSION} is not approved`;
  if (role === Role.SUPERSEDED) {
    return `${LEADERBOARD_FORMULA_VERSION} was replaced by ${authority.formulaVersion} (generation ${authority.generation})`;
  }
  return 'the scoring authority and approval do not agree';
}

/**
 * Throws an error with `superseded` set if this release has been replaced.
 * Call it in every transaction that writes private scoring data. Whatever
 * threw must hand the athlete over (showcase/firestore_store.js), so that no
 * training is lost.
 */
async function assertNotSuperseded(reader) {
  const scoring = await readScoring(reader);
  if (scoring.role !== Role.SUPERSEDED) return;
  throw Object.assign(new Error(whyNotScoring(scoring)), { superseded: true });
}

// ── Boards ──────────────────────────────────────────────────────────────────

/** Whether [board] (its data, or null) belongs to [authority] (pure). */
function belongsTo(board, authority) {
  const marker = (board && board[BOARD_FORMULA_FIELD]) || null;
  const generation = (board && board[BOARD_GENERATION_FIELD]) || null;
  if (authority.generation === 0) return marker === null && generation === null;
  return marker === authority.formulaVersion && generation === authority.generation;
}

/**
 * The fields that make a board belong to [authority], always written together.
 * Generation 0 has none.
 */
function markerFields(authority) {
  if (authority.generation === 0) return {};
  return {
    [BOARD_FORMULA_FIELD]: authority.formulaVersion,
    [BOARD_GENERATION_FIELD]: authority.generation,
  };
}

/**
 * The state of [periodKey] for this code:
 *   { state, reason, open }
 * `reason` says why it is not open. `open` is set when the board is empty and
 * still needs its marker or its document. Whoever writes its first score must
 * write `open` to the board document, merged, in the SAME transaction.
 *
 * Pass the transaction (or the store's transactional reader) before deciding
 * whether to write a score. Without one, the answer is only a snapshot.
 */
async function boardStateOf(periodKey, reader, nowMs) {
  // Nothing that is stored can reopen a closed month, so check this first.
  if (phaseOf(periodKey, nowMs) === Phase.CLOSED) {
    return { state: BoardState.ARCHIVED, reason: 'a closed month', open: null };
  }
  const held = (reason) => ({ state: BoardState.HELD, reason, open: null });
  const scoring = await readScoring(reader);
  const why = whyNotScoring(scoring);
  if (why) return held(why);

  const { authority, approval } = scoring;
  const board = dataOf(await read(reader, boardRef(periodKey)));
  if (belongsTo(board, authority)) {
    // Only generation 0 can have a board without a document.
    const open = board ? null : openedBoard(periodKey, false, authority);
    return { state: BoardState.OPEN, reason: null, open };
  }
  if (board && (board[BOARD_FORMULA_FIELD] || board[BOARD_GENERATION_FIELD])) {
    return held('it is marked by another release');
  }
  // Only generation 1 or later gets here: an unmarked board belongs to 0.
  if (approval.periods.includes(periodKey)) return held('waiting for its approved switch');
  if (!isMonthPeriod(periodKey)) return held('not an approved board');
  const entries = await read(reader, boardRef(periodKey).collection('entries').limit(1));
  if (!entries.empty) return held('it has entries, but is not an approved board');
  return {
    state: BoardState.OPEN,
    reason: null,
    open: openedBoard(periodKey, board !== null, authority),
  };
}

/** The fields that open an empty board. A new document gets them all. */
function openedBoard(periodKey, exists, authority) {
  const now = admin.firestore.FieldValue.serverTimestamp();
  const opened = { ...markerFields(authority), updatedAt: now };
  if (exists) return opened;
  return Object.assign(opened, {
    periodKey,
    kind: isMonthPeriod(periodKey) ? 'month' : 'allTime',
    status: 'open',
    formulaVersion: LEADERBOARD_FORMULA_VERSION,
    openedAt: now,
  });
}

/**
 * Opens [periodKey] if it is an unmarked empty board this release may open.
 * Returns whether it did. The nightly job does this for the live months, so
 * the first athletes to train in a new month do not all have to write the
 * same document.
 */
async function openBoard(periodKey, nowMs) {
  return db().runTransaction(async (tx) => {
    const { open } = await boardStateOf(periodKey, tx, nowMs);
    if (!open) return false;
    tx.set(boardRef(periodKey), open, { merge: true });
    return true;
  });
}

/** [{ periodKey, reason }] for every held board in [periodKeys]. */
async function heldBoards(periodKeys, nowMs) {
  const out = [];
  for (const periodKey of periodKeys) {
    const { state, reason } = await boardStateOf(periodKey, null, nowMs);
    if (state === BoardState.HELD) out.push({ periodKey, reason });
  }
  return out;
}

module.exports = {
  ACTIVATION_COLLECTION,
  AUTHORITY_ID,
  BASE_FORMULA,
  BOARD_FORMULA_FIELD,
  BOARD_GENERATION_FIELD,
  BoardState,
  Phase,
  Role,
  SETTLING_HOURS,
  activationFrom,
  activationRef,
  assertNotSuperseded,
  authorityFrom,
  authorityRef,
  belongsTo,
  boardRef,
  boardStateOf,
  clock,
  currentMonthKey,
  heldBoards,
  isBoardPeriod,
  markerFields,
  openBoard,
  phaseOf,
  previousMonthKey,
  readScoring,
  roleFrom,
  settlingMonth,
  whyNotScoring,
};
