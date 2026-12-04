// The closer: finalises each month ONCE, from the database exactly as it was
// committed before its deadlines (closing.js explains the rule and the
// records). It replaces every incremental path into a closed month.
//
// ── The phases of month M ───────────────────────────────────────────────────
//   live        until E(M)                   incremental writers
//   settling    E ≤ t < C                    incremental writers (provisional)
//   closing     C until the closer finishes  nothing but privacy removals. The
//                                            board stays as it was at C.
//   final       after the closer             privacy, a return re-derived from
//                                            the records, and named repairs
//   unprovable  the capture could not be     privacy only. Existing results
//               completed within its window  stay, marked unresolved, and the
//                                            owner decides (OD2). Never guessed.
//
// ── Progress: leaderboardClosing/{M} (server-only) ──────────────────────────
//   status       capturing-end | capturing-close | captured | final | unprovable
//   generation, formulaVersion   the active release when M's capture began.
//                Approvals refuse from E until M is final or unprovable, so
//                this is the release that owns M, including a switch that was
//                interrupted.
//   end          { readTime, cursor, pages, hidden, digest, complete }
//   close        { readTime, cursor, pages, users, athletes, digest, complete }
//   lease        { holder, untilMs }: one closer works at a time
//   unprovable   { reason, atMs }
//   final        { atMs, recordsDigest, entries, interrupted }
//   leaderboardClosing/{M}/pages/{end|close}-{n}   the completion manifest:
//                each page's athletes and record digests, chained into
//                end.digest and close.digest.
//
// ── Step 1: capture (time-critical, resumable) ──────────────────────────────
// Read time is kept to the microsecond for one hour (Firestore; PITR keeps
// whole minutes only, so it can never prove a microsecond boundary). So:
//   * E capture, from E: every account, at E − 1 µs. Who was hidden is saved.
//   * C capture, from C: every account, its workouts dated in M and the
//     weigh-ins they are scored at, at C − 1 µs. One record per athlete.
// Each page is read in one read-only transaction at the pinned read time, and
// written in ONE transaction with the cursor, which proves positive authority
// (R1), the same generation, the lease, and that the cursor has not moved. A
// page saved twice must be identical: a record is create-only, and one that
// differs refuses the month. A capture that cannot finish within its window,
// or whose read time has gone, makes the month unprovable and raises an error
// in the logs. It never reads a later time instead.
//
// ── Step 2: finalise (not time-critical, atomic) ────────────────────────────
// ONE transaction re-reads the manifest, every record (each checked against
// its digest), every athlete's account, choice, month-end evidence, public
// identity and saved copy, and the whole board, and replaces together:
//   * the month's entries, age entries, silver and counts, and medals;
//   * the copies kept for anyone hidden now (archive.js), so that a return
//     gets the final result back;
//   * leaderboards/{M}.final, the stamp, and the manifest's status.
// A switch that was interrupted by C is switched by this same transaction,
// with its marker, so nobody ever sees a half-switched board. If it would need
// more than MAX_WRITES writes, nothing is written and the month stays closing,
// with an error in the logs: it then needs a new design, never a partial one.
//
// Someone takes part in M only if their uid is eligible, their account exists
// now and is the one that existed at C, they are shown now, and they were not
// hidden at E. Privacy always wins, at every step. An orphan (an entry whose
// account is gone now and was gone at C) is left exactly as it is and
// reported, as the archive leaves one: nobody can tell whether it was deleted.

'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');
const logger = require('firebase-functions/logger');
const { onSchedule } = require('firebase-functions/v2/scheduler');

const guard = require('./board_formula');
const closing = require('./closing');
const age = require('./age');
const { CATEGORY_KEYS, allocateMedals, medalSnapshot } = require('./medals');
const { LEADERBOARD_VISIBLE_FIELD, isLeaderboardEligibleUid, shownNow } = require('./eligibility');
const { canonicalJson } = require('../showcase/store');
const { BODYWEIGHT_TZ, pickBodyweightAsOf, weightEntryOfDoc } = require('../showcase/bodyweight');

const COLLECTION = 'leaderboardClosing';
const PAGE_SIZE = 100;
/** How long Firestore keeps microsecond read times. */
const READ_WINDOW_MS = 60 * 60 * 1000;
/** A capture stops this long before its read time can go. */
const SAFETY_MS = 5 * 60 * 1000;
const LEASE_MS = 3 * 60 * 1000;
/** Kept well inside one Firestore commit, as in cutover.js. */
const MAX_WRITES = 450;
const READ_CONCURRENCY = 10;

/** The page size in use. Only tests make it smaller. */
const limits = { pageSize: PAGE_SIZE };

const Status = Object.freeze({
  CAPTURING_END: 'capturing-end',
  CAPTURING_CLOSE: 'capturing-close',
  CAPTURED: 'captured',
  FINAL: 'final',
  UNPROVABLE: 'unprovable',
});
const terminal = (status) => status === Status.FINAL || status === Status.UNPROVABLE;

/**
 * The deadlines and the clock read-time windows are measured on. Production
 * uses the real ones. Emulator specs map a modelled month onto real instants,
 * because a read time is real time.
 */
const timing = {
  endOf: (periodKey) => guard.endTimeOf(periodKey),
  closeOf: (periodKey) => guard.closingTimeOf(periodKey),
  now: () => Date.now(),
};

/** Reads at a pinned time. Only tests replace it (for example, a read time that has gone). */
const io = {
  readAt: (readTime, fn) => db().runTransaction(fn, { readOnly: true, readTime }),
};

function db() {
  return admin.firestore();
}
function docRef(periodKey) {
  return db().collection(COLLECTION).doc(periodKey);
}
function pageRef(periodKey, phase, n) {
  return docRef(periodKey).collection('pages').doc(`${phase}-${String(n).padStart(5, '0')}`);
}
function serverTime() {
  return admin.firestore.FieldValue.serverTimestamp();
}
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const dataOf = (snap) => (snap && snap.exists ? snap.data() : null);

/** Runs [fn] over [items] with at most READ_CONCURRENCY at once. */
async function inBatches(items, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += READ_CONCURRENCY) {
    out.push(...(await Promise.all(items.slice(i, i + READ_CONCURRENCY).map(fn))));
  }
  return out;
}

// ── Starting, the lease and refusing ────────────────────────────────────────

/**
 * Creates M's progress document, once, for the active release. Returns its
 * data, or { refused } when this release may not close months.
 */
async function start(periodKey) {
  return db().runTransaction(async (tx) => {
    const scoring = await guard.readScoring(tx);
    const snap = await tx.get(docRef(periodKey));
    if (scoring.role !== guard.Role.ACTIVE) return { refused: guard.whyNotScoring(scoring) };
    const legacy = require('./observed_legacy');
    if (periodKey <= legacy.LAST && (await tx.get(legacy.receiptRef())).exists) {
      return { refused: 'the bound observed legacy month has no retrospective capture' };
    }
    if (snap.exists) return owns(scoring, snap.data()) ? snap.data() : { refused: 'another generation owns this capture' };
    const endAt = timing.endOf(periodKey);
    const late = timing.now() >= endAt + READ_WINDOW_MS - SAFETY_MS;
    const doc = {
      periodKey,
      schema: 1,
      generation: scoring.authority.generation,
      formulaVersion: scoring.authority.formulaVersion,
      status: late ? Status.UNPROVABLE : Status.CAPTURING_END,
      end: { readTime: closing.justBefore(endAt), cursor: null, pages: 0, hidden: 0, digest: '', complete: false },
      close: {
        readTime: closing.justBefore(timing.closeOf(periodKey)),
        cursor: null, pages: 0, users: 0, athletes: 0, digest: '', complete: false,
      },
      lease: null,
      unprovable: late ? { reason: 'the closer started after the month-end read time had gone', atMs: timing.now() } : null,
      final: null,
      createdAt: serverTime(),
      updatedAt: serverTime(),
    };
    tx.create(docRef(periodKey), doc);
    if (late) logger.error('leaderboard closing is unprovable', { periodKey, reason: doc.unprovable.reason });
    return doc;
  });
}

function owns(scoring, doc) {
  return !!doc && scoring.role === guard.Role.ACTIVE && scoring.authority.generation === doc.generation &&
    scoring.authority.formulaVersion === doc.formulaVersion;
}

function capturePhase(doc) {
  if (doc.status === Status.CAPTURING_END) return 'end';
  if (doc.status === Status.CAPTURING_CLOSE) return 'close';
  return null;
}

function samePage(now, observed, phase) {
  return observed && phase && capturePhase(now) === phase && capturePhase(observed) === phase &&
    now.generation === observed.generation && now.formulaVersion === observed.formulaVersion &&
    !now[phase].complete && canonicalJson(now[phase]) === canonicalJson(observed[phase]);
}

function heldBy(doc, holder) {
  return doc.lease && doc.lease.holder === holder && doc.lease.untilMs > timing.now();
}

async function acquireLease(periodKey, holder, observed) {
  return db().runTransaction(async (tx) => {
    const scoring = await guard.readScoring(tx);
    const doc = dataOf(await tx.get(docRef(periodKey)));
    if (!owns(scoring, doc) || !samePage(doc, observed || doc, capturePhase(doc))) return false;
    const now = timing.now();
    if (doc.lease && doc.lease.holder !== holder && doc.lease.untilMs > now) return false;
    tx.update(docRef(periodKey), { lease: { holder, untilMs: now + LEASE_MS }, updatedAt: serverTime() });
    return true;
  });
}

/** A delayed failure belongs to one unfinished page, under its current lease. */
async function markUnprovable(periodKey, reason, observed, phase, holder) {
  const done = await db().runTransaction(async (tx) => {
    const scoring = await guard.readScoring(tx);
    const doc = dataOf(await tx.get(docRef(periodKey)));
    if (!owns(scoring, doc) || !samePage(doc, observed, phase) || !heldBy(doc, holder)) return false;
    tx.update(docRef(periodKey), {
      status: Status.UNPROVABLE, unprovable: { reason, atMs: timing.now() }, lease: null, updatedAt: serverTime(),
    });
    return true;
  });
  if (done) logger.error('leaderboard closing is unprovable', { periodKey, reason });
  return done;
}

/**
 * Why approving a formula now would change who owns a month that is still
 * closing, or null (read through [tx]). Called by cutover.approve().
 */
async function whyMayNotApprove(tx, nowMs) {
  const periodKey = guard.previousMonthKey(guard.currentMonthKey(nowMs));
  const doc = dataOf(await tx.get(docRef(periodKey)));
  if (doc && doc.status === Status.UNPROVABLE) {
    return `${periodKey} could not be proved, so it is unresolved. The owner decides first (OD2)`;
  }
  if (doc) return doc.status === Status.FINAL ? null : `${periodKey} is still closing (${doc.status})`;
  if (nowMs < guard.closingTimeOf(periodKey) + READ_WINDOW_MS) return `${periodKey} has not been closed yet`;
  // After the closer's first month, every month must have been closed.
  const anyClosed = !(await tx.get(db().collection(COLLECTION).limit(1))).empty;
  return anyClosed ? `${periodKey} was never closed. See ROLLOUT.md, Recovery` : null;
}

/** Whether a read failed because its read time has gone (or never existed). */
function isReadTimeGone(err) {
  const text = String((err && err.message) || err);
  return (err && (err.code === 9 || err.code === 3 || err.code === 11)) &&
    /read.?time|too old|in the past|future|out of range|version/i.test(text);
}

// ── Step 1: capture ─────────────────────────────────────────────────────────

/** The users page after [cursor], at the transaction's read time. */
function usersPage(tx, cursor, fields) {
  let q = db().collection('users').orderBy(admin.firestore.FieldPath.documentId()).limit(limits.pageSize);
  if (cursor) q = q.startAfter(cursor);
  return tx.get(q.select(...fields));
}

/** Reads one page of the month-end capture (pure read). */
async function readEndPage(doc) {
  return io.readAt(doc.end.readTime, async (tx) => {
    const page = await usersPage(tx, doc.end.cursor, [LEADERBOARD_VISIBLE_FIELD]);
    return {
      scanned: page.docs.map((d) => d.id),
      hidden: page.docs.filter((d) => d.get(LEADERBOARD_VISIBLE_FIELD) === false)
        .map((d) => ({ uid: d.id, accountCreated: closing.stamp(d.createTime) })),
      last: page.docs.length ? page.docs[page.docs.length - 1].id : null,
      full: page.size === limits.pageSize,
    };
  });
}

/** Everything one athlete's record needs, read through [tx] at C − 1 µs. */
async function readAthleteAtClose(tx, periodKey, userDoc, owner, readTime) {
  const uid = userDoc.id;
  const dates = closing.datesOf(periodKey);
  const id = admin.firestore.FieldPath.documentId();
  const workouts = await tx.get(db().collection('users').doc(uid).collection('workouts')
    .where(id, '>=', dates[0]).where(id, '<=', dates[dates.length - 1]));
  const rows = workouts.docs.filter((d) => closing.DATE_KEY_RE.test(d.id))
    .map((d) => ({ id: d.id, data: d.data(), updateTime: d.updateTime }));
  if (!rows.length) return null;
  const { bodyweightQuery } = require('../showcase/firestore_store');
  const bodyweights = {};
  const weighIns = [];
  for (const w of rows) {
    // Exactly the bounded lookup every live update makes for this date.
    const q = await tx.get(bodyweightQuery(uid, w.id));
    for (const d of q.docs) weighIns.push({ id: d.id, updateTime: d.updateTime });
    bodyweights[w.id] = pickBodyweightAsOf(q.docs.map(weightEntryOfDoc), w.id, BODYWEIGHT_TZ) || null;
  }
  return closing.buildRecord({
    uid,
    periodKey,
    formulaVersion: owner.formulaVersion,
    generation: owner.generation,
    readTime,
    user: { sex: userDoc.get('sex'), dob: userDoc.get('dob'), createTime: userDoc.createTime },
    workouts: rows,
    bodyweights,
    weighIns,
  });
}

/** Reads one page of the closing capture. */
async function readClosePage(doc) {
  const owner = { generation: doc.generation, formulaVersion: doc.formulaVersion };
  return io.readAt(doc.close.readTime, async (tx) => {
    const page = await usersPage(tx, doc.close.cursor, ['sex', 'dob']);
    const eligible = page.docs.filter((d) => isLeaderboardEligibleUid(d.id));
    const records = (await inBatches(eligible, (u) =>
      readAthleteAtClose(tx, doc.periodKey, u, owner, doc.close.readTime))).filter(Boolean);
    return {
      scanned: page.docs.map((d) => d.id),
      records,
      last: page.docs.length ? page.docs[page.docs.length - 1].id : null,
      full: page.size === limits.pageSize,
    };
  });
}

/**
 * Captures ONE page of [phase] ('end' or 'close') for [holder], and saves it
 * with the cursor. Returns { saved, complete } or { stopped: why }.
 */
async function capturePage(periodKey, phase, holder) {
  const doc = dataOf(await docRef(periodKey).get());
  if (!doc || terminal(doc.status)) return { stopped: doc ? doc.status : 'not started' };
  const part = doc[phase];
  if (part.complete) return { saved: false, complete: true };
  const stopCapture = async (reason) => ({
    stopped: await markUnprovable(periodKey, reason, doc, phase, holder) ? Status.UNPROVABLE : 'capture moved on',
  });
  const instant = phase === 'end' ? timing.endOf(periodKey) : timing.closeOf(periodKey);
  if (timing.now() < instant) return { stopped: `waiting for the ${phase === 'end' ? 'month end' : 'deadline'}` };
  if (timing.now() >= instant + READ_WINDOW_MS - SAFETY_MS) {
    return stopCapture(`the ${phase} capture did not finish within its read-time window`);
  }
  let read;
  try {
    read = phase === 'end' ? await readEndPage(doc) : await readClosePage(doc);
  } catch (err) {
    if (!isReadTimeGone(err)) throw err;
    return stopCapture(`the ${phase} read time is no longer available: ${err.message}`);
  }
  return db().runTransaction(async (tx) => {
    const scoring = await guard.readScoring(tx);
    const now = dataOf(await tx.get(docRef(periodKey)));
    if (!owns(scoring, now)) {
      logger.error('leaderboard closing: this release may not close the month', {
        periodKey, why: guard.whyNotScoring(scoring) || 'the authority changed since the capture began',
      });
      return { stopped: 'not the owning release' };
    }
    if (terminal(now.status)) return { stopped: now.status };
    if (!heldBy(now, holder)) return { stopped: 'the lease was taken' };
    if (!samePage(now, doc, phase)) return { stopped: 'another closer saved this page' };

    const n = now[phase].pages + 1;
    // The pinned snapshot may predate an erasure. The live account read is
    // part of the page write, so erasure/recreation cannot race a private copy.
    const candidates = phase === 'end' ? read.hidden : read.records;
    const users = await getAllChunked(tx, candidates.map((r) => db().collection('users').doc(r.uid)),
      { fieldMask: [LEADERBOARD_VISIBLE_FIELD] });
    const continuing = candidates.filter((r, i) =>
      users[i].exists && closing.stamp(users[i].createTime) === r.accountCreated);
    const refs = continuing.map((r) => phase === 'end'
      ? closing.monthEndRef(r.uid, periodKey) : closing.closingRef(r.uid, periodKey));
    const existing = await getAllChunked(tx, refs);
    const wanted = continuing.map((r) => phase === 'end'
      ? { periodKey, visible: false, readTime: closing.stamp(part.readTime), source: 'snapshot', accountCreated: r.accountCreated }
      : r);
    for (let i = 0; i < wanted.length; i++) {
      const have = dataOf(existing[i]);
      if (have && (phase === 'end' ? canonicalJson(have) !== canonicalJson(wanted[i]) : have.digest !== wanted[i].digest)) {
        return { refuse: 'two captures of the same athlete disagree' };
      }
    }
    wanted.forEach((r, i) => {
      if (!existing[i].exists) tx.create(refs[i], phase === 'end' ? r : { ...r, createdAt: serverTime() });
    });
    // Keep evidence of the original incarnation even for a verified erasure.
    // The manifest contains no DOB, weights or recoverable copy of the record.
    const digests = Object.fromEntries(candidates.map((r) => [r.uid, phase === 'end' ? 'hidden' : r.digest]));
    const accounts = Object.fromEntries(candidates.map((r) => [r.uid, sha(r.uid + '|' + r.accountCreated)]));
    const pageDoc = { phase, n, after: part.cursor, last: read.last, scanned: read.scanned.length, digests, accounts };
    const pageDigest = sha(canonicalJson(pageDoc));
    tx.create(pageRef(periodKey, phase, n), pageDoc);
    const complete = !read.full;
    const update = {
      [`${phase}.cursor`]: read.last || part.cursor,
      [`${phase}.pages`]: n,
      [`${phase}.digest`]: sha(`${part.digest}|${pageDigest}`),
      [`${phase}.complete`]: complete,
      lease: { holder, untilMs: timing.now() + LEASE_MS },
      updatedAt: serverTime(),
    };
    if (phase === 'end') update['end.hidden'] = part.hidden + read.hidden.length;
    else {
      update['close.users'] = part.users + read.scanned.length;
      update['close.athletes'] = part.athletes + read.records.length;
    }
    if (complete) update.status = phase === 'end' ? Status.CAPTURING_CLOSE : Status.CAPTURED;
    tx.update(docRef(periodKey), update);
    return { saved: true, complete };
  }).then(async (r) => {
    if (r.refuse) {
      return stopCapture(r.refuse);
    }
    return r;
  });
}

// ── Step 2: finalise ────────────────────────────────────────────────────────

/** The RE Points version a formula names, such as 5 in lb2-agg2-re5-e1rm2 (pure). */
function rePointsVersionOf(formulaVersion) {
  const m = /-re(\d+)-/.exec(String(formulaVersion));
  return m ? Number(m[1]) : null;
}

const withoutStamp = (doc) => {
  if (!doc) return null;
  const copy = Object.assign({}, doc);
  delete copy.updatedAt;
  return copy;
};
const sameDoc = (a, b) => canonicalJson(withoutStamp(a)) === canonicalJson(withoutStamp(b));

/** The last date of [periodKey], the date ages are taken on (pure). */
function lastDateOf(periodKey) {
  const dates = closing.datesOf(periodKey);
  return dates[dates.length - 1];
}

/**
 * The final board (pure). Each athlete:
 *   { uid, record, account: { exists, visible, createdStamp }, hiddenAtE,
 *     profile, saved }   (saved: their archivedEntries.boards, or null)
 * Returns what to write: entries, age entries, silver and counts, medals,
 * and the saved copies of anyone hidden now.
 */
function planFinal(periodKey, input) {
  const { athletes, entries, ages, owner } = input;
  const asOf = lastDateOf(periodKey);
  const next = new Map();
  const nextAge = new Map();
  const saved = new Map(); // uid → the month's copy, or null to remove it
  const none = {};
  const derive = (a) => {
    const entry = closing.entryFromRecord(a.uid, periodKey, a.record, a.profile);
    if (!entry) return null;
    const result = age.adjustMonth(Object.assign({ periodKey }, entry), closing.eligibleDays(a.record), a.record.dob, asOf);
    const silver = age.silverEligible(a.record.dob, asOf, periodKey, entry.totalPointsUnits);
    return { entry, age: require('./age_firestore').ageEntryDoc(a.uid, periodKey, entry, result, silver), silver };
  };
  for (const a of athletes) {
    // An orphan: listed, but with no account now and none at noon. Nobody can
    // tell whether it was deleted, so it is left exactly as it is, as the
    // archive leaves one (archive_baseline.js), and reported.
    if (!a.erased && !a.record && !a.account.exists && (entries.has(a.uid) || ages.has(a.uid))) {
      const raw = entries.get(a.uid);
      const adjusted = ages.get(a.uid);
      if ((raw && raw.formulaVersion !== owner.formulaVersion) ||
          (adjusted && adjusted.leaderboardFormulaVersion !== owner.formulaVersion)) {
        throw Object.assign(new Error(`incompatible orphan ${a.uid} in ${periodKey}; resolve before finalising`), { refused: true });
      }
      if (entries.has(a.uid)) next.set(a.uid, entries.get(a.uid));
      if (ages.has(a.uid)) nextAge.set(a.uid, ages.get(a.uid));
      none.orphan = (none.orphan || 0) + 1;
      continue;
    }
    const sameAccount = !!a.record && a.account.exists && a.account.createdStamp === a.record.accountCreated;
    // Taking part: everything at once, and privacy first.
    const eligible = isLeaderboardEligibleUid(a.uid) && sameAccount && !a.hiddenAtE;
    const result = eligible ? derive(a) : null;
    if (eligible && a.account.visible && result) {
      next.set(a.uid, result.entry);
      nextAge.set(a.uid, result.age);
    } else {
      const why = !isLeaderboardEligibleUid(a.uid) ? 'excluded' : !a.record ? 'no-record'
        : !sameAccount ? 'no-account' : a.hiddenAtE ? 'hidden-at-end' : !a.account.visible ? 'hidden' : 'no-score';
      none[why] = (none[why] || 0) + 1;
    }
    // Hidden now: what a return gets back (archive.restoreArchivedEntries).
    if (a.saved && a.saved[periodKey] !== undefined) {
      saved.set(a.uid, eligible && !a.account.visible && result
        ? { entry: result.entry, age: result.age, silver: result.silver, accountCreated: a.record.accountCreated } : null);
    } else if (eligible && a.account.exists && !a.account.visible && result) {
      saved.set(a.uid, { entry: result.entry, age: result.age, silver: result.silver, accountCreated: a.record.accountCreated });
    }
  }
  const changed = [...next].filter(([uid, e]) => !sameDoc(e, entries.get(uid))).map(([uid]) => uid);
  const removed = [...entries.keys()].filter((uid) => !next.has(uid));
  const ageChanged = [...nextAge].filter(([uid, e]) => !sameDoc(e, ages.get(uid))).map(([uid]) => uid);
  const ageRemoved = [...ages.keys()].filter((uid) => !nextAge.has(uid));
  const savedChanged = [...saved].filter(([uid, copy]) => {
    const have = input.athletes.find((a) => a.uid === uid).saved;
    return !sameDoc(copy, have ? have[periodKey] || null : null);
  }).map(([uid]) => uid);

  const list = [...next.values()];
  const medals = medalSnapshot(
    periodKey,
    allocateMedals(Object.fromEntries(CATEGORY_KEYS.map((k) => [k, list])), { allTime: false }),
    { formulaVersion: owner.formulaVersion, rePointsFormulaVersion: rePointsVersionOf(owner.formulaVersion), prev: input.medals && input.medals.rePointsFormulaVersion === rePointsVersionOf(owner.formulaVersion) ? input.medals : null },
  );
  const silverUids = [...nextAge.values()].filter((e) => e.silverEligible).map((e) => e.uid).sort();
  const rankedCount = [...nextAge.values()].filter((e) => e.ageComplete).length;
  const storedAge = input.ageBoard || {};
  const ageBoardChanged = ageChanged.length > 0 || ageRemoved.length > 0 ||
    canonicalJson(silverUids) !== canonicalJson([...(storedAge.silverUids || [])].sort()) ||
    storedAge.ageModelVersion !== age.AGE_MODEL_VERSION ||
    storedAge.rankedCount !== rankedCount || storedAge.incompleteCount !== nextAge.size - rankedCount;
  return {
    periodKey,
    next,
    nextAge,
    none,
    changed,
    removed,
    ageChanged,
    ageRemoved,
    ageBoard: ageBoardChanged ? { silverUids, rankedCount, incompleteCount: nextAge.size - rankedCount } : null,
    medals,
    saved,
    savedChanged,
    writes: changed.length + removed.length + ageChanged.length + ageRemoved.length + savedChanged.length +
      (medals ? 1 : 0) + (ageBoardChanged ? 1 : 0),
  };
}

/** The chain of [pages] (in order), as capturePage built it (pure). */
function chainOf(pages) {
  let digest = '';
  for (const p of pages) digest = sha(`${digest}|${sha(canonicalJson(p))}`);
  return digest;
}

async function getAllChunked(tx, refs, options) {
  const out = [];
  for (let i = 0; i < refs.length; i += 300) {
    const part = refs.slice(i, i + 300);
    if (part.length) out.push(...(options ? await tx.getAll(...part, options) : await tx.getAll(...part)));
  }
  return out;
}

/**
 * Finalises [periodKey] from its records, in ONE transaction (see the top).
 * With [repair] (owner-run, archive_baseline.js) it does it again for a month
 * that is final, from the same records and everyone's CURRENT choice: it can
 * never put back anything saved after C, or take away an earned result.
 *
 * Returns { applied, writes, ... } or throws an error with `refused` set.
 */
async function finalise(periodKey, options) {
  const { repair, dryRun, beforeCommit } = Object.assign({ repair: false, dryRun: false }, options);
  const result = await db().runTransaction(async (tx) => {
    const scoring = await guard.readScoring(tx);
    // A dry run only reads: any release with a positive history may compare.
    if (scoring.role !== guard.Role.ACTIVE && !(dryRun && scoring.history.positive)) {
      return { refused: guard.whyNotScoring(scoring) || 'this release is not active' };
    }
    const legacy = require('./observed_legacy');
    if (periodKey <= legacy.LAST && (await tx.get(legacy.receiptRef())).exists) {
      return { refused: 'observed legacy standings may only be repaired against the original reference' };
    }
    const doc = dataOf(await tx.get(docRef(periodKey)));
    if (!doc) return { refused: `${periodKey} has no closing capture` };
    if (doc.status === Status.UNPROVABLE) return { refused: `${periodKey} could not be proved: ${doc.unprovable.reason}` };
    if (doc.status === Status.FINAL && !repair) return { applied: false, final: true, writes: 0 };
    if (doc.status !== Status.CAPTURED && doc.status !== Status.FINAL) {
      return { refused: `${periodKey} has not been captured yet (${doc.status})` };
    }
    const owner = { generation: doc.generation, formulaVersion: doc.formulaVersion };
    const current = scoring.authority;
    if (!repair && (current.generation !== owner.generation || current.formulaVersion !== owner.formulaVersion)) {
      return { refused: 'the scoring authority has changed since this month was captured' };
    }
    // The completion manifest.
    const pageSnaps = await tx.get(docRef(periodKey).collection('pages'));
    const pagesOf = (phase) => pageSnaps.docs.filter((d) => d.get('phase') === phase)
      .sort((a, b) => a.get('n') - b.get('n')).map((d) => d.data());
    const endPages = pagesOf('end');
    const closePages = pagesOf('close');
    if (!doc.end.complete || !doc.close.complete || chainOf(endPages) !== doc.end.digest ||
      chainOf(closePages) !== doc.close.digest || endPages.length !== doc.end.pages || closePages.length !== doc.close.pages) {
      return { refused: `the closing manifest of ${periodKey} is incomplete or damaged` };
    }
    const digests = new Map();
    for (const p of closePages) for (const [uid, d] of Object.entries(p.digests)) digests.set(uid, d);
    const closeAccounts = Object.assign({}, ...closePages.map((p) => p.accounts));
    const endAccounts = Object.assign({}, ...endPages.map((p) => p.accounts));
    const hiddenAtE = new Set(endPages.flatMap((p) => Object.keys(p.digests)));

    const board = guard.boardRef(periodKey);
    const ageFs = require('./age_firestore');
    const medalsFs = require('./medals_firestore');
    const [boardSnap, entrySnap, ageBoardSnap, ageSnap, medalSnap] = await Promise.all([
      tx.get(board), tx.get(board.collection('entries')), tx.get(ageFs.ageBoardRef(periodKey)),
      tx.get(ageFs.ageBoardRef(periodKey).collection('entries')), tx.get(medalsFs.medalsRef(periodKey)),
    ]);
    const boardData = dataOf(boardSnap);
    const unknown = guard.unknownMarker(boardData, scoring.history);
    if (unknown) return { refused: unknown };
    const verifiedOwner = owner.generation === 0 ? owner.formulaVersion === guard.BASE_FORMULA :
      scoring.history.approvals.some((a) => a.generation === owner.generation && a.formulaVersion === owner.formulaVersion);
    if (!verifiedOwner) return { refused: 'the closing generation was never approved' };
    const belongs = guard.belongsTo(boardData, owner);
    const interrupted = !belongs && !repair && !!scoring.approval && scoring.approval.periods.includes(periodKey) &&
      current.generation === owner.generation && guard.belongsTo(boardData, {
        generation: owner.generation - 1, formulaVersion: scoring.approval.previousFormula,
      });
    if (!belongs && !interrupted) return { refused: `${periodKey} is on another formula, not ${owner.formulaVersion}` };

    const byId = (q) => new Map(q.docs.map((d) => [d.id, d.data()]));
    const entries = byId(entrySnap);
    const ages = byId(ageSnap);
    const ageBoard = dataOf(ageBoardSnap);
    const uids = [...new Set([...digests.keys(), ...entries.keys(), ...ages.keys(), ...((ageBoard || {}).silverUids || [])])].sort();
    const users = await getAllChunked(tx, uids.map((uid) => db().collection('users').doc(uid)), { fieldMask: [LEADERBOARD_VISIBLE_FIELD] });
    const profiles = await getAllChunked(tx, uids.map((uid) => db().collection('users_public').doc(uid)));
    const archive = require('./archive');
    const saved = await getAllChunked(tx, uids.map(archive.savedRef));
    const withRecords = uids.filter((uid) => digests.has(uid));
    const recordSnaps = await getAllChunked(tx, withRecords.map((uid) => closing.closingRef(uid, periodKey)));
    const accountTokens = new Map(users.map((u, i) => [uids[i], u.exists ? sha(uids[i] + '|' + closing.stamp(u.createTime)) : null]));
    const erased = new Set();
    const records = new Map();
    for (let i = 0; i < withRecords.length; i += 1) {
      const r = dataOf(recordSnaps[i]);
      const uid = withRecords[i];
      if (closeAccounts[uid] && accountTokens.get(uid) !== closeAccounts[uid]) {
        erased.add(uid);
        continue;
      }
      if (!r || !closing.recordIntact(r) || r.digest !== digests.get(uid) ||
        r.formulaVersion !== owner.formulaVersion || r.generation !== owner.generation) {
        return { refused: `a closing record of ${periodKey} is missing or damaged` };
      }
      records.set(uid, r);
    }
    const athletes = uids.map((uid, i) => ({
      uid,
      record: records.get(uid) || null,
      account: {
        exists: users[i].exists,
        visible: shownNow(uid, users[i]),
        createdStamp: users[i].exists ? closing.stamp(users[i].createTime) : null,
      },
      erased: erased.has(uid),
      hiddenAtE: hiddenAtE.has(uid) && (!endAccounts[uid] || endAccounts[uid] === accountTokens.get(uid)),
      profile: dataOf(profiles[i]),
      saved: (dataOf(saved[i]) || {}).boards || null,
    }));
    const plan = planFinal(periodKey, { athletes, entries, ages, ageBoard, medals: dataOf(medalSnap), owner });
    const recordsDigest = sha([...digests].map(([uid, d]) => `${uid}:${d}`).join('|'));
    const stampWanted = {
      generation: owner.generation,
      formulaVersion: owner.formulaVersion,
      readTime: closing.stamp(doc.close.readTime),
      recordsDigest,
    };
    const stampChanged = canonicalJson(Object.assign({}, (boardData || {}).final, { atMs: null })) !==
      canonicalJson(Object.assign({}, stampWanted, { atMs: null }));
    const writes = plan.writes + (stampChanged || interrupted ? 1 : 0) + 1 + (interrupted ? 1 : 0);
    if (dryRun) return { applied: false, dryRun: true, writes, interrupted, plan, status: doc.status };
    if (writes > MAX_WRITES) {
      logger.error('leaderboard closing needs too many writes for one transaction', { periodKey, writes });
      return { refused: `${periodKey} needs ${writes} writes, more than ${MAX_WRITES}` };
    }
    if (typeof beforeCommit === 'function') await beforeCommit();

    for (const uid of plan.changed) {
      tx.set(board.collection('entries').doc(uid), Object.assign({}, plan.next.get(uid), { updatedAt: serverTime() }));
    }
    for (const uid of plan.removed) tx.delete(board.collection('entries').doc(uid));
    for (const uid of plan.ageChanged) {
      tx.set(ageFs.ageEntryRef(periodKey, uid), Object.assign({}, plan.nextAge.get(uid), { updatedAt: serverTime() }));
    }
    for (const uid of plan.ageRemoved) tx.delete(ageFs.ageEntryRef(periodKey, uid));
    if (plan.ageBoard) {
      tx.set(ageFs.ageBoardRef(periodKey), Object.assign({
        periodKey, ageModelVersion: age.AGE_MODEL_VERSION, countsUpdatedAt: serverTime(),
      }, plan.ageBoard), { merge: true });
    }
    if (plan.medals) tx.set(medalsFs.medalsRef(periodKey), Object.assign({}, plan.medals, { updatedAt: serverTime() }));
    for (const uid of plan.savedChanged) {
      const copy = plan.saved.get(uid);
      tx.set(archive.savedRef(uid), { boards: { [periodKey]: copy || admin.firestore.FieldValue.delete() } }, { merge: true });
    }
    if (stampChanged || interrupted) {
      const boardUpdate = {
        periodKey,
        kind: 'month',
        status: 'closed',
        final: Object.assign({}, stampWanted, { atMs: timing.now() }),
        updatedAt: serverTime(),
      };
      if (interrupted) {
        Object.assign(boardUpdate, guard.markerFields(owner), {
          previousEntryFormulas: [...new Set([...entries.values()].map((e) => String(e.formulaVersion || '(none)')))]
            .filter((v) => v !== owner.formulaVersion).sort(),
          entryFormulaSwitchedAt: serverTime(),
        });
      }
      tx.set(board, boardUpdate, { merge: true });
    }
    if (interrupted) {
      tx.update(guard.activationRef(), new admin.firestore.FieldPath('phases', 'settled', periodKey), serverTime());
    }
    tx.update(docRef(periodKey), {
      status: Status.FINAL,
      final: { atMs: timing.now(), recordsDigest, entries: plan.next.size, interrupted },
      lease: null,
      ...(repair ? { repairs: admin.firestore.FieldValue.increment(1) } : {}),
      updatedAt: serverTime(),
    });
    return { applied: true, writes, interrupted, entries: plan.next.size, none: plan.none, plan };
  }, dryRun ? { readOnly: true } : undefined);
  if (result.refused) throw Object.assign(new Error(result.refused), { refused: true });
  return result;
}

// ── Driving it ──────────────────────────────────────────────────────────────

/**
 * Moves [periodKey]'s closing on as far as it can now: starts it, captures
 * whatever pages are due (until [budgetMs] is used), then finalises. Safe to
 * run any number of times, from the schedule, the nightly job or the script.
 * Returns M's status.
 */
async function advance(periodKey, options) {
  const opts = Object.assign({ holder: `closer-${crypto.randomUUID()}`, budgetMs: 7 * 60 * 1000 }, options);
  const started = timing.now();
  const doc = await start(periodKey);
  if (doc.refused) return { periodKey, status: 'not-active', why: doc.refused };
  if (terminal(doc.status)) return { periodKey, status: doc.status };
  if (doc.status !== Status.CAPTURED && !(await acquireLease(periodKey, opts.holder, doc))) return { periodKey, status: 'busy' };
  for (const phase of ['end', 'close']) {
    for (;;) {
      if (timing.now() - started > opts.budgetMs) return { periodKey, status: 'partial' };
      const r = await capturePage(periodKey, phase, opts.holder);
      if (r.stopped) {
        const now = dataOf(await docRef(periodKey).get());
        return { periodKey, status: now ? now.status : 'unknown', why: r.stopped };
      }
      if (r.complete) break;
    }
  }
  try {
    await finalise(periodKey);
  } catch (err) {
    if (!err.refused) throw err;
    logger.error('leaderboard closing could not be finalised', { periodKey, why: err.message });
    return { periodKey, status: Status.CAPTURED, why: err.message };
  }
  return { periodKey, status: Status.FINAL };
}

/** The month the closer works on at [nowMs]: the one that just ended. */
function monthToClose(nowMs) {
  return guard.previousMonthKey(guard.currentMonthKey(nowMs));
}

/**
 * The nightly safety net (firestore_store.js): finishes a captured month,
 * marks one whose capture can no longer finish, and logs an error for any
 * month that is not final. Returns M's status.
 */
async function nightly(nowMs) {
  const periodKey = monthToClose(nowMs);
  const doc = dataOf(await docRef(periodKey).get());
  if (!doc) {
    // Before the closer's first month, a month that ended is a legacy month.
    const anyClosed = !(await db().collection(COLLECTION).limit(1).get()).empty;
    if (anyClosed && timing.now() >= timing.closeOf(periodKey) + READ_WINDOW_MS) {
      logger.error('leaderboard closing never ran for the month that ended', { periodKey });
    }
    return { periodKey, status: 'none' };
  }
  if (doc.status === Status.CAPTURED) {
    try {
      await finalise(periodKey);
    } catch (err) {
      logger.error('leaderboard closing could not be finalised', { periodKey, error: err.message });
    }
  } else if (!terminal(doc.status) && timing.now() >= timing.closeOf(periodKey) + READ_WINDOW_MS) {
    const holder = crypto.randomUUID();
    if (await acquireLease(periodKey, holder, doc)) {
      await markUnprovable(periodKey, 'the capture did not finish within its read-time window', doc, capturePhase(doc), holder);
    }
  }
  const now = dataOf(await docRef(periodKey).get());
  // Before its deadline's window has passed, a month is still being closed.
  if (now.status !== Status.FINAL && timing.now() >= timing.closeOf(periodKey) + READ_WINDOW_MS) {
    logger.error('leaderboard month is not final', { periodKey, status: now.status });
  }
  return { periodKey, status: now.status };
}

/**
 * Every five minutes through the 1st, New Zealand time: the month-end capture
 * from midnight, the closing capture from noon, then finalisation. A run that
 * stops part-way is picked up by the next one (the lease and the cursor).
 */
const leaderboardMonthCloser = onSchedule(
  { schedule: '*/5 * 1 * *', timeZone: BODYWEIGHT_TZ, retryCount: 0, timeoutSeconds: 540, memory: '512MiB' },
  async () => {
    const r = await advance(monthToClose(guard.clock.now()));
    if (r.status !== Status.FINAL) logger.info('leaderboard closing', r);
  },
);

module.exports = {
  COLLECTION,
  LEASE_MS,
  MAX_WRITES,
  PAGE_SIZE,
  READ_WINDOW_MS,
  SAFETY_MS,
  Status,
  acquireLease,
  advance,
  capturePage,
  chainOf,
  docRef,
  finalise,
  io,
  leaderboardMonthCloser,
  limits,
  markUnprovable,
  monthToClose,
  nightly,
  planFinal,
  rePointsVersionOf,
  start,
  timing,
  whyMayNotApprove,
};
