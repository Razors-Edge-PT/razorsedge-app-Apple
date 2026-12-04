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
//   * someone who has opted out, or whose account is gone, is gone. An
//     account is its users/{uid} document: a public profile that survives the
//     account never brings anyone back (CR05.b);
//   * someone who had opted out, and has returned, has the exact entry that
//     opting out saved for them;
//   * an entry whose account was already gone when the copy was made, and is
//     still gone, is an orphan. Nobody can tell whether that account was
//     deleted. While it is still listed, a comparison keeps it as it is and
//     reports it to decide, and a repair refuses the month until the
//     operator says `orphans: 'remove'`. Once it has gone from the month, it
//     is never restored.
//
// ── One committed state, or nothing (CR05.a) ────────────────────────────────
// The copy is read at ONE moment: a read-only transaction at a single read
// time T0 covers WHICH months exist (board documents, age boards, and every
// board that has entries but no document of its own, found by one paged
// collection-group read), every closed month, every saved copy, everyone's
// choice, every month's closing status and every withdrawal still being
// cleaned up. Nothing is listed outside T0. As a check that also holds where
// read times are not kept (the emulator), every document read must have been
// written at or before T0, both reads must match, and no withdrawal may be in
// progress. Otherwise it tries again, then refuses. Two matching reads, or a
// matching file hash, are never enough by themselves.
// Medals stay exactly as they were while the same people are listed. Otherwise
// they are worked out again from the original entries. Training after the copy
// was made is never part of it, and workouts and media are never touched.
//
// ── What each month's reference is (CR05.a/finality) ────────────────────────
// Each closed month in the copy is labelled at T0:
//   final-records  its closer has finalised it (closer.js). Its reference is
//                  its closing records, with everyone's CURRENT choice: a
//                  comparison re-derives it, and a repair finalises it again.
//                  It can never take away a result earned before noon, or
//                  keep a change saved after it.
//   legacy         it closed before the closer's first month. Its reference
//                  is the result OBSERVED in this copy. It is not claimed to be
//                  exactly the pre-noon result, and it is never recomputed.
//   provisional    anything else: still closing, unprovable, or never closed
//                  although the closer was running. It is never judged, and
//                  never repaired from a copy. Only its closer finishes it.
// The copy that protects a transition must have its latest closed month
// final-records (scripts/leaderboard_archive.js refuses to save one that
// does not). A legacy month can only receive a late pre-noon save long after
// it closed, and that would be reported like any other change, for the owner.

'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');

const ageFs = require('./age_firestore');
const medalsFs = require('./medals_firestore');
const archive = require('./archive');
const { stamp, isBefore } = require('./closing');
const { CATEGORY_KEYS, allocateMedals, MEDALS_COLLECTION, holders } = require('./medals');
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
  clock,
  currentMonthKey,
  previousMonthKey,
  isBoardPeriod,
  phaseOf,
  readScoring,
  settlingMonth,
  whyNotScoring,
} = require('./board_formula');

const BASELINE_SCHEMA = 'leaderboardArchive/4';
const MonthClass = Object.freeze({ FINAL_RECORDS: 'final-records', LEGACY: 'legacy', PROVISIONAL: 'provisional' });
/** Entries read per page when finding which boards exist, and the most read in all. */
const ENUMERATION_PAGE = 1000;
const MAX_ENUMERATED = 500000;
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
      !baseline.accounts || !baseline.classes || !isMonthPeriod(baseline.openFrom)) {
    throw new Error('this file is not a leaderboard archive');
  }
  return baseline;
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ── Reading ─────────────────────────────────────────────────────────────────

/**
 * One athlete's choice (pure). Their account is their users/{uid} document,
 * and nothing else: a public profile that outlives it never counts (CR05.b).
 */
function choiceOf(uid, user) {
  if (!isLeaderboardEligibleUid(uid)) return Choice.EXCLUDED;
  if (!user) return Choice.GONE;
  return isLeaderboardVisible(user) ? Choice.SHOWN : Choice.HIDDEN;
}

/**
 * Each athlete's choice now, read through [reader]: the database, or a
 * transaction. [seen] is told about every document read.
 */
async function readChoices(reader, uids, seen, accounts) {
  const out = {};
  for (let i = 0; i < uids.length; i += 100) {
    const part = uids.slice(i, i + 100);
    const users = await reader.getAll(
      ...part.map((uid) => db().collection('users').doc(uid)),
      { fieldMask: [LEADERBOARD_VISIBLE_FIELD] },
    );
    if (seen) users.forEach(seen);
    part.forEach((uid, j) => {
      out[uid] = choiceOf(uid, dataOf(users[j]));
      accounts[uid] = users[j].exists ? stamp(users[j].createTime) : null;
    });
  }
  return out;
}

/** Everything public about one month, read through [tx]. [seen] sees each document. */
async function readMonth(tx, periodKey, seen, accounts) {
  const [board, entries, ageBoard, ages, medals] = await Promise.all([
    tx.get(boardRef(periodKey)),
    tx.get(boardRef(periodKey).collection('entries')),
    tx.get(ageFs.ageBoardRef(periodKey)),
    tx.get(ageFs.ageBoardRef(periodKey).collection('entries')),
    tx.get(medalsFs.medalsRef(periodKey)),
  ]);
  if (seen) {
    for (const snap of [board, ageBoard, medals]) seen(snap);
    for (const q of [entries, ages]) q.docs.forEach(seen);
  }
  const byId = (q) => Object.fromEntries(q.docs.map((d) => [d.id, d.data()]));
  const obsolete = new Set();
  if (accounts) {
    const check = (uid, snap) => {
      const user = accounts.get(uid);
      if (user && snap.exists && isBefore(snap.updateTime, user.createTime)) obsolete.add(uid);
    };
    for (const doc of [...entries.docs, ...ages.docs]) check(doc.id, doc);
    for (const uid of holders(dataOf(medals))) check(uid, medals);
    for (const uid of dataOf(ageBoard)?.silverUids || []) check(uid, ageBoard);
  }
  return {
    ...(obsolete.size ? { obsolete: [...obsolete].sort() } : {}),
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

/**
 * Every board named at [tx]'s read time: the documents of leaderboards and
 * leaderboardsAge, and every board that only has entries (one paged,
 * bounded collection-group read). Throws `refused` past MAX_ENUMERATED.
 */
async function boardsAt(tx) {
  const ids = new Set();
  const homes = ['leaderboards', ageFs.AGE_COLLECTION];
  for (const name of [...homes, MEDALS_COLLECTION, require('./closer').COLLECTION]) {
    for (const d of (await tx.get(db().collection(name).select())).docs) if (isBoardPeriod(d.id)) ids.add(d.id);
  }
  let last = null;
  let count = 0;
  for (;;) {
    let q = db().collectionGroup('entries').orderBy(admin.firestore.FieldPath.documentId())
      .select().limit(ENUMERATION_PAGE);
    if (last) q = q.startAfter(last);
    const page = await tx.get(q);
    for (const d of page.docs) {
      const board = d.ref.parent.parent;
      if (board && board.parent && !board.parent.parent && homes.includes(board.parent.id) && isBoardPeriod(board.id)) {
        ids.add(board.id);
      }
    }
    count += page.size;
    if (count > MAX_ENUMERATED) {
      throw Object.assign(new Error(`more than ${MAX_ENUMERATED} entries: too many to list at one moment`), { refused: true });
    }
    if (page.size < ENUMERATION_PAGE) break;
    last = page.docs[page.docs.length - 1];
  }
  return ids;
}

/** Every month with a board before [openFrom], at [tx]'s read time. */
async function monthsAt(tx, openFrom) {
  return [...await boardsAt(tx)].filter((p) => isMonthPeriod(p) && p < openFrom).sort();
}

/** Each month's closing status, at [tx]'s read time: { periodKey: status }. */
async function closingStatusesAt(tx) {
  const closer = require('./closer');
  const q = await tx.get(db().collection(closer.COLLECTION).select('status'));
  return Object.fromEntries(q.docs.filter((d) => isMonthPeriod(d.id)).map((d) => [d.id, d.get('status') || null]));
}

/** A month's class (pure). See "What each month's reference is". */
function classOf(periodKey, board, statuses) {
  const status = statuses[periodKey];
  if (status === 'final' && board && board.final) return MonthClass.FINAL_RECORDS;
  if (status) return MonthClass.PROVISIONAL;
  const first = Object.keys(statuses).sort()[0];
  return !first || periodKey < first ? MonthClass.LEGACY : MonthClass.PROVISIONAL;
}

const MAX_CAPTURE_ATTEMPTS = 5;

/**
 * Copies every closed month, what opting out has saved for anyone who may
 * return, and everyone's choice, as ONE committed state (see the top of this
 * file). Read-only.
 *
 * `betweenReads` lets a test make a change between the two reads, and
 * `during(attempt, read, step)` inside each read.
 */
async function capture(options) {
  const opts = Object.assign({ nowMs: clock.now() }, options);
  let why = 'the boards or privacy choices kept changing';
  for (let attempt = 1; attempt <= MAX_CAPTURE_ATTEMPTS; attempt += 1) {
    // T0: a read time from the server itself.
    const t0 = (await db().collection('leaderboardActivation').limit(1).get()).readTime;
    const first = await readEverything(opts, t0, attempt, 1);
    if (opts.betweenReads) await opts.betweenReads(attempt);
    const second = await readEverything(opts, t0, attempt, 2);
    const latest = Math.max(first.latestMs, second.latestMs);
    if (first.withdrawing || second.withdrawing) {
      why = 'a withdrawal is still being cleaned up';
    } else if (latest > t0.toMillis()) {
      why = 'something was written while it was being read';
    } else if (serialize(first.copy) !== serialize(second.copy)) {
      why = 'the two reads did not match';
    } else {
      const latest = previousMonthKey(second.copy.openFrom);
      return Object.assign({
        schema: BASELINE_SCHEMA,
        capturedAt: new Date(opts.nowMs).toISOString(),
        readTime: stamp(t0),
        latestClosed: latest,
        latestClass: second.copy.classes[latest] || second.copy.precedingClass,
      }, second.copy);
    }
  }
  throw Object.assign(new Error(`${why}, so no copy was made. Try again when it is quieter`), { refused: true });
}

/**
 * A read-only transaction at [t0]. Where read times are not kept (the
 * emulator only), a plain read-only transaction, checked by update times.
 */
async function atTime(t0, fn) {
  try {
    return await db().runTransaction(fn, { readOnly: true, readTime: t0 });
  } catch (err) {
    if (!process.env.FIRESTORE_EMULATOR_HOST || !/read.?time/i.test(String(err && err.message))) throw err;
    return db().runTransaction(fn, { readOnly: true });
  }
}

async function readEverything(opts, t0, attempt, read) {
  // The earliest month that is not closed. It and any later month have no
  // final result yet, so they are never in the copy.
  const openFrom = settlingMonth(opts.nowMs) || currentMonthKey(opts.nowMs);
  const step = async (name) => {
    if (opts.during) await opts.during(attempt, read, name);
  };
  return atTime(t0, async (tx) => {
    if (opts.observation) {
      const legacy = require('./observed_legacy');
      await legacy.initialContext(tx, opts.observation, clock.commitMs(t0));
      if ((await tx.get(legacy.receiptRef())).exists) throw new Error('already bound: reuse the original approved file');
    }
    let latestMs = 0;
    const seen = (snap) => {
      const t = snap && snap.exists && snap.updateTime;
      if (t && t.toMillis() > latestMs) latestMs = t.toMillis();
    };
    // Which months exist, at T0 (CR05.a/enumeration).
    const periods = await monthsAt(tx, openFrom);
    await step('listed');
    const statuses = await closingStatusesAt(tx);
    const users = await tx.get(db().collection('users').select());
    users.docs.forEach(seen);
    const userAtCapture = new Map(users.docs.map(d => [d.id, d]));
    const uids = new Set(userAtCapture.keys());
    const months = {};
    for (const p of periods) {
      months[p] = await readMonth(tx, p, seen, userAtCapture);
      for (const uid of listedIn(months[p])) uids.add(uid);
    }
    await step('months');
    const all = [...uids].sort();
    const saved = {};
    for (let i = 0; i < all.length; i += 100) {
      const part = all.slice(i, i + 100);
      const snaps = await tx.getAll(...part.map(archive.savedRef));
      snaps.forEach((s, j) => {
        seen(s);
        if (!s.exists || !s.get('boards')) return;
        const account = userAtCapture.get(part[j]);
        saved[part[j]] = Object.fromEntries(Object.entries(s.get('boards')).map(([p, copy]) => [
          p, !copy.accountCreated && account && archive.copyBelongs(copy, s, account)
            ? { ...copy, accountCreated: stamp(account.createTime) } : copy,
        ]));
      });
    }
    await step('saved');
    const accounts = {};
    const choices = all.length ? await readChoices(tx, all, seen, accounts) : {};
    // Hidden athletes can own the only remaining copy of an entire board.
    for (const boards of Object.values(saved)) {
      for (const p of Object.keys(boards)) {
        if (isMonthPeriod(p) && p < openFrom && !months[p]) months[p] = await readMonth(tx, p, seen, userAtCapture);
      }
    }
    const preceding = previousMonthKey(openFrom);
    const precedingClass = classOf(preceding, months[preceding]?.board, statuses);
    const withdrawals = await tx.get(archive.pendingCol().limit(1));
    withdrawals.docs.forEach(seen);
    const classes = Object.fromEntries(Object.keys(months).map((p) => [p, classOf(p, months[p].board, statuses)]));
    return {
      copy: { openFrom, months, saved, choices, accounts, classes, precedingClass, precedingEmpty: !months[preceding],
        ...(opts.observation ? { observation: opts.observation } : {}) },
      latestMs,
      withdrawing: !withdrawals.empty,
    };
  });
}

// ── What a month should hold (pure) ─────────────────────────────────────────

const silverOf = (month) => ((month.ageBoard || {}).silverUids || []);
const listedIn = (month) => new Set([
  ...Object.keys(month.entries), ...Object.keys(month.ages), ...silverOf(month), ...holders(month.medals),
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
function expectedMonth(baseline, periodKey, choices, listedNow, accounts) {
  const month = baseline.months[periodKey];
  // Only someone whose account exists now, and who is shown, is kept. A
  // deleted account never comes back, whatever the copy holds (CR05.b).
  const obsolete = new Set(month.obsolete || []);
  const shown = (uid) => !obsolete.has(uid) && choices[uid] === Choice.SHOWN && !!baseline.accounts[uid] &&
    baseline.accounts[uid] === accounts[uid];
  // An orphan still on the month is left as it is, undecided. [listedNow]
  // is who the month lists now (all of the copy's, when not given).
  const orphan = (uid) => baseline.choices[uid] === Choice.GONE && choices[uid] === Choice.GONE &&
    (!listedNow || listedNow.has(uid));
  const keep = (uid) => shown(uid) || orphan(uid);
  const kept = (docs) => Object.fromEntries(Object.entries(docs).filter(([uid]) => keep(uid)));
  const entries = kept(month.entries);
  const ages = kept(month.ages);
  const silver = new Set(silverOf(month).filter(keep));
  const marker = (month.board || {})[BOARD_FORMULA_FIELD] || null;
  const generation = (month.board || {})[BOARD_GENERATION_FIELD] || null;

  const returned = [];
  for (const [uid, boards] of Object.entries(baseline.saved)) {
    const copy = boards[periodKey];
    if (!copy || !shown(uid) || copy.accountCreated !== accounts[uid] || entries[uid]) continue;
    // The same test as archive.restoreArchivedEntries.
    if (marker && marker !== copy.entry.formulaVersion) continue;
    entries[uid] = copy.entry;
    if (copy.age) ages[uid] = copy.age;
    if (copy.silver) silver.add(uid);
    returned.push(uid);
  }
  const removed = [...listedIn(month)].filter((uid) => !keep(uid)).sort();
  // Still listed, and their account was already gone when the copy was made.
  const orphans = [...listedIn(month)].filter(orphan).sort();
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
    removed, returned: returned.sort(), unsure, orphans,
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
  const { now, statuses, boards } = await atOneMoment(async (tx) => {
    if (baseline.observation) await require('./observed_legacy').checkBound(tx, baseline, sha256(serialize(baseline)));
    const months = await monthsAt(tx, baseline.openFrom);
    const snaps = months.length ? await tx.getAll(...months.map((p) => boardRef(p))) : [];
    return {
      now: months,
      statuses: await closingStatusesAt(tx),
      boards: Object.fromEntries(months.map((p, i) => [p, dataOf(snaps[i])])),
    };
  });
  const out = [];
  for (const periodKey of [...new Set([...Object.keys(baseline.months), ...now])].sort()) {
    const cls = currentClass(baseline, periodKey, boards[periodKey], statuses);
    if (cls === MonthClass.FINAL_RECORDS) out.push(await compareFinal(baseline, periodKey));
    else if (cls === MonthClass.PROVISIONAL) out.push(provisional(periodKey));
    else out.push(await atOneMoment((tx) => compareMonth(tx, baseline, periodKey)));
  }
  return out;
}

/**
 * A month's class for comparing and repairing: final-records once its closer
 * has finalised it (whatever the copy said: a later capture replaces a
 * provisional one), otherwise what the copy says. A month the copy does not
 * have is compared as legacy (with nothing), unless it is closing.
 */
function currentClass(baseline, periodKey, board, statuses) {
  if (baseline.observation && statuses[periodKey]) throw new Error('closer history conflicts with observed legacy evidence');
  if (statuses[periodKey] === 'final' && board && board.final) return MonthClass.FINAL_RECORDS;
  if (statuses[periodKey]) return MonthClass.PROVISIONAL;
  return (baseline.classes || {})[periodKey] || MonthClass.LEGACY;
}

const provisional = (periodKey) => ({
  periodKey, cls: MonthClass.PROVISIONAL, provisional: true,
  differences: [], removed: [], returned: [], unsure: false, orphans: [],
});

/**
 * A final month, compared with what its closing records and everyone's
 * CURRENT choice give (closer.finalise, as a dry run). Read-only.
 */
async function compareFinal(baseline, periodKey) {
  const closer = require('./closer');
  const r = await closer.finalise(periodKey, { repair: true, dryRun: true });
  const p = r.plan;
  const differences = [
    ...p.changed.map((uid) => ({ what: 'entry', uid, reason: 'differs from its closing records' })),
    ...p.removed.map((uid) => ({ what: 'entry', uid, reason: 'should not be there' })),
    ...p.ageChanged.map((uid) => ({ what: 'age entry', uid, reason: 'differs from its closing records' })),
    ...p.ageRemoved.map((uid) => ({ what: 'age entry', uid, reason: 'should not be there' })),
    ...(p.ageBoard ? [{ what: 'silver', reason: 'has changed' }] : []),
    ...(p.medals ? [{ what: 'medals', reason: 'have changed' }] : []),
    ...p.savedChanged.map((uid) => ({ what: 'saved copy', uid, reason: 'differs from its closing records' })),
  ];
  const copy = baseline.months[periodKey];
  const stamp = copy && copy.board && copy.board.final;
  const now = (await boardRef(periodKey).get()).get('final');
  if (stamp && (!now || now.recordsDigest !== stamp.recordsDigest)) {
    differences.push({ what: 'closing records', reason: 'have changed since the copy was made' });
  }
  return {
    periodKey, cls: MonthClass.FINAL_RECORDS, differences, removed: [], returned: [], unsure: false, orphans: [],
  };
}

const EMPTY = { board: null, entries: {}, ageBoard: null, ages: {}, medals: null };

async function compareMonth(tx, baseline, periodKey, options) {
  const current = await readMonth(tx, periodKey);
  // With removeOrphans, nobody is left undecided: orphans go, like any other
  // account that is gone.
  const listedNow = options && options.removeOrphans ? new Set() : listedIn(current);
  const known = baseline.months[periodKey]
    ? baseline
    : Object.assign({}, baseline, { months: { [periodKey]: EMPTY } });
  const uids = new Set([
    ...listedIn(known.months[periodKey]),
    ...Object.keys(baseline.saved).filter((uid) => baseline.saved[uid][periodKey]),
  ]);
  const accounts = {};
  const choices = uids.size ? await readChoices(tx, [...uids].sort(), null, accounts) : {};
  const expected = expectedMonth(known, periodKey, choices, listedNow, accounts);
  return {
    periodKey,
    current,
    expected,
    differences: monthDifferences(expected, current),
    removed: expected.removed,
    returned: expected.returned,
    unsure: expected.unsure,
    orphans: expected.orphans,
  };
}

function assertRepairPeriod(baseline, periodKey, nowMs = clock.now()) {
  if (!isMonthPeriod(periodKey) || phaseOf(periodKey, nowMs) !== Phase.CLOSED) {
    throw Object.assign(new Error(`${periodKey} is not a closed month`), { refused: true });
  }
  if (!baseline.months[periodKey] && !(baseline.observation && periodKey < baseline.openFrom)) {
    throw Object.assign(new Error(`${periodKey} is not in this file`), { refused: true });
  }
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
 *   * a month whose medals someone has to decide;
 *   * a month that still lists someone whose account was already gone when
 *     the copy was made, unless options.orphans is 'remove'. They are never
 *     restored.
 */
async function restoreMonth(baseline, periodKey, options) {
  const { nowMs, orphans: orphanChoice } = Object.assign({ nowMs: clock.now() }, options);
  assertRepairPeriod(baseline, periodKey, nowMs);
  const observed = baseline.observation && periodKey < baseline.openFrom;
  const { statuses, board } = await atOneMoment(async (tx) => ({
    statuses: await closingStatusesAt(tx), board: dataOf(await tx.get(boardRef(periodKey))),
  }));
  const cls = currentClass(baseline, periodKey, board, statuses);
  if (cls === MonthClass.PROVISIONAL) {
    throw Object.assign(new Error(`${periodKey} is provisional: it is never repaired from a copy. Its closer finishes it`),
      { refused: true });
  }
  if (cls === MonthClass.FINAL_RECORDS) {
    // Finalised again from its closing records, with everyone's current choice.
    const r = await require('./closer').finalise(periodKey, { repair: true });
    return { writes: r.writes, cls };
  }
  const result = await db().runTransaction(async (tx) => {
    const scoring = await readScoring(tx);
    if (scoring.role !== Role.ACTIVE) {
      return { refused: whyNotScoring(scoring) };
    }
    if (!isMonthPeriod(periodKey) || phaseOf(periodKey, nowMs) !== Phase.CLOSED) {
      return { refused: `${periodKey} is not a closed month` };
    }
    if (!observed && periodKey <= require('./observed_legacy').LAST &&
      (await tx.get(require('./observed_legacy').receiptRef())).exists) {
      return { refused: 'repair of observed history requires the original bound reference' };
    }
    if (observed) await require('./observed_legacy').checkBound(tx, baseline, sha256(serialize(baseline)));
    const liveStatus = await closingStatusesAt(tx);
    if (currentClass(baseline, periodKey, dataOf(await tx.get(boardRef(periodKey))), liveStatus) !== MonthClass.LEGACY) {
      return { refused: 'the month changed class during repair' };
    }
    const saved = baseline.months[periodKey] || (observed ? EMPTY : null);
    if (!saved) return { refused: `${periodKey} is not in this file` };
    const first = await compareMonth(tx, baseline, periodKey);
    if (switchedAt(first.current.board) > switchedAt(saved.board)) {
      return { refused: `${periodKey} was switched after this copy was made` };
    }
    if (first.orphans.length && orphanChoice !== 'remove') {
      return {
        refused: `${periodKey} lists ${first.orphans.length} athlete(s) whose account was already gone when this `
          + 'copy was made. Nobody can tell whether they deleted it, so someone has to decide (--orphans remove)',
      };
    }
    const { current, expected, differences, unsure } = first.orphans.length
      ? await compareMonth(tx, baseline, periodKey, { removeOrphans: true })
      : first;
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
  MonthClass,
  classOf,
  serialize,
  parse,
  sha256,
  capture,
  expectedMonth,
  medalsCanBeWorkedOut,
  monthDifferences,
  compare,
  assertRepairPeriod,
  restoreMonth,
};
