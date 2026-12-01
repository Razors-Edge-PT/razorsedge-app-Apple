// Decides whether this code's scoring formula may be written to a board.
//
// Every installed app version ranks leaderboards/{period}/entries straight from
// Firestore and cannot tell which formula an entry used. A mixed board would
// rank athletes on different scales, so only the server can prevent one.
//
// ── Nothing is scored until it is approved ──────────────────────────────────
// Deploying a formula activates nothing, not even on an empty or new board.
// It needs the approval document, which only the authorised cut-over creates
// (cutover.js):
//
//   leaderboardActivation/{formulaVersion}                  (server only)
//       firstMonth   the New Zealand month that was current at approval
//       periods      the boards approved for the switch: that month, all time,
//                    the next month, and any later month that already existed
//
// Each formula has its own approval, so every future change needs a new one.
// `periods` is saved once and reused by every retry, even after midnight on
// the 1st. It can only grow, and only by naming a month that is not over.
//
// Each board also records the formula it has switched to:
//
//   leaderboards/{periodKey}.entryFormulaVersion
//
// ── The three states ────────────────────────────────────────────────────────
//   open      the field names this code's formula. Also an empty month that
//             starts after the approval: its first score sets the field in the
//             same transaction.
//   archived  a month that was over before this formula was approved. Its
//             points, rankings and awards never change again. Only privacy
//             removals do (archive.js). Until there is an approval, that means
//             every month that is over now.
//   held      anything else. It waits for the approved switch. That includes a
//             board nobody approved which somehow has entries, whatever they
//             say about their formula. An entry with no version counts too.
//
// On a held board:
//   * removals still happen: opting out, account deletion, exclusion, or
//     nothing left to score. They can never mix formulas;
//   * names and photos still update, and change no score;
//   * its medals and age entries stay on the formula its entries use;
//   * everything private (day scores, profile) keeps moving to the new formula,
//     which gets each athlete ready for the cut-over.
//
// The field decides, not just the entries, so one late entry from an old
// function instance cannot hold a board that has already switched. The daily
// reconciliation re-scores it. (`formulaVersion` on the same document is only
// the formula the board was CREATED under.)
//
// ── Why it is always read inside the writing transaction ────────────────────
// A recomputation that saw "held" and raced the cut-over would drop its entry.
// Reading the state through the transaction makes the two conflict: either it
// commits first, and the cut-over (which reads the same source documents in
// its own transaction) includes it, or it retries and finds the board open.
// For the same reason nothing is remembered between transactions: an instance
// that outlives a later switch must see it.

'use strict';

const admin = require('firebase-admin');

const { localDateKey } = require('../coach/coverage');
const { BODYWEIGHT_TZ } = require('../showcase/bodyweight');
const { ALL_TIME_PERIOD, LEADERBOARD_FORMULA_VERSION, isMonthPeriod } = require('./reducer');

const BOARD_FORMULA_FIELD = 'entryFormulaVersion';
const ACTIVATION_COLLECTION = 'leaderboardActivation';

const BoardState = Object.freeze({ OPEN: 'open', HELD: 'held', ARCHIVED: 'archived' });

function db() {
  return admin.firestore();
}
function boardRef(periodKey) {
  return db().collection('leaderboards').doc(periodKey);
}
/** The approval of this code's formula. */
function activationRef() {
  return db().collection(ACTIVATION_COLLECTION).doc(LEADERBOARD_FORMULA_VERSION);
}

/** A leaderboard board: a month or all time (never `_male` or `_female`). */
function isBoardPeriod(id) {
  return id === ALL_TIME_PERIOD || isMonthPeriod(id);
}

/** The current month in New Zealand, where competitions start and end. */
function currentMonthKey(nowMs) {
  return localDateKey(new Date(nowMs || Date.now()), BODYWEIGHT_TZ).slice(0, 7);
}

/**
 * The approval in [data], or null (pure). Anything incomplete counts as no
 * approval, so a damaged document can never open a board.
 */
function activationFrom(data) {
  if (!data || data.formulaVersion !== LEADERBOARD_FORMULA_VERSION) return null;
  const { firstMonth, periods } = data;
  if (!isMonthPeriod(firstMonth) || !Array.isArray(periods)) return null;
  if (!periods.includes(firstMonth) || !periods.includes(ALL_TIME_PERIOD)) return null;
  const valid = (p) => p === ALL_TIME_PERIOD || (isMonthPeriod(p) && p >= firstMonth);
  return periods.every(valid) ? data : null;
}

/** [target].get() through [reader] when there is one: a transaction, or a store's reader. */
function read(reader, target) {
  return reader ? reader.get(target) : target.get();
}

async function readActivation(reader) {
  const snap = await read(reader, activationRef());
  return activationFrom(snap.exists ? snap.data() : null);
}

/**
 * The state of [periodKey] for this code's formula:
 *   { state, reason, open }
 * `reason` says why it is not open. `open` is set for an approved empty board
 * whose field is not set yet. Whoever writes its first score must write
 * `open` to the board document, merged, in the SAME transaction.
 *
 * Pass the transaction (or the store's transactional reader) before deciding
 * whether to write a score. Without one, the answer is only a snapshot.
 */
async function boardStateOf(periodKey, reader, nowMs) {
  const board = await read(reader, boardRef(periodKey));
  if (board.exists && board.get(BOARD_FORMULA_FIELD) === LEADERBOARD_FORMULA_VERSION) {
    return { state: BoardState.OPEN, reason: null, open: null };
  }
  const activation = await readActivation(reader);
  const firstMonth = activation ? activation.firstMonth : currentMonthKey(nowMs);
  if (isMonthPeriod(periodKey) && periodKey < firstMonth) {
    return { state: BoardState.ARCHIVED, reason: 'a completed result', open: null };
  }
  const held = (reason) => ({ state: BoardState.HELD, reason, open: null });
  if (!activation) return held('the new formula is not approved');
  if (activation.periods.includes(periodKey)) return held('waiting for its approved switch');
  if (!isMonthPeriod(periodKey)) return held('not an approved board');
  const entries = await read(reader, boardRef(periodKey).collection('entries').limit(1));
  if (!entries.empty) return held('it has entries, but is not an approved board');
  return {
    state: BoardState.OPEN,
    reason: null,
    open: openedBoard(periodKey, board.exists, nowMs),
  };
}

/** The fields that open an approved empty board. A new document gets them all. */
function openedBoard(periodKey, exists, nowMs) {
  const now = admin.firestore.FieldValue.serverTimestamp();
  const opened = { [BOARD_FORMULA_FIELD]: LEADERBOARD_FORMULA_VERSION, updatedAt: now };
  if (exists) return opened;
  const over = periodKey < currentMonthKey(nowMs);
  return Object.assign(opened, {
    periodKey,
    kind: 'month',
    status: over ? 'closed' : 'open',
    formulaVersion: LEADERBOARD_FORMULA_VERSION,
    openedAt: now,
    ...(over ? { closedAt: now } : {}),
  });
}

/**
 * Opens [periodKey] if it is an approved empty board. Returns whether it did.
 * The nightly job does this for the live months, so the first athletes to
 * train in a new month do not all have to write the same document.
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
  BOARD_FORMULA_FIELD,
  BoardState,
  activationFrom,
  activationRef,
  boardRef,
  boardStateOf,
  currentMonthKey,
  heldBoards,
  isBoardPeriod,
  openBoard,
  readActivation,
};
