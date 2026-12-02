// Firestore adapter, triggers and schedules for the optional age-adjusted
// leaderboard, the raw-board silver set and the public website feed. The
// arithmetic lives in age.js and public_feed.js; this file only moves
// documents.
//
// ── Documents ───────────────────────────────────────────────────────────────
//   leaderboardsAge/{periodKey}                 board: { ageModelVersion,
//       silverUids, rankedCount, incompleteCount, countsUpdatedAt }  (signed-in read)
//   leaderboardsAge/{periodKey}/entries/{uid}   age-ranked projection          (signed-in read)
//   leaderboards/{periodKey}_{male|female}       filtered app raw snapshot
//   leaderboardsAge/{periodKey}_{male|female}    filtered app age snapshot
//   leaderboardPublic/{periodKey}               public website snapshot        (server only)
//   leaderboardPublication/{periodKey}          which read was last published  (server only)
// periodKey is the current Auckland month 'YYYY-MM' or 'all_time'. Every one
// is DERIVED from the raw entries, the raw day scores and the private birth
// date, and can be deleted and rebuilt at any time. Raw entries, day scores,
// medals, birth dates and workouts are only ever READ here.
//
// ── Who calls what ──────────────────────────────────────────────────────────
//   leaderboardAgeOnEntryWrite   raw entry written (current month / all time)
//                                → that athlete's age entry + silver flag
//   showcaseOnSexChange          users/{uid}.dob changed → refreshAthleteAge
//   runDailyAgeMaintenance       called by leaderboardReconcileDaily (Auckland
//                                03:30, firestore_store.js): model-version /
//                                missing / drifted entries, today's silver
//                                (birthdays), orphans — bounded, idempotent
//   leaderboardPublicPublisher   hourly: raw/age public snapshots and the
//                                age boards' counts (bounded reads)
//   publicLeaderboard            anonymous GET: ONE snapshot read, cached briefly
//
// ── Privacy ─────────────────────────────────────────────────────────────────
// Sex is read only to select the board group; it is not copied onto rows.
// The birth date is read with a field mask (users/{uid}.dob only) and never
// copied anywhere. Age entries carry only the minimal public identity already
// on the raw entry, the adjusted points, the model version and completeness.
// Public snapshots carry only the raw schema-1 or age schema-2 allowlist.
//
// ── Leaderboard visibility ──────────────────────────────────────────────────
// An athlete who opted out (users/{uid}.leaderboardVisible === false) has no
// raw entries (firestore_store.js withdraws them), and every projection here
// also re-checks the choice itself — read through the same field masks as
// dob/sex — so a raw entry that has not been withdrawn yet can never surface
// them in an age entry, a sex-filtered board or a website snapshot.

'use strict';

const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onRequest } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');

const age = require('./age');
const feed = require('./public_feed');
const { SEX_FILTERS, sexFilterOf, selectSexEntries, appSexBoard } = require('./sex_filter');
const { ALL_TIME_PERIOD, LEADERBOARD_FORMULA_VERSION, isMonthPeriod } = require('./reducer');
const {
  isLeaderboardEligibleUid,
  isLeaderboardVisible,
  LEADERBOARD_VISIBLE_FIELD,
} = require('./eligibility');
const {
  BOARD_FORMULA_FIELD, BoardState, Phase, assertMayWritePrivate, boardRef, boardStateOf, clock,
  closingWindowMonth, phaseOf, settlingMonth,
} = require('./board_formula');
const { canonicalJson } = require('../showcase/store');
const { localDateKey } = require('../coach/coverage');

const AGE_COLLECTION = 'leaderboardsAge';
const PUBLIC_COLLECTION = 'leaderboardPublic';
const PUBLICATION_COLLECTION = 'leaderboardPublication';
const TZ = 'Pacific/Auckland';
const MEDALS_COLLECTION = 'leaderboardMedals';

function db() {
  return admin.firestore();
}
function rawEntryRef(periodKey, uid) {
  return db().collection('leaderboards').doc(periodKey).collection('entries').doc(uid);
}
function ageBoardRef(periodKey) {
  return db().collection(AGE_COLLECTION).doc(periodKey);
}
function ageEntryRef(periodKey, uid) {
  return ageBoardRef(periodKey).collection('entries').doc(uid);
}
function publicRef(periodKey) {
  return db().collection(PUBLIC_COLLECTION).doc(periodKey);
}
function publicationRef(periodKey) {
  return db().collection(PUBLICATION_COLLECTION).doc(periodKey);
}
function serverTime() {
  return admin.firestore.FieldValue.serverTimestamp();
}

/** Today's Auckland date key and month key. */
function today(nowMs) {
  const d = localDateKey(new Date(nowMs || clock.now()), TZ);
  return { todayKey: d, monthKey: d.slice(0, 7) };
}

/** Today's Auckland date key. */
function todayKeyOf(nowMs) {
  return today(nowMs).todayKey;
}

/** The boards that are published: the current month and all time. */
function liveBoards(nowMs) {
  return [today(nowMs).monthKey, ALL_TIME_PERIOD];
}

/**
 * The boards whose age entries and silver still follow their scores: the live
 * ones, and the month that is settling (board_formula.js).
 */
function ageBoards(nowMs) {
  const settling = settlingMonth(nowMs);
  return settling ? [settling, ...liveBoards(nowMs)] : liveBoards(nowMs);
}

/**
 * The date an athlete's age is taken on: today, or the last day of a month
 * that is over. A birthday on the 1st never changes the month before.
 */
function asOfKey(periodKey, nowMs) {
  const { todayKey, monthKey } = today(nowMs);
  if (!isMonthPeriod(periodKey) || periodKey >= monthKey) return todayKey;
  const [y, m] = periodKey.split('-').map(Number);
  return `${periodKey}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

/**
 * The age entry for [uid] on [periodKey] (pure). [raw] is the raw entry,
 * [result] the age.adjust* result. Only fields the app needs.
 */
function ageEntryDoc(uid, periodKey, raw, result, silver) {
  const complete = !!(result && result.complete);
  return {
    uid,
    periodKey,
    username: typeof raw.username === 'string' ? raw.username : null,
    photoURL: typeof raw.photoURL === 'string' ? raw.photoURL : null,
    ageModelVersion: age.AGE_MODEL_VERSION,
    leaderboardFormulaVersion: raw.formulaVersion || null,
    ageComplete: complete,
    adjustedTotalUnits: complete ? result.totalUnits : null,
    adjustedCategoryUnits: complete ? result.categoryUnits : null,
    rawTotalPointsUnits: raw.totalPointsUnits,
    tieBreakDateKey: raw.tieBreakDateKey || null,
    silverEligible: !!silver,
  };
}

function withoutStamps(doc) {
  if (!doc) return null;
  const copy = Object.assign({}, doc);
  delete copy.updatedAt;
  return copy;
}

/**
 * The age result to publish for a monthly entry (pure). A month's age scores
 * come from the private day scores, which move to a new formula before a held
 * board does (board_formula.js). They then no longer add up to its entry. The
 * last result that did still describes that unchanged entry, so it stays until
 * the cut-over replaces both together, instead of dropping the athlete.
 */
function keepHeldAgeResult(raw, prev, result) {
  if (result.complete || result.reason !== age.REASONS.SOURCE_MISMATCH) return result;
  if (raw.formulaVersion === LEADERBOARD_FORMULA_VERSION) return result;
  if (
    !prev || !prev.ageComplete ||
    prev.ageModelVersion !== age.AGE_MODEL_VERSION ||
    prev.leaderboardFormulaVersion !== (raw.formulaVersion || null) ||
    prev.rawTotalPointsUnits !== raw.totalPointsUnits
  ) return result;
  return {
    complete: true,
    reason: null,
    totalUnits: prev.adjustedTotalUnits,
    categoryUnits: prev.adjustedCategoryUnits,
    rawUnits: raw.totalPointsUnits,
  };
}

/**
 * The private birth date of [uid] and their leaderboard choice (field mask:
 * nothing else is read).
 */
async function readAgeInputs(reader, uid) {
  const [snap] = await reader.getAll(db().collection('users').doc(uid), { fieldMask: ['dob', LEADERBOARD_VISIBLE_FIELD] });
  const data = snap && snap.exists ? snap.data() : null;
  return { dob: data ? data.dob : undefined, visible: isLeaderboardVisible(data) };
}

/**
 * Recomputes ONE athlete's age entry and silver flag on ONE board, in a
 * transaction (it reads the CURRENT raw entry, so duplicate, retried or
 * out-of-order deliveries converge). No-op when nothing changed. On a closed
 * month it can only remove someone who is no longer listed.
 * Returns 'set' | 'unchanged' | 'deleted' | 'skipped'.
 */
async function recomputeAthleteBoard(uid, periodKey, nowMs) {
  if (periodKey !== ALL_TIME_PERIOD && !isMonthPeriod(periodKey)) return 'skipped';
  const asOf = asOfKey(periodKey, nowMs);
  return db().runTransaction(async (tx) => {
    const reader = { getAll: (...a) => tx.getAll(...a) };
    const [rawSnap, ageSnap] = await tx.getAll(rawEntryRef(periodKey, uid), ageEntryRef(periodKey, uid));
    const raw = rawSnap.exists ? rawSnap.data() : null;
    const prev = ageSnap.exists ? ageSnap.data() : null;
    const board = ageBoardRef(periodKey);
    let { dob, visible } = await readAgeInputs(reader, uid);
    let eligibleDays = null;
    if (!!raw && visible && isLeaderboardEligibleUid(uid) && phaseOf(periodKey, nowMs) === Phase.CLOSED) {
      // A closed month changes only in its closing window, and only from the
      // athlete's eligible state, birth date included (closing.js).
      const closing = require('./closing');
      const r = closing.txReader(tx);
      if (closingWindowMonth(nowMs) !== periodKey) return 'skipped';
      if ((await boardStateOf(periodKey, r, nowMs, { eligible: true })).state !== BoardState.OPEN) return 'skipped';
      const eligible = await closing.eligibleState(r, uid, periodKey);
      if (closing.whyNotUsable(eligible.record)) return 'skipped';
      ({ visible } = eligible);
      dob = eligible.dob;
      eligibleDays = eligible.days;
    }
    const listed = !!raw && visible && isLeaderboardEligibleUid(uid);
    if (!listed || !Number.isSafeInteger(raw.totalPointsUnits) || raw.totalPointsUnits <= 0) {
      if (prev) tx.delete(ageEntryRef(periodKey, uid));
      if (prev && prev.silverEligible) {
        tx.set(board, { silverUids: admin.firestore.FieldValue.arrayRemove(uid) }, { merge: true });
      }
      return prev ? 'deleted' : 'unchanged';
    }
    // Throwing makes the trigger retry until the current release handles it.
    await assertMayWritePrivate(tx);
    let result;
    if (periodKey === ALL_TIME_PERIOD) {
      result = age.adjustAllTime(raw, dob, asOf);
    } else {
      const days = eligibleDays || (await tx.get(db().collection('users').doc(uid).collection('rePointDays')
        .where('periodKey', '==', periodKey))).docs.map((d) => d.data());
      result = keepHeldAgeResult(
        raw,
        prev,
        age.adjustMonth(Object.assign({ periodKey }, raw), days, dob, asOf),
      );
    }
    const silver = age.silverEligible(dob, asOf, periodKey, raw.totalPointsUnits);
    const next = ageEntryDoc(uid, periodKey, raw, result, silver);
    if (prev && canonicalJson(withoutStamps(prev)) === canonicalJson(next)) return 'unchanged';
    tx.set(ageEntryRef(periodKey, uid), Object.assign({}, next, { updatedAt: serverTime() }));
    if (!prev || !!prev.silverEligible !== silver) {
      tx.set(
        board,
        {
          periodKey,
          ageModelVersion: age.AGE_MODEL_VERSION,
          silverUids: silver ? admin.firestore.FieldValue.arrayUnion(uid) : admin.firestore.FieldValue.arrayRemove(uid),
        },
        { merge: true },
      );
    }
    return 'set';
  });
}

/** Every board of one athlete that is not closed (birth-date correction). */
async function refreshAthleteAge(uid, reason, nowMs) {
  const out = {};
  for (const p of ageBoards(nowMs)) out[p] = await recomputeAthleteBoard(uid, p, nowMs);
  logger.info('leaderboard age refresh', { uid, reason, out });
  return out;
}

/** Raw-entry fields the age entry depends on. */
const RELEVANT = ['totalPointsUnits', 'categoryBestUnits', 'categoryDateKeys', 'categoryTotalsUnits', 'tieBreakDateKey', 'formulaVersion', 'username', 'photoURL'];

/** Whether a raw entry write can change the age entry (pure). */
function rawWriteMatters(before, after) {
  if (!before !== !after) return true;
  if (!before && !after) return false;
  return RELEVANT.some((k) => canonicalJson(before[k] === undefined ? null : before[k]) !== canonicalJson(after[k] === undefined ? null : after[k]));
}

/**
 * Every raw entry write of the current or settling month, or all time, reaches
 * the age projection here. Writes that change none of its inputs return before any
 * read; closed months are never projected.
 */
const leaderboardAgeOnEntryWrite = onDocumentWritten(
  { document: 'leaderboards/{periodKey}/entries/{uid}', retry: true, maxInstances: 10 },
  async (event) => {
    const { periodKey, uid } = event.params;
    if (!ageBoards().includes(periodKey)) return;
    const side = (s) => (s && s.exists ? s.data() : null);
    if (!rawWriteMatters(side(event.data && event.data.before), side(event.data && event.data.after))) return;
    try {
      await recomputeAthleteBoard(uid, periodKey);
    } catch (err) {
      logger.error('leaderboardAgeOnEntryWrite failed', { periodKey, uid, error: err });
      throw err;
    }
  },
);

/**
 * The daily age reconciliation for the live boards (pure control loop with
 * injected I/O, so its bounds are unit-tested). For each board it recomputes
 * every athlete whose age entry is missing, from another model version, out
 * of step with the raw entry, or whose silver may have changed today (raw
 * total above the threshold), and deletes age entries without a raw entry.
 */
async function runAgeReconciliation(deps, limits) {
  const L = Object.assign({ maxPerBoard: 5000 }, limits || {});
  const counts = { checked: 0, recomputed: 0, deleted: 0, failed: 0 };
  const failures = [];
  for (const p of deps.boards()) {
    const raw = await deps.listRawEntries(p, L.maxPerBoard);
    const ages = await deps.listAgeEntries(p, L.maxPerBoard);
    const ageByUid = new Map(ages.map((a) => [a.uid, a]));
    const rawUids = new Set();
    for (const r of raw) {
      rawUids.add(r.uid);
      counts.checked += 1;
      const a = ageByUid.get(r.uid);
      const threshold = p === ALL_TIME_PERIOD ? age.SILVER_ALL_TIME_UNITS : age.SILVER_MONTH_UNITS;
      const due = !a ||
        a.ageModelVersion !== age.AGE_MODEL_VERSION ||
        a.rawTotalPointsUnits !== r.totalPointsUnits ||
        (a.tieBreakDateKey || null) !== (r.tieBreakDateKey || null) ||
        (a.leaderboardFormulaVersion || null) !== (r.formulaVersion || null) ||
        r.totalPointsUnits > threshold;
      if (!due) continue;
      try {
        const res = await deps.recompute(r.uid, p);
        if (res === 'set') counts.recomputed += 1;
      } catch (err) {
        counts.failed += 1;
        if (failures.length < 20) failures.push({ periodKey: p, uid: r.uid, error: String(err && err.message) });
      }
    }
    for (const a of ages) {
      if (rawUids.has(a.uid)) continue;
      try {
        await deps.recompute(a.uid, p); // deletes: no raw entry
        counts.deleted += 1;
      } catch (err) {
        counts.failed += 1;
        if (failures.length < 20) failures.push({ periodKey: p, uid: a.uid, error: String(err && err.message) });
      }
    }
  }
  return { counts, failures };
}

async function listRawEntries(periodKey, limit) {
  const q = await db().collection('leaderboards').doc(periodKey).collection('entries')
    .where('totalPointsUnits', '>', 0).limit(limit).get();
  return q.docs.map((d) => Object.assign({}, d.data(), { uid: d.id })).filter((e) => isLeaderboardEligibleUid(e.uid));
}

async function listAgeEntries(periodKey, limit) {
  const q = await ageBoardRef(periodKey).collection('entries').limit(limit).get();
  return q.docs.map((d) => Object.assign({}, d.data(), { uid: d.id }));
}

/**
 * The daily age maintenance against Firestore: every board that is not closed
 * (the current Auckland month, the one still settling, and all time). An ordinary
 * async helper with no schedule of its own: leaderboardReconcileDaily
 * (firestore_store.js) calls it once a day after the raw maintenance.
 * Per-athlete failures are counted, logged and returned, never thrown.
 */
async function runDailyAgeMaintenance(nowMs) {
  const at = nowMs || Date.now();
  const { counts, failures } = await runAgeReconciliation({
    boards: () => ageBoards(at),
    listRawEntries,
    listAgeEntries,
    recompute: (uid, p) => recomputeAthleteBoard(uid, p, at),
  });
  logger.info('leaderboard age reconciliation', counts);
  if (failures.length) logger.warn('leaderboard age reconciliation failures', { failures });
  return { counts, failures };
}

// ── Published snapshots ─────────────────────────────────────────────────────
//
// One board publishes 10 documents: the website's raw and age top 20 for
// everyone, men and women, and the app's raw and age boards for men and women.
// It also updates the age board's two counts. Several callers can publish the
// same board at once: the hourly job, an opt-out, the cut-over and scripts.
//
// 1. Everything is read at ONE moment, in a read-only transaction. It takes no
//    locks, so it never holds up anyone's training.
// 2. One short transaction writes it all, or nothing:
//      * If a newer read has already been published, it writes nothing. A slow
//        publisher can never put back an older ranking.
//      * If the board's formula, its medals, its silver, or the choice of
//        anyone it would show has changed since the read, or one of their
//        accounts has been deleted, it starts again. A withdrawn athlete or
//        an old formula can never reappear.
// leaderboardPublication/{periodKey}.readTime is the moment last published.

const MAX_PUBLISH_ATTEMPTS = 5;

/** Page through the full server order; a sex's top 20 can lie below rank 20. */
async function rankedEntries(tx, query) {
  const entries = [];
  let last;
  for (;;) {
    let pageQuery = query.limit(300);
    if (last) pageQuery = pageQuery.startAfter(last);
    const page = await tx.get(pageQuery);
    entries.push(...page.docs.map(d => Object.assign({}, d.data(), { uid: d.id }))
      .filter(e => isLeaderboardEligibleUid(e.uid)));
    if (page.size < 300) break;
    last = page.docs[page.docs.length - 1];
  }
  return entries;
}

/** Only these fields of each user are read. Returns uid → data (or null). */
async function readFields(tx, collection, uids, fieldMask) {
  const out = new Map();
  for (let i = 0; i < uids.length; i += 300) {
    const refs = uids.slice(i, i + 300).map(uid => db().collection(collection).doc(uid));
    for (const snap of await tx.getAll(...refs, { fieldMask })) {
      out.set(snap.id, snap.exists ? snap.data() : null);
    }
  }
  return out;
}

/** What a publisher must not have missed: formula, medals and silver. */
function stateOf(board, medals, ageBoard) {
  const { ageModelVersion, silverUids } = ageBoard.exists ? ageBoard.data() : {};
  const current = ageModelVersion === age.AGE_MODEL_VERSION && Array.isArray(silverUids);
  return {
    formula: (board.exists && board.get(BOARD_FORMULA_FIELD)) || null,
    medals: medals.exists ? medals.get('categories') || null : null,
    silver: current ? [...silverUids].sort() : [],
  };
}

const stateRefs = (periodKey) => [
  boardRef(periodKey), db().collection(MEDALS_COLLECTION).doc(periodKey), ageBoardRef(periodKey),
];

/** Everything a board's snapshots are built from. [tx] must be read-only. */
async function readBoardSources(tx, periodKey) {
  const stateSnaps = await tx.getAll(...stateRefs(periodKey));
  const ages = ageBoardRef(periodKey).collection('entries')
    .where('ageModelVersion', '==', age.AGE_MODEL_VERSION);
  const [rawsAll, adjustedAll, incompleteAll] = await Promise.all([
    rankedEntries(tx, db().collection('leaderboards').doc(periodKey).collection('entries')
      .where('totalPointsUnits', '>', 0)
      .orderBy('totalPointsUnits', 'desc').orderBy('tieBreakDateKey').orderBy('uid')),
    rankedEntries(tx, ages.where('ageComplete', '==', true)
      .orderBy('adjustedTotalUnits', 'desc').orderBy('tieBreakDateKey').orderBy('uid')),
    tx.get(ages.where('ageComplete', '==', false).select()),
  ]);
  const incompleteUids = incompleteAll.docs.map(d => d.id).filter(isLeaderboardEligibleUid);
  const uids = [...new Set([...rawsAll, ...adjustedAll].map(e => e.uid).concat(incompleteUids))];
  const users = await readFields(tx, 'users', uids, ['sex', LEADERBOARD_VISIBLE_FIELD]);
  // Only the explicit profile choice is used. Unknown and "Yes." stay in All.
  const sexes = new Map([...users].map(([uid, u]) => [uid, sexFilterOf(u ? u.sex : null)]));
  // Opted-out athletes, and anyone whose account (users/{uid}) is gone, are
  // dropped BEFORE ranking, so everyone below moves up and every top 20 is
  // refilled from the next eligible athlete. A public profile that outlives
  // the account never shows anyone (CR05.b).
  const shows = (uid) => !!users.get(uid) && isLeaderboardVisible(users.get(uid));
  const raws = rawsAll.filter(e => shows(e.uid));
  const adjusted = adjustedAll.filter(e => shows(e.uid));
  const groups = SEX_FILTERS.map(sex => ({ sex,
    raw: selectSexEntries(raws, sexes, sex, feed.PUBLIC_MAX_ROWS),
    age: selectSexEntries(adjusted, sexes, sex, feed.PUBLIC_MAX_ROWS) }));
  const shownUids = [...new Set(groups.flatMap(g => [...g.raw, ...g.age].map(e => e.uid)))];
  return {
    periodKey,
    readTime: stateSnaps[0].readTime,
    state: stateOf(...stateSnaps),
    ageBoard: stateSnaps[2].exists ? stateSnaps[2].data() : {},
    raws,
    adjusted,
    sexes,
    groups,
    shownUids,
    profiles: await readFields(tx, 'users_public', shownUids, ['username']),
    counts: {
      rankedCount: adjusted.length,
      incompleteCount: incompleteUids.filter(shows).length,
    },
  };
}

/** Every document a board publishes, from [src] (pure): [{ key, ref, data }]. */
function buildSnapshots(src, generatedAt) {
  const { periodKey, raws, adjusted, sexes } = src;
  const period = periodKey === ALL_TIME_PERIOD ? 'all_time' : 'current';
  const completeUids = new Set(adjusted.map(e => e.uid));
  const out = [];
  for (const group of src.groups) {
    const all = group.sex === 'all';
    const common = { periodKey, publicProfiles: src.profiles, generatedAt,
      medalSnapshot: { categories: src.state.medals }, isEligible: isLeaderboardEligibleUid };
    const web = {
      raw: feed.buildPublicSnapshot({ ...common, rawEntries: group.raw, silverUids: new Set(src.state.silver) }),
      age: feed.buildPublicAgeSnapshot({ ...common, ageEntries: group.age, ageModelVersion: age.AGE_MODEL_VERSION,
        rankedCount: all ? src.counts.rankedCount
          : adjusted.filter(e => sexes.get(e.uid) === group.sex).length,
        incompleteCount: all ? src.counts.incompleteCount
          : raws.filter(e => sexes.get(e.uid) === group.sex && !completeUids.has(e.uid)).length }),
    };
    for (const view of ['raw', 'age']) {
      // The group is a board-level selector; no row-level sex/private fields.
      if (!all) web[view].sexFilter = group.sex;
      const key = feed.snapshotKeyFor(period, periodKey, view, group.sex);
      out.push({ key: `website ${key}`, sex: group.sex, view, ref: publicRef(key), data: web[view] });
      if (all) continue;
      // Existing signed-in board rules cover these derived root documents.
      // No indexes, profile permissions or raw entries are changed.
      const ref = db().collection(view === 'age' ? AGE_COLLECTION : 'leaderboards')
        .doc(`${periodKey}_${group.sex}`);
      out.push({ key: `app ${view} ${ref.id}`, ref,
        data: appSexBoard({ periodKey, sex: group.sex, view, entries: group[view], generatedAt,
          ageModelVersion: age.AGE_MODEL_VERSION }) });
    }
  }
  return out;
}

const readTogether = (periodKey) =>
  db().runTransaction((tx) => readBoardSources(tx, periodKey), { readOnly: true });

/** Whether [stored] is [data], apart from when it was generated. */
function sameSnapshot(stored, data) {
  return !!stored &&
    canonicalJson({ ...stored, generatedAt: null }) === canonicalJson({ ...data, generatedAt: null });
}

function isBefore(a, b) {
  return a.seconds !== b.seconds ? a.seconds < b.seconds : a.nanoseconds < b.nanoseconds;
}

/**
 * Writes [snapshots] and the counts together, or nothing (see above). Returns
 * { outcome: 'published' | 'superseded' | 'changed', changed: Set of keys }.
 */
async function commitSnapshots(src, snapshots) {
  return db().runTransaction(async (tx) => {
    const [last, ...stateSnaps] = await tx.getAll(publicationRef(src.periodKey), ...stateRefs(src.periodKey));
    const lastRead = last.exists ? last.get('readTime') : null;
    // A damaged time must not stop every later publish.
    const known = lastRead instanceof admin.firestore.Timestamp;
    if (known && !isBefore(lastRead, src.readTime)) return { outcome: 'superseded', changed: new Set() };
    if (canonicalJson(stateOf(...stateSnaps)) !== canonicalJson(src.state)) {
      return { outcome: 'changed', changed: new Set() };
    }
    // Everyone shown must still have an account and still be shown now.
    const users = await readFields(tx, 'users', src.shownUids, [LEADERBOARD_VISIBLE_FIELD]);
    const left = (uid) => !users.get(uid) || !isLeaderboardVisible(users.get(uid));
    if (src.shownUids.some(left)) {
      return { outcome: 'changed', changed: new Set() };
    }
    const stored = await tx.getAll(...snapshots.map(s => s.ref));
    const changed = new Set(snapshots
      .filter((s, i) => !sameSnapshot(stored[i].exists ? stored[i].data() : null, s.data))
      .map(s => s.key));
    for (const s of snapshots) tx.set(s.ref, s.data);
    tx.set(ageBoardRef(src.periodKey), { periodKey: src.periodKey,
      ageModelVersion: age.AGE_MODEL_VERSION, ...src.counts, countsUpdatedAt: serverTime() }, { merge: true });
    tx.set(publicationRef(src.periodKey), { periodKey: src.periodKey, readTime: src.readTime,
      [BOARD_FORMULA_FIELD]: src.state.formula, publishedAt: serverTime() });
    return { outcome: 'published', changed };
  });
}

/**
 * Publishes one board. When it returns, its snapshots reflect a read made
 * after this call began: this one, or (outcome 'superseded') a newer one.
 * `beforeCommit` lets a test make a competing change after the read.
 */
async function publishBoard(periodKey, nowMs, options) {
  const generatedAt = new Date(nowMs || Date.now()).toISOString();
  for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
    const src = await readTogether(periodKey);
    const snapshots = buildSnapshots(src, generatedAt);
    if (options && options.beforeCommit) await options.beforeCommit(attempt, periodKey);
    const { outcome, changed } = await commitSnapshots(src, snapshots);
    if (outcome === 'changed') continue;
    const results = src.groups.map(({ sex, raw, age: aged }) => {
      const of = (view) => snapshots.find(s => s.sex === sex && s.view === view);
      return { sex, rows: raw.length, changed: changed.has(of('raw').key),
        ageRows: aged.length, ageChanged: changed.has(of('age').key) };
    });
    return { periodKey, outcome, attempts: attempt, ...results[0], groups: results.slice(1) };
  }
  throw new Error(`${periodKey} kept changing while it was being published`);
}

/**
 * What is wrong with a board's stored snapshots and counts, compared with the
 * board at this moment. Read-only. Empty means that the website's origin and
 * the app's boards match it exactly. It says nothing about copies still held
 * by a phone, a browser, Cloudflare or a running function (PUBLIC_FEED.md).
 */
async function checkPublished(periodKey, nowMs) {
  const now = nowMs || Date.now();
  return db().runTransaction(async (tx) => {
    const src = await readBoardSources(tx, periodKey);
    const snapshots = buildSnapshots(src, new Date(now).toISOString());
    const [last, ...stored] = await tx.getAll(publicationRef(periodKey), ...snapshots.map(s => s.ref));
    const problems = [];
    if (!last.exists) problems.push('has never been published by this release');
    else if ((last.get(BOARD_FORMULA_FIELD) || null) !== src.state.formula) {
      problems.push('was last published before its formula changed');
    }
    snapshots.forEach((s, i) => {
      const have = stored[i].exists ? stored[i].data() : null;
      if (!have) problems.push(`${s.key} is missing`);
      else if (!sameSnapshot(have, s.data)) problems.push(`${s.key} does not match the board`);
      else if (!(now - Date.parse(have.generatedAt) <= MAX_SNAPSHOT_AGE_MS)) problems.push(`${s.key} is too old to be served`);
    });
    for (const [field, want] of Object.entries(src.counts)) {
      if (src.ageBoard[field] !== want) {
        problems.push(`${field} is ${src.ageBoard[field]}, but the board has ${want}`);
      }
    }
    return problems;
  }, { readOnly: true });
}

/**
 * Deletes the leftover snapshots of [periodKeys], which must be months that
 * are over. Nothing reads them then (the app and website refuse them after 150
 * minutes), but they still name the athletes who were in the top 20. Called
 * when someone leaves those months. The results themselves are in the entries,
 * which this does not touch.
 *
 * Nothing publishes such a month again, so a publisher that is still running
 * from before could put them back for good. The same commit therefore counts
 * as the last publish, and anything read before it is superseded.
 */
async function deleteSnapshots(periodKeys) {
  for (const periodKey of periodKeys) {
    const keys = SEX_FILTERS.flatMap(sex =>
      ['raw', 'age'].map(view => feed.snapshotKeyFor('current', periodKey, view, sex)));
    const batch = db().batch();
    for (const key of keys) batch.delete(publicRef(key));
    for (const sex of SEX_FILTERS.filter(s => s !== 'all')) {
      batch.delete(db().collection('leaderboards').doc(`${periodKey}_${sex}`));
      batch.delete(db().collection(AGE_COLLECTION).doc(`${periodKey}_${sex}`));
    }
    batch.set(publicationRef(periodKey), { periodKey, readTime: serverTime(), deletedAt: serverTime() });
    await batch.commit();
  }
}

// ── Public website feed ─────────────────────────────────────────────────────

/**
 * Both live boards (current Auckland month — rollover included — and all time).
 * If one fails, the other is still published before this throws. Someone who
 * has just left must not stay on a board that could have been updated.
 */
async function publishAll(nowMs, options) {
  const out = [];
  const failures = [];
  for (const p of liveBoards(nowMs)) {
    try {
      out.push(await publishBoard(p, nowMs, options));
    } catch (err) {
      failures.push(`${p}: ${(err && err.message) || err}`);
    }
  }
  if (failures.length) throw new Error(`leaderboard publish failed for ${failures.join('; ')}`);
  return out;
}

/**
 * What the hourly job does after publishing. firestore_store.js sets it. That
 * module loads this one, so this one must never load it. index.js loads both.
 */
const hourly = { finishWithdrawals: null };

const leaderboardPublicPublisher = onSchedule(
  { schedule: '0 * * * *', timeZone: TZ, retryCount: 0, timeoutSeconds: 15,
    minInstances: 0, maxInstances: 1, memory: '256MiB', cpu: 'gcf_gen1', concurrency: 1 },
  async () => {
    // Publish first. This function has only 15 seconds, and the clean-up below
    // must never use them up.
    let failure = null;
    try {
      const res = await publishAll(Date.now());
      logger.debug('leaderboard public snapshots', { res });
    } catch (err) {
      failure = err;
    }
    // Someone's removal may have stopped part-way. Finish it within the hour.
    try {
      if (!hourly.finishWithdrawals) throw new Error('the hourly clean-up is not connected');
      await hourly.finishWithdrawals();
    } catch (err) {
      logger.error('unfinished withdrawals could not be checked', { error: err });
    }
    if (failure) throw failure;
  },
);

/** A snapshot older than this is not served (the publisher has stopped). */
// An hourly snapshot has grace for a delayed cycle; never serve it indefinitely.
const MAX_SNAPSHOT_AGE_MS = 150 * 60 * 1000;
// In-memory reuse of a snapshot read. Ten minutes, not an hour: an athlete
// who opts out is withdrawn and republished at once (firestore_store.js
// withdrawUser), and a long instance cache would keep serving the old
// snapshot regardless. A miss is ONE document read.
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map(); // key -> { atMs, body }

function sendJson(res, status, body, cacheControl, head) {
  res.status(status);
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', cacheControl);
  res.set('Referrer-Policy', 'no-referrer');
  if (head) res.end();
  else res.send(JSON.stringify(body));
}

/** The public request handler (exported for tests). */
async function handlePublicRequest(req, res, deps) {
  const d = deps || {};
  const nowMs = d.nowMs ? d.nowMs() : Date.now();
  const url = String(req.originalUrl || req.url || '');
  const qi = url.indexOf('?');
  const parsed = feed.parsePublicRequest(req.method, qi >= 0 ? url.slice(qi + 1) : '');
  const head = req.method === 'HEAD';
  if (parsed.error) {
    if (parsed.status === 405) res.set('Allow', 'GET, HEAD');
    return sendJson(res, parsed.status, { error: parsed.error }, 'no-store', head);
  }
  const periodKey = feed.snapshotKeyFor(parsed.period, today(nowMs).monthKey);
  const key = feed.snapshotKeyFor(parsed.period, today(nowMs).monthKey, parsed.view || 'raw', parsed.sex || 'all');
  const unavailable = () => sendJson(res, 503, { error: 'leaderboard-unavailable' }, 'no-store', head);
  if (!key) return unavailable();
  let body = null;
  const hit = cache.get(key);
  if (hit && nowMs - hit.atMs < CACHE_MS && nowMs - Date.parse(hit.body.generatedAt) <= MAX_SNAPSHOT_AGE_MS) {
    body = hit.body;
  } else {
    try {
      const stored = d.readSnapshot ? await d.readSnapshot(key) : (await publicRef(key).get()).data();
      body = parsed.view === 'age' ? feed.sanitizeAgeSnapshot(stored, periodKey, age.AGE_MODEL_VERSION)
        : feed.sanitizeSnapshot(stored, periodKey);
      if (body && (parsed.sex || 'all') !== 'all') {
        if (stored.sexFilter !== parsed.sex) body = null;
        else body.sexFilter = parsed.sex;
      }
      if (body && nowMs - Date.parse(body.generatedAt) > MAX_SNAPSHOT_AGE_MS) body = null;
    } catch (err) {
      logger.warn('publicLeaderboard read failed', { key, error: String(err && err.message) });
      body = null;
    }
    if (body) cache.set(key, { atMs: nowMs, body });
  }
  // Check freshness on cache hits too: a long cache cannot extend validity.
  if (!body || nowMs - Date.parse(body.generatedAt) > MAX_SNAPSHOT_AGE_MS) return unavailable();
  return sendJson(res, 200, body, 'public, max-age=3600, s-maxage=3600', head);
}

const publicLeaderboard = onRequest(
  { region: 'us-central1', invoker: 'public', minInstances: 0, maxInstances: 1,
    concurrency: 1, cpu: 'gcf_gen1', memory: '256MiB', timeoutSeconds: 5 },
  (req, res) => handlePublicRequest(req, res).catch(() => {
    if (!res.headersSent) sendJson(res, 503, { error: 'leaderboard-unavailable' }, 'no-store', req.method === 'HEAD');
  }),
);

module.exports = {
  AGE_COLLECTION,
  PUBLIC_COLLECTION,
  ageEntryDoc,
  keepHeldAgeResult,
  todayKeyOf,
  rawWriteMatters,
  recomputeAthleteBoard,
  refreshAthleteAge,
  runAgeReconciliation,
  publishBoard,
  publishAll,
  checkPublished,
  deleteSnapshots,
  publicationRef,
  handlePublicRequest,
  leaderboardAgeOnEntryWrite,
  runDailyAgeMaintenance,
  hourly,
  leaderboardPublicPublisher,
  publicLeaderboard,
  liveBoards,
  ageBoards,
  asOfKey,
  ageBoardRef,
  ageEntryRef,
  publicRef,
};
