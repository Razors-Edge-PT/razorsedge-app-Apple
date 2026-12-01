// A saved copy of every completed month, to prove that none has changed and to
// repair one that has. Used only by scripts/leaderboard_archive.js.
//
// Completed months keep their original points, rankings and awards for good
// (archive.js). Nothing can rebuild them: their formula may be gone, and the
// athletes' training may have changed since. So a copy is saved before a
// scoring release, and that copy is the approved result.
//
// ── What a month should hold now ────────────────────────────────────────────
// The saved copy, changed only by privacy (expectedMonth):
//   * someone who has opted out, or has deleted their account since, is gone;
//   * someone who had opted out, and has returned, has the exact entry that
//     opting out saved for them;
//   * an entry whose account was already gone when the copy was made stays.
// Medals stay exactly as they were while the same people are listed. Otherwise
// they are worked out again from the original entries. Training after the copy
// was made is never part of it, and workouts and media are never touched.

'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');

const ageFs = require('./age_firestore');
const medalsFs = require('./medals_firestore');
const archive = require('./archive');
const { CATEGORY_KEYS, allocateMedals } = require('./medals');
const { isMonthPeriod } = require('./reducer');
const { canonicalJson } = require('../showcase/store');
const {
  LEADERBOARD_VISIBLE_FIELD,
  isLeaderboardEligibleUid,
  isLeaderboardVisible,
} = require('./eligibility');
const {
  BOARD_FORMULA_FIELD,
  BOARD_GENERATION_FIELD,
  Phase,
  Role,
  boardRef,
  currentMonthKey,
  phaseOf,
  readScoring,
  settlingMonth,
  whyNotScoring,
} = require('./board_formula');

const BASELINE_SCHEMA = 'leaderboardArchive/2';
/** Kept well inside one Firestore commit, as in cutover.js. */
const MAX_WRITES = 450;

const Choice = Object.freeze({ SHOWN: 'shown', HIDDEN: 'hidden', GONE: 'gone', EXCLUDED: 'excluded' });

function db() {
  return admin.firestore();
}
const dataOf = (snap) => (snap.exists ? snap.data() : null);

function bare(doc) {
  if (!doc) return null;
  const copy = Object.assign({}, doc);
  delete copy.updatedAt;
  return copy;
}
const same = (a, b) => canonicalJson(bare(a)) === canonicalJson(bare(b));
/** Awards by value: a file and Firestore can order their fields differently. */
const awardsOf = (categories) =>
  canonicalJson(CATEGORY_KEYS.map((k) => (categories && categories[k]) || []));

// ── The file ────────────────────────────────────────────────────────────────

const TIMESTAMP_KEY = '__timestamp__';

/** JSON that restores Firestore timestamps exactly (pure). */
function encode(value) {
  if (value instanceof admin.firestore.Timestamp) {
    return { [TIMESTAMP_KEY]: [value.seconds, value.nanoseconds] };
  }
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, encode(value[k])]));
  }
  return value;
}

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    if (Array.isArray(value[TIMESTAMP_KEY])) return new admin.firestore.Timestamp(...value[TIMESTAMP_KEY]);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
  }
  return value;
}

const serialize = (baseline) => `${JSON.stringify(encode(baseline), null, 1)}\n`;

/** The baseline in [text]. Throws if it is not one. */
function parse(text) {
  const baseline = decode(JSON.parse(text));
  if (!baseline || baseline.schema !== BASELINE_SCHEMA || !baseline.months || !baseline.choices ||
      !isMonthPeriod(baseline.openFrom)) {
    throw new Error('this file is not a leaderboard archive');
  }
  return baseline;
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ── Reading ─────────────────────────────────────────────────────────────────

function choiceOf(uid, user, hasPublicProfile) {
  if (!isLeaderboardEligibleUid(uid)) return Choice.EXCLUDED;
  if (!user && !hasPublicProfile) return Choice.GONE;
  return isLeaderboardVisible(user) ? Choice.SHOWN : Choice.HIDDEN;
}

/** Each athlete's choice now, read through [reader]: the database, or a transaction. */
async function readChoices(reader, uids) {
  const out = {};
  for (let i = 0; i < uids.length; i += 100) {
    const part = uids.slice(i, i + 100);
    const users = await reader.getAll(
      ...part.map((uid) => db().collection('users').doc(uid)),
      { fieldMask: [LEADERBOARD_VISIBLE_FIELD] },
    );
    const profiles = await reader.getAll(
      ...part.map((uid) => db().collection('users_public').doc(uid)),
      { fieldMask: ['username'] },
    );
    part.forEach((uid, j) => {
      out[uid] = choiceOf(uid, dataOf(users[j]), profiles[j].exists);
    });
  }
  return out;
}

/** Everything public about one month, read through [tx]. */
async function readMonth(tx, periodKey) {
  const [board, entries, ageBoard, ages, medals] = await Promise.all([
    tx.get(boardRef(periodKey)),
    tx.get(boardRef(periodKey).collection('entries')),
    tx.get(ageFs.ageBoardRef(periodKey)),
    tx.get(ageFs.ageBoardRef(periodKey).collection('entries')),
    tx.get(medalsFs.medalsRef(periodKey)),
  ]);
  const byId = (q) => Object.fromEntries(q.docs.map((d) => [d.id, d.data()]));
  return {
    board: dataOf(board),
    entries: byId(entries),
    ageBoard: dataOf(ageBoard),
    ages: byId(ages),
    medals: dataOf(medals),
  };
}

/** When a cut-over switched this board, in milliseconds. 0 when none has. */
function switchedAt(board) {
  const at = board && board.entryFormulaSwitchedAt;
  return at && typeof at.toMillis === 'function' ? at.toMillis() : 0;
}

const atOneMoment = (fn) => db().runTransaction(fn, { readOnly: true });

/** Every month with a board, before [openFrom]. */
async function monthsBefore(openFrom) {
  const { boards, ageBoards } = await archive.listBoards();
  return [...new Set([...boards, ...ageBoards])]
    .filter((p) => isMonthPeriod(p) && p < openFrom).sort();
}

const MAX_CAPTURE_ATTEMPTS = 5;

/**
 * Copies every closed month, what opting out has saved for anyone who may
 * return, and everyone's choice. Read-only.
 *
 * These are too many documents to read in one transaction, and someone may opt
 * out or back in part-way. Their entry could then be missing from both the
 * month and the saved copy. So everything is read twice, and the copy is used
 * only when both reads match. Nothing in it had changed at the moment between
 * the two reads, so it describes that moment.
 *
 * `betweenReads` lets a test make a change at that moment.
 */
async function capture(options) {
  const opts = Object.assign({ nowMs: Date.now() }, options);
  for (let attempt = 1; attempt <= MAX_CAPTURE_ATTEMPTS; attempt += 1) {
    const first = await readEverything(opts.nowMs);
    if (opts.betweenReads) await opts.betweenReads(attempt);
    const second = await readEverything(opts.nowMs);
    if (serialize(first) === serialize(second)) {
      return Object.assign({
        schema: BASELINE_SCHEMA,
        capturedAt: new Date(opts.nowMs).toISOString(),
      }, second);
    }
  }
  throw Object.assign(
    new Error('the boards or privacy choices kept changing, so no copy was made. Try again'),
    { refused: true },
  );
}

async function readEverything(nowMs) {
  // The earliest month that is not closed. It and any later month have no
  // final result yet, so they are never in the copy.
  const openFrom = settlingMonth(nowMs) || currentMonthKey(nowMs);
  const months = {};
  const uids = new Set((await db().collection('users').select().get()).docs.map((d) => d.id));
  for (const p of await monthsBefore(openFrom)) {
    months[p] = await atOneMoment((tx) => readMonth(tx, p));
    for (const uid of listedIn(months[p])) uids.add(uid);
  }
  const all = [...uids].sort();
  const saved = {};
  for (let i = 0; i < all.length; i += 100) {
    const part = all.slice(i, i + 100);
    const snaps = await db().getAll(...part.map(archive.savedRef));
    snaps.forEach((s, j) => {
      if (s.exists && s.get('boards')) saved[part[j]] = s.get('boards');
    });
  }
  return {
    openFrom,
    months,
    saved,
    choices: all.length ? await readChoices(db(), all) : {},
  };
}

// ── What a month should hold (pure) ─────────────────────────────────────────

const silverOf = (month) => ((month.ageBoard || {}).silverUids || []);
const listedIn = (month) => new Set([
  ...Object.keys(month.entries), ...Object.keys(month.ages), ...silverOf(month),
]);

/** The medals the entries on the board's own formula give. */
function medalsFrom(entries, formulaVersion) {
  const list = Object.entries(entries)
    .map(([uid, e]) => Object.assign({}, e, { uid }))
    .filter((e) => e.formulaVersion === formulaVersion);
  return allocateMedals(Object.fromEntries(CATEGORY_KEYS.map((k) => [k, list])), { allTime: false });
}

/** True when a month's saved medals can be worked out again from its entries. */
function medalsCanBeWorkedOut(month) {
  return !month.medals || awardsOf(month.medals.categories) ===
    awardsOf(medalsFrom(month.entries, month.medals.formulaVersion));
}

/**
 * What [periodKey] should hold now, given everyone's choices (see above):
 *   { entries, ages, silver, medals, marker, generation, removed, returned,
 *     unsure }
 * `unsure` means the people listed have changed, but the saved medals could
 * never be worked out from the entries, so someone has to decide.
 */
function expectedMonth(baseline, periodKey, choices) {
  const month = baseline.months[periodKey];
  const keep = (uid) => choices[uid] === Choice.SHOWN ||
    (choices[uid] === Choice.GONE && baseline.choices[uid] === Choice.GONE);
  const kept = (docs) => Object.fromEntries(Object.entries(docs).filter(([uid]) => keep(uid)));
  const entries = kept(month.entries);
  const ages = kept(month.ages);
  const silver = new Set(silverOf(month).filter(keep));
  const marker = (month.board || {})[BOARD_FORMULA_FIELD] || null;
  const generation = (month.board || {})[BOARD_GENERATION_FIELD] || null;

  const returned = [];
  for (const [uid, boards] of Object.entries(baseline.saved)) {
    const copy = boards[periodKey];
    if (!copy || !keep(uid) || entries[uid]) continue;
    // The same test as archive.restoreArchivedEntries.
    if (marker && marker !== copy.entry.formulaVersion) continue;
    entries[uid] = copy.entry;
    if (copy.age) ages[uid] = copy.age;
    if (copy.silver) silver.add(uid);
    returned.push(uid);
  }
  const removed = [...listedIn(month)].filter((uid) => !keep(uid)).sort();
  let medals = null;
  let unsure = false;
  if (month.medals) {
    medals = month.medals.categories;
    if (removed.length || returned.length) {
      unsure = !medalsCanBeWorkedOut(month);
      medals = medalsFrom(entries, month.medals.formulaVersion);
    }
  }
  return {
    entries, ages, silver: [...silver].sort(), medals, marker, generation,
    removed, returned: returned.sort(), unsure,
  };
}

/** How [current] differs from what is [expected] (pure). Empty = unchanged. */
function monthDifferences(expected, current) {
  const out = [];
  for (const [what, want, have] of [
    ['entry', expected.entries, current.entries],
    ['age entry', expected.ages, current.ages],
  ]) {
    for (const uid of [...new Set([...Object.keys(want), ...Object.keys(have)])].sort()) {
      if (same(want[uid], have[uid])) continue;
      const reason = !have[uid] ? 'is missing' : !want[uid] ? 'should not be there' : 'has changed';
      out.push({ what, uid, reason });
    }
  }
  if (canonicalJson(expected.silver) !== canonicalJson([...silverOf(current)].sort())) {
    out.push({ what: 'silver', reason: 'has changed' });
  }
  if (awardsOf(expected.medals) !== awardsOf((current.medals || {}).categories)) {
    out.push({ what: 'medals', reason: 'have changed' });
  }
  const marker = (current.board || {})[BOARD_FORMULA_FIELD] || null;
  const generation = (current.board || {})[BOARD_GENERATION_FIELD] || null;
  if (expected.marker !== marker || expected.generation !== generation) {
    out.push({ what: 'formula marker', reason: 'has changed' });
  }
  return out;
}

// ── Comparing and repairing ─────────────────────────────────────────────────

/**
 * Compares every month that was closed when [baseline] was made. Read-only.
 * Returns [{ periodKey, differences, removed, returned, unsure }], which
 * includes any such month that has appeared since.
 */
async function compare(baseline) {
  const now = await monthsBefore(baseline.openFrom);
  const out = [];
  for (const periodKey of [...new Set([...Object.keys(baseline.months), ...now])].sort()) {
    out.push(await atOneMoment((tx) => compareMonth(tx, baseline, periodKey)));
  }
  return out;
}

const EMPTY = { board: null, entries: {}, ageBoard: null, ages: {}, medals: null };

async function compareMonth(tx, baseline, periodKey) {
  const current = await readMonth(tx, periodKey);
  const known = baseline.months[periodKey]
    ? baseline
    : Object.assign({}, baseline, { months: { [periodKey]: EMPTY } });
  const uids = new Set([
    ...listedIn(known.months[periodKey]),
    ...Object.keys(baseline.saved).filter((uid) => baseline.saved[uid][periodKey]),
  ]);
  const choices = uids.size ? await readChoices(tx, [...uids].sort()) : {};
  const expected = expectedMonth(known, periodKey, choices);
  return {
    periodKey,
    current,
    expected,
    differences: monthDifferences(expected, current),
    removed: expected.removed,
    returned: expected.returned,
    unsure: expected.unsure,
  };
}

/**
 * Puts one closed month back to what it should hold, in ONE transaction that
 * also reads everyone's current choice. It never brings back someone who has
 * opted out or deleted their account, and changes nothing else. The month can
 * have closed before or after any activation: only its saved copy matters.
 *
 * Refuses, by throwing:
 *   * a release that has been replaced, or an authority that is damaged;
 *   * a month that is not closed, or is not in [baseline];
 *   * a month that was switched after the copy was made. An interrupted switch
 *     can do that once, and its result is the approved one;
 *   * a month whose medals someone has to decide.
 */
async function restoreMonth(baseline, periodKey, options) {
  const { nowMs } = Object.assign({ nowMs: Date.now() }, options);
  const result = await db().runTransaction(async (tx) => {
    const scoring = await readScoring(tx);
    if (scoring.role === Role.SUPERSEDED || scoring.role === Role.UNKNOWN) {
      return { refused: whyNotScoring(scoring) };
    }
    if (!isMonthPeriod(periodKey) || phaseOf(periodKey, nowMs) !== Phase.CLOSED) {
      return { refused: `${periodKey} is not a closed month` };
    }
    const saved = baseline.months[periodKey];
    if (!saved) return { refused: `${periodKey} is not in this file` };
    const { current, expected, differences, unsure } = await compareMonth(tx, baseline, periodKey);
    if (switchedAt(current.board) > switchedAt(saved.board)) {
      return { refused: `${periodKey} was switched after this copy was made` };
    }
    if (!differences.length) return { writes: 0 };
    if (unsure) return { refused: `someone has to decide the medals of ${periodKey}` };

    const ops = [];
    const put = (want, have, ref) => {
      for (const uid of new Set([...Object.keys(want), ...Object.keys(have)])) {
        if (same(want[uid], have[uid])) continue;
        if (want[uid]) ops.push(() => tx.set(ref(uid), want[uid]));
        else ops.push(() => tx.delete(ref(uid)));
      }
    };
    put(expected.entries, current.entries, (uid) => boardRef(periodKey).collection('entries').doc(uid));
    put(expected.ages, current.ages, (uid) => ageFs.ageEntryRef(periodKey, uid));
    const changed = (what) => differences.some((d) => d.what === what);
    if (changed('silver')) {
      ops.push(() => tx.set(ageFs.ageBoardRef(periodKey), { silverUids: expected.silver }, { merge: true }));
    }
    if (changed('medals')) {
      const ref = medalsFs.medalsRef(periodKey);
      const was = (current.medals && current.medals.revision) || 0;
      if (!saved.medals) ops.push(() => tx.delete(ref));
      else {
        ops.push(() => tx.set(ref, Object.assign({}, saved.medals, {
          categories: expected.medals,
          revision: Math.max(was, saved.medals.revision || 0) + 1,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        })));
      }
    }
    if (changed('formula marker')) {
      ops.push(() => tx.set(boardRef(periodKey), {
        [BOARD_FORMULA_FIELD]: expected.marker || admin.firestore.FieldValue.delete(),
        [BOARD_GENERATION_FIELD]: expected.generation || admin.firestore.FieldValue.delete(),
      }, { merge: true }));
    }
    if (ops.length > MAX_WRITES) {
      return { refused: `${periodKey} needs ${ops.length} writes, more than ${MAX_WRITES}` };
    }
    for (const op of ops) op();
    return { writes: ops.length };
  });
  if (result.refused) throw Object.assign(new Error(result.refused), { refused: true });
  return result;
}

module.exports = {
  BASELINE_SCHEMA,
  Choice,
  serialize,
  parse,
  sha256,
  capture,
  expectedMonth,
  medalsCanBeWorkedOut,
  monthDifferences,
  compare,
  restoreMonth,
};
