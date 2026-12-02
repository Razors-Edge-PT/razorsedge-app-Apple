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
// Generation 0 is the formula production used before there was an authority
// (BASE_FORMULA). It exists only as an explicit document, created once by
// `cutover_leaderboard_formula.js --bootstrap` before the guard release is
// deployed, and only when no approval or marked board exists.
//
// A missing document is therefore never generation 0. It means the authority
// was lost, and so does a damaged one, or one whose own approval is missing or
// disagrees. All of them are indeterminate: every board is held, and no
// release writes private scoring data or advances a rebuild job. Privacy
// removals still run. That is how a first installation is told apart from an
// authority lost after activation.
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
//   candidate   never approved, and newer than the authority's formula. It
//               prepares private data and scores nothing.
//   superseded  any other release. The authority has moved on from it, or
//               passed it before it was ever approved. It scores nothing and
//               rebuilds nothing. It hands training to the current release.
//   unknown     the documents are missing, damaged or do not agree. It scores
//               nothing, writes nothing private and hands nothing over.
// A role other than unknown needs the authority to be confirmed: generation 0
// as bootstrapped, or the authority's own approval with the same generation.
//
// ── 2. A month closes, whatever its formula ─────────────────────────────────
//   live      until the New Zealand month ends (later months count as live)
//   settling  until noon on the 1st, New Zealand time (approved by the owner
//             on 2 December 2026). A change saved just before midnight can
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

/**
 * The hour on the 1st when last month closes for good, on the New Zealand
 * clock. The owner's permanent rule: never change it without their approval.
 */
const CLOSING_HOUR = 12;
const HOUR_IN_NZ = new Intl.DateTimeFormat('en-GB', {
  timeZone: BODYWEIGHT_TZ, hour: '2-digit', hourCycle: 'h23',
});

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

/**
 * The server's clock. Only tests ever replace these.
 *   now()          the time a decision is made. Every transaction attempt
 *                  reads it again (CR02.b).
 *   commitMs(ts)   the commit time a Firestore Timestamp records: when a
 *                  change was SAVED, which decides the month it counts for.
 */
const clock = {
  now: () => Date.now(),
  commitMs: (ts) => (typeof ts === 'number' ? ts : ts.toMillis()),
};

/** The current month in New Zealand, where competitions start and end. */
function currentMonthKey(nowMs) {
  return localDateKey(new Date(nowMs || clock.now()), BODYWEIGHT_TZ).slice(0, 7);
}

/** The month before [periodKey]. */
function previousMonthKey(periodKey) {
  const [y, m] = periodKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

/**
 * The month that is settling now, or null. This uses the time on the clock,
 * not the hours since midnight. They differ when daylight saving ends on the
 * 1st (next on 1 April 2029).
 */
function settlingMonth(nowMs) {
  const now = new Date(nowMs || clock.now());
  const today = localDateKey(now, BODYWEIGHT_TZ);
  if (!today.endsWith('-01') || Number(HOUR_IN_NZ.format(now)) >= CLOSING_HOUR) return null;
  return previousMonthKey(today.slice(0, 7));
}

/**
 * The instant [periodKey] closes for good: noon on the New Zealand clock on
 * the 1st of the next month (pure). A change saved before it counts for that
 * month, even if it is processed later. One saved at or after it never does.
 */
function closingTimeOf(periodKey) {
  const [y, m] = periodKey.split('-').map(Number);
  const nextFirst = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  // Noon there is 23:00 UTC the day before (daylight saving) or 00:00 UTC.
  // Find the first quarter hour its own clock calls 12:00 on the 1st.
  const start = Date.parse(`${nextFirst}T00:00:00Z`) - 2 * 60 * 60 * 1000;
  for (let at = start; at < start + 4 * 60 * 60 * 1000; at += 15 * 60 * 1000) {
    if (localDateKey(new Date(at), BODYWEIGHT_TZ) === nextFirst && Number(HOUR_IN_NZ.format(new Date(at))) >= CLOSING_HOUR) {
      return at;
    }
  }
  throw new Error(`no closing time for ${periodKey}`);
}

/**
 * The month whose closing window is open at [nowMs], or null (pure): the
 * month before the current one, once it has closed. Until the current month
 * ends, a change saved before that month's closing time can still be placed
 * in it, from its eligible state only (closing.js).
 */
function closingWindowMonth(nowMs) {
  const now = nowMs || clock.now();
  const previous = previousMonthKey(currentMonthKey(now));
  return now >= closingTimeOf(previous) ? previous : null;
}

/** Where [periodKey] is in its life. All time is always live. */
function phaseOf(periodKey, nowMs) {
  const now = nowMs || clock.now();
  if (!isMonthPeriod(periodKey) || periodKey >= currentMonthKey(now)) return Phase.LIVE;
  return periodKey === settlingMonth(now) ? Phase.SETTLING : Phase.CLOSED;
}

// ── Authority ───────────────────────────────────────────────────────────────

const isGeneration = (g) => Number.isInteger(g) && g >= 1;

/**
 * The authority in [data] (null = no document), or null when it is missing or
 * damaged (pure). Generation 0 must be the bootstrapped base formula.
 */
function authorityFrom(data) {
  if (!data) return null;
  const { generation, formulaVersion } = data;
  if (generation === 0) {
    return formulaVersion === BASE_FORMULA ? { generation: 0, formulaVersion: BASE_FORMULA } : null;
  }
  const named = typeof formulaVersion === 'string' && formulaVersion && formulaVersion !== BASE_FORMULA;
  return isGeneration(generation) && named ? { generation, formulaVersion } : null;
}

/** The bootstrapped generation 0 document (cutover.bootstrapAuthority). */
function baseAuthorityDoc() {
  return { generation: 0, formulaVersion: BASE_FORMULA, bootstrap: true };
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

/** The version numbers in a formula, such as [2, 2, 5, 2], or null (pure). */
function versionsOf(formulaVersion) {
  const m = /^lb(\d+)-agg(\d+)-re(\d+)-e1rm(\d+)$/.exec(String(formulaVersion));
  return m ? m.slice(1).map(Number) : null;
}

/**
 * Whether formula [a] is newer than [b] (pure): no version number is lower, and
 * at least one is higher. Version numbers are never reused (ROLLOUT.md), so
 * anything else is older, abandoned or unknown.
 */
function isNewer(a, b) {
  const [x, y] = [versionsOf(a), versionsOf(b)];
  if (!x || !y) return false;
  return x.every((v, i) => v >= y[i]) && x.some((v, i) => v > y[i]);
}

/**
 * This code's role (pure). See section 1.
 *   [approval]   this code's own approval, or null when missing or damaged
 *   [approved]   this code's approval document exists
 *   [confirmed]  the authority is confirmed: generation 0, or its own
 *                approval exists with the same generation (readScoring)
 *   [mine]       this code's formula (tests evaluate another release's view)
 */
function roleFrom(authority, approval, approved, confirmed, mine = LEADERBOARD_FORMULA_VERSION) {
  if (!authority) return Role.UNKNOWN;
  if (authority.formulaVersion === mine) {
    if (authority.generation === 0) return approved ? Role.UNKNOWN : Role.ACTIVE;
    return approval && approval.generation === authority.generation ? Role.ACTIVE : Role.UNKNOWN;
  }
  // An approval of this code under generation 0 means the authority was lost
  // and replaced by something that never approved anything.
  if (authority.generation === 0 && approved) return Role.UNKNOWN;
  // An authority whose own approval is missing or disagrees is indeterminate,
  // for every release: nothing may prepare, score or hand over from it.
  if (confirmed !== true) return Role.UNKNOWN;
  // A release that was passed over can never be approved. If it counted as a
  // candidate, it would keep taking training that the active one never sees.
  if (approved || !isNewer(mine, authority.formulaVersion)) return Role.SUPERSEDED;
  return Role.CANDIDATE;
}

/** [target].get() through [reader] when there is one: a transaction, or a store's reader. */
function read(reader, target) {
  return reader ? reader.get(target) : target.get();
}
const dataOf = (snap) => (snap.exists ? snap.data() : null);

/** Whether [data] is an intact approval of [formulaVersion] at [generation] (pure). */
function confirmsAuthority(data, { formulaVersion, generation }) {
  return !!data && data.formulaVersion === formulaVersion && data.generation === generation &&
    isMonthPeriod(data.firstMonth) && Array.isArray(data.periods) && data.periods.includes(ALL_TIME_PERIOD);
}

/**
 * { role, authority, approval, approvalExists, confirmed }, read through
 * [reader]. `authority` is null when it is missing or damaged. `approval` is
 * this code's own, or null when it is missing or damaged. `confirmed` says
 * whether the authority's own approval agrees with it (always true for the
 * bootstrapped generation 0).
 */
async function readScoring(reader) {
  const authority = authorityFrom(dataOf(await read(reader, authorityRef())));
  const approvalSnap = await read(reader, activationRef());
  const approval = activationFrom(dataOf(approvalSnap));
  let confirmed = false;
  if (authority && authority.generation === 0) confirmed = true;
  else if (authority && authority.formulaVersion === LEADERBOARD_FORMULA_VERSION) {
    confirmed = !!approval && approval.generation === authority.generation;
  } else if (authority) {
    const theirs = await read(reader, activationCollection().doc(authority.formulaVersion));
    confirmed = confirmsAuthority(dataOf(theirs), authority);
  }
  return {
    role: roleFrom(authority, approval, approvalSnap.exists, confirmed),
    authority,
    approval,
    approvalExists: approvalSnap.exists,
    confirmed,
  };
}

function activationCollection() {
  return db().collection(ACTIVATION_COLLECTION);
}

/** Why a release with [role] may not score, or null when it may (pure). */
function whyNotScoring({ role, authority }) {
  if (role === Role.ACTIVE) return null;
  if (role === Role.CANDIDATE) return `${LEADERBOARD_FORMULA_VERSION} is not approved`;
  if (role === Role.SUPERSEDED) {
    return `${LEADERBOARD_FORMULA_VERSION} was replaced by ${authority.formulaVersion} `
      + `(generation ${authority.generation})`;
  }
  if (!authority) return 'the scoring authority is missing or damaged';
  return 'the scoring authority and approval do not agree';
}

/**
 * Throws unless this release may write private scoring data: it must be
 * active, or a candidate under a confirmed authority. Call it in every
 * transaction that writes private scoring data, or a rebuild job's progress.
 *
 *   superseded     throws with `superseded` set. Whatever threw must hand the
 *                  athlete over (showcase/firestore_store.js), so that no
 *                  training is lost.
 *   unknown        throws with `indeterminate` set. Nothing is written and
 *                  nothing is handed over. The event is retried, and the
 *                  workouts themselves are untouched, so a later rebuild from
 *                  a repaired authority loses nothing.
 */
async function assertMayWritePrivate(reader) {
  const scoring = await readScoring(reader);
  if (scoring.role === Role.ACTIVE || scoring.role === Role.CANDIDATE) return scoring;
  const flag = scoring.role === Role.SUPERSEDED ? 'superseded' : 'indeterminate';
  throw Object.assign(new Error(whyNotScoring(scoring)), { [flag]: true });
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
async function boardStateOf(periodKey, reader, nowMs, options) {
  // Nothing that is stored can reopen a closed month, so check this first.
  // The one way in is its closing window, for a writer that works only from
  // each athlete's eligible state (closing.js): it sees the board as open if
  // it is this release's, and it never opens one.
  const eligible = !!(options && options.eligible);
  if (phaseOf(periodKey, nowMs) === Phase.CLOSED &&
    !(eligible && closingWindowMonth(nowMs) === periodKey)) {
    return { state: BoardState.ARCHIVED, reason: 'a closed month', open: null };
  }
  const held = (reason) => ({ state: BoardState.HELD, reason, open: null });
  const scoring = await readScoring(reader);
  const why = whyNotScoring(scoring);
  if (why) return held(why);

  const { authority, approval } = scoring;
  const board = dataOf(await read(reader, boardRef(periodKey)));
  if (phaseOf(periodKey, nowMs) === Phase.CLOSED) {
    // In its closing window. Only a board that already belongs to this
    // release, as it was when the month closed, takes an eligible write.
    // (Generation 0 never needed a board document.)
    return belongsTo(board, authority)
      ? { state: BoardState.OPEN, reason: null, open: null }
      : held('a closed month that is not on this formula');
  }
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
  CLOSING_HOUR,
  activationFrom,
  activationRef,
  activationCollection,
  assertMayWritePrivate,
  authorityFrom,
  baseAuthorityDoc,
  confirmsAuthority,
  authorityRef,
  belongsTo,
  boardRef,
  boardStateOf,
  clock,
  closingTimeOf,
  closingWindowMonth,
  currentMonthKey,
  heldBoards,
  isBoardPeriod,
  isNewer,
  markerFields,
  openBoard,
  phaseOf,
  previousMonthKey,
  readScoring,
  roleFrom,
  settlingMonth,
  whyNotScoring,
};
