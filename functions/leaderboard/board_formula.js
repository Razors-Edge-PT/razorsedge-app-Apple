// Keeps every leaderboard board on ONE scoring formula.
//
// Every installed app version ranks leaderboards/{period}/entries straight from
// Firestore and cannot tell which formula an entry used. A mixed board would
// rank athletes on different scales, so only the server can prevent one.
//
// ── The rule ────────────────────────────────────────────────────────────────
// A board that still holds another formula's entries is HELD: no entry of this
// code's formula is written to it. It changes formula only as a whole, in the
// one transaction of the authorised cut-over (cutover.js), which also sets
//
//   leaderboards/{periodKey}.entryFormulaVersion
//       the formula the board has switched to
//
//   field == this code's formula      → open
//   otherwise, another formula's
//     entries are still on the board  → held
//   otherwise (a new or empty board)  → open
//
// While a board is held:
//   * removals still happen: opting out, account deletion, exclusion, or
//     nothing left to score. They can never mix formulas;
//   * names and photos still update, and change no score;
//   * its medals and age entries stay on the formula its entries use;
//   * everything private (day scores, profile) keeps moving to the new formula,
//     which gets each athlete ready for the cut-over.
//
// So deploying a new formula never changes a standing by itself, and a
// completed month keeps its result unless a cut-over names it.
//
// The field decides, not just the entries, so one late entry from an old
// function instance cannot hold a board that has already switched. The daily
// reconciliation re-scores it. (`formulaVersion` on the same document is only
// the formula the board was CREATED under.)
//
// ── Why setEntry reads the field in its own transaction ─────────────────────
// A recomputation that saw "held" and raced the cut-over would drop its entry.
// Reading the field through the transaction makes the two conflict: either it
// commits first, and the cut-over (which reads the same source documents in
// its own transaction) includes it, or it retries and finds the board open.

'use strict';

const admin = require('firebase-admin');

const { LEADERBOARD_FORMULA_VERSION } = require('./reducer');

const BOARD_FORMULA_FIELD = 'entryFormulaVersion';

/**
 * Boards this instance has seen on this formula. Safe to remember: a board
 * never goes back, and other code means a new instance. "Held" is never kept.
 */
const switched = new Set();

function boardRef(periodKey) {
  return admin.firestore().collection('leaderboards').doc(periodKey);
}

/** The formula of one entry from another formula on [periodKey], else null. */
async function otherFormulaOn(periodKey) {
  const q = await boardRef(periodKey)
    .collection('entries')
    .where('formulaVersion', '!=', LEADERBOARD_FORMULA_VERSION)
    .limit(1)
    .get();
  return q.empty ? null : String(q.docs[0].get('formulaVersion'));
}

/**
 * Null when [periodKey] is open to this code's entries. Otherwise the formula
 * it is held on.
 *
 * Pass the transaction's reader ({ get(ref) }) before deciding whether to
 * write an entry. Outside a transaction the answer is only a snapshot.
 */
async function heldFormulaOf(periodKey, reader) {
  if (switched.has(periodKey)) return null;
  const ref = boardRef(periodKey);
  const snap = reader ? await reader.get(ref) : await ref.get();
  if (snap.exists && snap.get(BOARD_FORMULA_FIELD) === LEADERBOARD_FORMULA_VERSION) {
    switched.add(periodKey);
    return null;
  }
  return otherFormulaOn(periodKey);
}

/** [{ periodKey, formulaVersion }] for every held board in [periodKeys]. */
async function heldBoards(periodKeys) {
  const out = [];
  for (const periodKey of periodKeys) {
    const formulaVersion = await heldFormulaOf(periodKey);
    if (formulaVersion) out.push({ periodKey, formulaVersion });
  }
  return out;
}

/** Forgets what this instance has seen (tests reuse board keys). */
function resetBoardFormulaCache() {
  switched.clear();
}

module.exports = {
  BOARD_FORMULA_FIELD,
  boardRef,
  heldFormulaOf,
  heldBoards,
  resetBoardFormulaCache,
};
