// Firestore adapter, triggers and the daily reconciliation for the RE Points
// leaderboard. The scoring and folding live in reducer.js / store.js; this
// file only moves documents.
//
// ── Documents ───────────────────────────────────────────────────────────────
//   users/{uid}/rePointDays/{dateKey}          private (owner read, server write)
//   users/{uid}/showcase/leaderboardState      private build marker
//   leaderboards/{periodKey}                   { periodKey, kind, status,
//                                                entryFormulaVersion, ... }
//   leaderboards/{periodKey}/entries/{uid}     public ranked entry
//   leaderboardRecalcQueue/{uid}               private retry queue (server only)
//   users_showcase_monthly/{uid}               friend-gated monthly profile
//                                              (monthly_performance.js)
//
// ── Who calls what ──────────────────────────────────────────────────────────
//   showcaseOnWorkoutWrite   → applyForWorkout      (after profile V2 changed)
//   showcaseOnWeightWrite    → applyForWeighIn      (the dates it can affect)
//   showcaseOnSexChange      → applyRequest full    (every date re-scored)
//   leaderboardOnShowcaseWrite (users_showcase)   → all-time entry
//   leaderboardOnPublicProfileWrite (users_public)  → visible identity
//   leaderboardOnVisibilityWrite (users)            → withdraw / rebuild on the
//                                                     athlete's own choice
//   leaderboardReconcileDaily (scheduled)           → queue, stale, month close,
//                                                     monthly profile roll-forward,
//                                                     then the age maintenance
// A failed recomputation is queued, never lost; every path is idempotent.
//
// ── Leaderboard visibility ──────────────────────────────────────────────────
// users/{uid}.leaderboardVisible === false hides an athlete (eligibility.js).
// Every producer reads it in the SAME transaction that writes the entry, so a
// recomputation racing the opt-out either commits first (and is then removed
// by the withdrawal the opt-out triggers) or sees the opt-out and writes no
// entry. No job, retry, backfill or out-of-order event can republish a hidden
// athlete. Their private rePointDays keep being maintained, so opting back in
// rebuilds every board from data that is still there.
//
// The monthly profile follows PROFILE visibility, not this choice: it is kept
// up to date for a hidden or excluded athlete too. It is written only to its
// own friend-gated document, never to users_public.
//
// ── One formula per board ───────────────────────────────────────────────────
// setEntry is the only writer of a score. It never adds an entry of this
// code's formula to a board that still holds another formula's entries. See
// board_formula.js, and cutover.js for how a board changes formula.

'use strict';

const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');

const showcaseFs = require('../showcase/firestore_store');
const { localDateKey } = require('../coach/coverage');
const {
  BODYWEIGHT_TZ,
  bodyweightCutoffMillis,
  weighInDateKey,
  weightEntryOfDoc,
} = require('../showcase/bodyweight');
const { canonicalJson } = require('../showcase/store');
const {
  LEADERBOARD_FORMULA_VERSION,
  ALL_TIME_PERIOD,
  isMonthPeriod,
  identityOf,
  sameIdentity,
} = require('./reducer');
const { liveWindow } = require('./monthly_performance');
const { BOARD_FORMULA_FIELD, heldFormulaOf, heldBoards } = require('./board_formula');
const { isBuilt, applyRequest, refreshAllTime } = require('./store');
const { runReconciliation, requestsOfItem, mergeQueueItem } = require('./reconcile');
const medalsFs = require('./medals_firestore');
const ageFs = require('./age_firestore');
const {
  isLeaderboardEligibleUid,
  isLeaderboardVisible,
  LEADERBOARD_VISIBLE_FIELD,
} = require('./eligibility');

const QUEUE_COLLECTION = 'leaderboardRecalcQueue';

/**
 * The friend-gated monthly profile snapshots, one document per athlete. Like
 * `users_showcase` (see showcase/firestore_store.js), the name sorts after
 * `users/`, so it is locked after the day documents it is built from.
 */
const MONTHLY_COLLECTION = 'users_showcase_monthly';

function db() {
  return admin.firestore();
}
function userRef(uid) {
  return db().collection('users').doc(uid);
}
function daysCol(uid) {
  return userRef(uid).collection('rePointDays');
}
function stateRef(uid) {
  return userRef(uid).collection('showcase').doc('leaderboardState');
}
function periodRef(periodKey) {
  return db().collection('leaderboards').doc(periodKey);
}
function entryRef(periodKey, uid) {
  return periodRef(periodKey).collection('entries').doc(uid);
}
function queueRef(uid) {
  return db().collection(QUEUE_COLLECTION).doc(uid);
}
function monthlyRef(uid) {
  return db().collection(MONTHLY_COLLECTION).doc(uid);
}
function publicRef(uid) {
  return db().collection('users_public').doc(uid);
}
function serverTime() {
  return admin.firestore.FieldValue.serverTimestamp();
}

/**
 * The period key of "now" on the calendar the athletes train on. Only used to
 * decide which months are over, which entry carries a live identity and which
 * months the monthly profile covers — never to date a workout, which always
 * uses its own dateKey.
 */
function currentPeriodKey(nowMs) {
  return localDateKey(new Date(nowMs || Date.now()), BODYWEIGHT_TZ).slice(0, 7);
}

/**
 * Buffered leaderboard store for one athlete. V2 contributions, weigh-ins and
 * sex are read through the showcase V2 store (same queries, same rules as the
 * profile); writes are queued and handed over by flush(). [nowMs] (default:
 * now) only decides the months the monthly profile snapshot covers.
 */
function leaderboardStore(uid, reader, nowMs) {
  const v2 = showcaseFs.bufferedStore(uid, reader, showcaseFs.LAYOUT_V2);
  const pending = new Map();
  const noted = new Set();
  let profile;
  let visible; // undefined until read: setEntry refuses to publish before
  let showcaseV2;
  const queueSet = (ref, data) => pending.set(ref.path, { ref, data, op: 'set' });
  const queueDelete = (ref) => pending.set(ref.path, { ref, op: 'delete' });
  const docs = (q) => q.docs.map((d) => d.data());

  return {
    uid,
    async getState() {
      const s = await reader.get(stateRef(uid));
      return s.exists ? s.data() : null;
    },
    async setState(next) {
      queueSet(stateRef(uid), Object.assign({}, next, { builtAtMs: Date.now() }));
    },
    getV2State: () => v2.getState(),
    // A whole-history rebuild is never done here: it is requested as the
    // bounded rebuild job (showcase/rebuild_job.js).
    getRebuildJob: () => v2.getRebuildJob(),
    requestRebuild: (request) => v2.requestRebuild(request),
    async getV2DaysForDates(dateKeys) {
      const out = new Map();
      for (const d of dateKeys) out.set(d, Object.values(await v2.getDaysForDate(d)));
      return out;
    },
    async listV2DaysInRange(since, until) {
      let q = showcaseFs.daysV2Col(uid).where('dateKey', '>=', since || '');
      if (until) q = q.where('dateKey', '<', until);
      return docs(await reader.query(q));
    },
    async listAllV2Days() {
      return docs(await reader.query(showcaseFs.daysV2Col(uid)));
    },
    getBodyweightAsOf: (d) => v2.getBodyweightAsOf(d),
    getBodyweightAsOfMany: (ds) => v2.getBodyweightAsOfMany(ds),
    getScoringSex: () => v2.getScoringSex(),
    async getPublicProfile() {
      if (profile === undefined) {
        const s = await reader.get(publicRef(uid));
        profile = s.exists ? s.data() : null;
      }
      return profile;
    },
    // The athlete's own choice, read through [reader] — inside the
    // transaction when there is one, so a concurrent opt-out conflicts with
    // this recomputation instead of slipping past it.
    async getLeaderboardVisible() {
      if (visible === undefined) {
        const s = await reader.get(userRef(uid));
        visible = isLeaderboardVisible(s.exists ? s.data() : null);
      }
      return visible;
    },
    // profileShowcaseV2 from the friend-gated users_showcase/{uid} (legacy
    // users_public fallback until the migration has copied it).
    async getShowcaseSnapshotV2() {
      if (showcaseV2 === undefined) {
        showcaseV2 = await showcaseFs.readSnapshotField(reader, uid, showcaseFs.SNAPSHOT_V2_FIELD);
      }
      return showcaseV2;
    },
    async listRePointDaysForPeriod(p) {
      return docs(await reader.query(daysCol(uid).where('periodKey', '==', p)));
    },
    async listRePointDaysInRange(since, until) {
      let q = daysCol(uid).where('dateKey', '>=', since || '');
      if (until) q = q.where('dateKey', '<', until);
      return docs(await reader.query(q));
    },
    async listAllRePointDays() {
      return docs(await reader.query(daysCol(uid)));
    },
    async setRePointDay(d, doc) {
      queueSet(daysCol(uid).doc(d), Object.assign({}, doc, { updatedAt: serverTime() }));
    },
    async deleteRePointDay(d) {
      queueDelete(daysCol(uid).doc(d));
    },
    async setEntry(p, entry) {
      // Defence in depth: the reducers already return no entry for an excluded
      // account, but no current or future caller may publish one directly.
      if (!isLeaderboardEligibleUid(uid)) {
        queueDelete(entryRef(p, uid));
        return;
      }
      // Never publish without having read the athlete's choice in this read
      // phase. Throwing (not deleting) keeps a programming error from
      // silently withdrawing a visible athlete; the caller's retry or queue
      // runs it again.
      if (visible === undefined) throw new Error('leaderboard visibility not read before setEntry');
      if (visible === false) {
        queueDelete(entryRef(p, uid));
        return;
      }
      // After the removals above, which must always happen. A held board keeps
      // the entry it has until its cut-over (board_formula.js).
      if (await heldFormulaOf(p, reader)) return;
      queueSet(entryRef(p, uid), Object.assign({}, entry, { updatedAt: serverTime() }));
    },
    async deleteEntry(p) {
      queueDelete(entryRef(p, uid));
    },
    liveMonths: () => liveWindow(currentPeriodKey(nowMs)),
    async getMonthlySnapshot() {
      const s = await reader.get(monthlyRef(uid));
      return s.exists ? s.data() : null;
    },
    // Replaced whole, so a finished month leaves nothing behind.
    async setMonthlySnapshot(next) {
      queueSet(monthlyRef(uid), Object.assign({}, next, { updatedAtMs: Date.now() }));
    },
    notePeriods(list) {
      for (const p of list) noted.add(p);
    },
    periodsNoted() {
      return [...noted];
    },
    async flush() {
      const ops = [...pending.values()];
      pending.clear();
      await reader.commit(ops);
      await v2.flush();
    },
  };
}

/** Period documents already known to exist in this instance. */
const knownPeriods = new Set();

/**
 * Creates each period document once (create-if-absent, outside any
 * transaction, so a hot shared document never enters a per-athlete
 * transaction). A month already over is created closed.
 */
async function ensurePeriods(periodKeys, nowMs) {
  const current = currentPeriodKey(nowMs);
  for (const p of periodKeys) {
    if (knownPeriods.has(p)) continue;
    const month = isMonthPeriod(p);
    // A board created here starts on this formula, unless only its document
    // was missing and it still holds another formula's entries.
    const held = await heldFormulaOf(p);
    try {
      await periodRef(p).create({
        periodKey: p,
        kind: month ? 'month' : 'allTime',
        status: month && p < current ? 'closed' : 'open',
        formulaVersion: LEADERBOARD_FORMULA_VERSION,
        ...(held ? {} : { [BOARD_FORMULA_FIELD]: LEADERBOARD_FORMULA_VERSION }),
        openedAt: serverTime(),
        updatedAt: serverTime(),
        ...(month && p < current ? { closedAt: serverTime() } : {}),
      });
    } catch (err) {
      if (!(err && (err.code === 6 || err.code === 'already-exists'))) throw err;
    }
    knownPeriods.add(p);
  }
}

/**
 * Applies one date/range request for one athlete in ONE transaction, so two
 * changes to the same month re-sum it one after the other. A full rebuild —
 * first build, stale formula — is never run here: applyRequest hands it to
 * the bounded rebuild job. While that job is active this does nothing (the job
 * re-scores every date itself).
 */
async function applyRequestForUser(uid, request, nowMs) {
  const req = request || {};
  let periods = [];
  const result = await db().runTransaction(async (tx) => {
    const store = leaderboardStore(uid, showcaseFs.transactionReader(tx), nowMs);
    const job = await store.getRebuildJob();
    const { isActive } = require('../showcase/rebuild_job');
    if (isActive(job)) return { path: 'job-active', days: [], periods: [] };
    const r = await applyRequest(store, req);
    await store.flush();
    periods = store.periodsNoted();
    return r;
  });
  await ensurePeriods(periods);
  return result;
}

/** Queues a recomputation (merged with anything already queued). */
async function enqueueRecalc(uid, request, reason) {
  if (!isLeaderboardEligibleUid(uid)) {
    await queueRef(uid).delete();
    return;
  }
  await db().runTransaction(async (tx) => {
    const ref = queueRef(uid);
    const snap = await tx.get(ref);
    const merged = mergeQueueItem(snap.exists ? snap.data() : null, request, reason);
    tx.set(ref, Object.assign({ uid }, merged, { updatedAt: serverTime() }));
  });
}

/**
 * Runs [request] and, if it fails, queues it before rethrowing — so a failure
 * is retried by the trigger AND, should retries run out, by the daily job.
 */
async function applyOrEnqueue(uid, request, reason) {
  try {
    return await applyRequestForUser(uid, request);
  } catch (err) {
    try {
      // An excluded account is never queued for the boards, but its private
      // day scores and the monthly profile built from them must still recover.
      if (isLeaderboardEligibleUid(uid)) await enqueueRecalc(uid, request, reason);
      else await showcaseFs.requestRebuildFor(uid, { mode: 'leaderboard', reason });
    } catch (qErr) {
      logger.error('leaderboard enqueue failed', { uid, error: qErr });
    }
    throw err;
  }
}

/** Workout trigger hook: the workout's own date. */
async function applyForWorkout(uid, dateKey) {
  return applyOrEnqueue(uid, { dateKeys: [dateKey] }, 'workout');
}

/**
 * The dates a weigh-in change can re-score: from the earliest day it counted
 * for (before or after the change) up to — not including — the next recorded
 * weigh-in day after the latest of them, which supersedes it. Open-ended when
 * there is none.
 */
async function weighInRange(uid, event) {
  const sides = [event.data && event.data.before, event.data && event.data.after]
    .filter((s) => s && s.exists);
  const days = [];
  for (const side of sides) {
    const ts = (side.data() || {}).timestamp;
    const d = weighInDateKey(ts && typeof ts.toMillis === 'function' ? ts.toMillis() : Number.NaN);
    if (!d) return { sinceDateKey: '' };
    days.push(d);
  }
  if (days.length === 0) return { sinceDateKey: '' };
  days.sort();
  const since = days[0];
  const latest = days[days.length - 1];
  const q = await userRef(uid)
    .collection('weights')
    .where('timestamp', '>=', admin.firestore.Timestamp.fromMillis(bodyweightCutoffMillis(latest)))
    .orderBy('timestamp', 'asc')
    .limit(10)
    .get();
  let until = null;
  for (const doc of q.docs) {
    const e = weightEntryOfDoc(doc);
    const d = weighInDateKey(e.tsMillis);
    if (d && d > latest && Number.isFinite(e.weight) && e.weight > 0 && (!until || d < until)) until = d;
  }
  return until ? { sinceDateKey: since, untilDateKey: until } : { sinceDateKey: since };
}

/** Range hook (a weigh-in): [sinceDateKey, untilDateKey) — bounds preserved. */
async function applyForRange(uid, range, reason) {
  const req = { sinceDateKey: (range && range.sinceDateKey) || '' };
  if (range && typeof range.untilDateKey === 'string') req.untilDateKey = range.untilDateKey;
  return applyOrEnqueue(uid, req, reason || 'range');
}

/** Weigh-in trigger hook (kept for callers holding the event). */
async function applyForWeighIn(uid, event) {
  return applyForRange(uid, await weighInRange(uid, event), 'weigh-in');
}

function showcaseCategoriesOf(publicData) {
  const s = publicData && publicData.profileShowcaseV2;
  if (!s) return null;
  return { v: [s.schema, s.e1rmFormulaVersion, s.rePointsFormulaVersion], c: s.categories || null };
}

/**
 * The users_public/{uid} change handler, on plain before/after data (null for
 * a missing side).
 */
async function handlePublicProfileWrite(uid, before, after) {
  if (!isLeaderboardEligibleUid(uid)) {
    // The one-time cleanup removes every historical period. This live guard
    // also withdraws the two visible boards if an old entry survived or a
    // profile event races the cleanup.
    const batch = db().batch();
    batch.delete(entryRef(ALL_TIME_PERIOD, uid));
    batch.delete(entryRef(currentPeriodKey(), uid));
    batch.delete(queueRef(uid));
    await batch.commit();
    return 'excluded';
  }
  if (!after) {
    // The public profile is gone (account deletion): withdraw the live
    // entries. Closed months keep their historical snapshot.
    const batch = db().batch();
    batch.delete(entryRef(ALL_TIME_PERIOD, uid));
    batch.delete(entryRef(currentPeriodKey(), uid));
    await batch.commit();
    return 'withdrawn';
  }
  // The score arrives through users_showcase (handleShowcaseWrite); this
  // document only carries the identity the entries display.
  const idChanged = !before || !sameIdentity(before, after);
  if (!idChanged) return 'ignored';

  const res = await refreshAllTimeForUser(uid, 'stale-profile');
  if (res !== 'hidden') await refreshCurrentIdentity(uid);
  return res;
}

/**
 * Copies the CURRENT public identity onto the current month's entry, in one
 * transaction that also re-reads the visibility choice. It only ever patches
 * an entry that still exists, so it can never recreate a withdrawn one.
 */
async function refreshCurrentIdentity(uid) {
  await db().runTransaction(async (tx) => {
    const ref = entryRef(currentPeriodKey(), uid);
    const [entrySnap, pubSnap, userSnap] = await tx.getAll(ref, publicRef(uid), userRef(uid));
    if (!entrySnap.exists) return;
    if (!isLeaderboardVisible(userSnap.exists ? userSnap.data() : null)) {
      tx.delete(ref);
      return;
    }
    const id = identityOf(pubSnap.exists ? pubSnap.data() : null);
    tx.update(ref, { username: id.username, photoURL: id.photoURL, updatedAt: serverTime() });
  });
}

/**
 * Rewrites [uid]'s all-time entry in ONE transaction, which also reads the
 * athlete's visibility choice. A stale snapshot is queued for a full rebuild.
 */
async function refreshAllTimeForUser(uid, reason) {
  let periods = [];
  const res = await db().runTransaction(async (tx) => {
    const store = leaderboardStore(uid, showcaseFs.transactionReader(tx));
    const r = await refreshAllTime(store);
    await store.flush();
    periods = store.periodsNoted();
    return r;
  });
  await ensurePeriods(periods);
  if (res === 'stale') await enqueueRecalc(uid, { full: true }, reason);
  return res;
}

/**
 * The users_showcase/{uid} change handler, on plain before/after data. Only
 * a change of the V2 categories (or their formula versions) can move the
 * all-time entry; anything else returns before reading.
 */
async function handleShowcaseWrite(uid, before, after) {
  if (!isLeaderboardEligibleUid(uid)) return 'excluded';
  if (canonicalJson(showcaseCategoriesOf(before)) === canonicalJson(showcaseCategoriesOf(after))) {
    return 'ignored';
  }
  return refreshAllTimeForUser(uid, 'stale-profile');
}

/**
 * Keeps the all-time entry in step with profileShowcaseV2. Reads the CURRENT
 * snapshot rather than the event's copy, so an out-of-order delivery can
 * never publish an older one.
 */
const leaderboardOnShowcaseWrite = onDocumentWritten(
  { document: `${showcaseFs.SHOWCASE_COLLECTION}/{uid}`, retry: true },
  async (event) => {
    const uid = event.params.uid;
    const side = (s) => (s && s.exists ? s.data() : null);
    try {
      await handleShowcaseWrite(
        uid,
        side(event.data && event.data.before),
        side(event.data && event.data.after),
      );
    } catch (err) {
      logger.error('leaderboardOnShowcaseWrite failed', { uid, error: err });
      throw err;
    }
  },
);

/**
 * Keeps the visible identity (current month + all time only) in step with the
 * public profile. Every other users_public write returns before reading.
 *
 * The all-time entry is re-derived from CURRENT documents rather than the
 * event's copy, so an out-of-order delivery can never publish older data.
 */
const leaderboardOnPublicProfileWrite = onDocumentWritten(
  { document: 'users_public/{uid}', retry: true },
  async (event) => {
    const uid = event.params.uid;
    const side = (s) => (s && s.exists ? s.data() : null);
    try {
      await handlePublicProfileWrite(
        uid,
        side(event.data && event.data.before),
        side(event.data && event.data.after),
      );
    } catch (err) {
      logger.error('leaderboardOnPublicProfileWrite failed', { uid, error: err });
      throw err;
    }
  },
);

/** True when a leaderboardMedals snapshot awards [uid] in any category. */
function medalSnapshotNames(snapshot, uid) {
  const categories = snapshot && snapshot.categories;
  if (!categories || typeof categories !== 'object') return false;
  return Object.values(categories).some((winners) =>
    Array.isArray(winners) && winners.some((w) => w && w.uid === uid));
}

/** A root document id that holds entries: a month or all time (never `_male`). */
function isBoardPeriod(id) {
  return id === ALL_TIME_PERIOD || isMonthPeriod(id);
}

async function commitInChunks(ops) {
  for (let i = 0; i < ops.length; i += 400) {
    const batch = db().batch();
    for (const op of ops.slice(i, i + 400)) op(batch);
    await batch.commit();
  }
}

/**
 * Withdraws every PUBLIC projection of [uid] — idempotent, bounded by the
 * number of boards (one per month plus all time):
 *   * raw entries on every month, open or closed, and all time;
 *   * age entries on every board, and the athlete's silver flags;
 *   * the queued recalculation;
 * then refreshes the medals of each board the athlete was on (so the next
 * athletes move up) and republishes the live website and sex-filtered
 * snapshots at once rather than at the next hourly run.
 *
 * Never touches rePointDays, the showcase, workouts or anything else private —
 * so a recalculation that was still queued, which those depend on, is handed
 * to the rebuild job (it publishes nothing for a hidden athlete).
 * listDocuments() is used so a board whose root document is missing is still
 * covered.
 */
async function withdrawUser(uid, nowMs, options) {
  const opts = options || {};
  const ageCol = db().collection(ageFs.AGE_COLLECTION);
  const boards = (await db().collection('leaderboards').listDocuments()).map((r) => r.id).filter(isBoardPeriod);
  const ageBoards = (await ageCol.listDocuments()).map((r) => r.id).filter(isBoardPeriod);
  const get = async (refs) => (refs.length ? db().getAll(...refs) : []);

  const entrySnaps = await get(boards.map((p) => entryRef(p, uid)));
  const ageSnaps = await get(ageBoards.map((p) => ageFs.ageEntryRef(p, uid)));
  const ageBoardSnaps = await get(ageBoards.map((p) => ageFs.ageBoardRef(p)));
  const medalSnaps = await get(boards.map((p) => medalsFs.medalsRef(p)));

  const removed = boards.filter((p, i) => entrySnaps[i].exists);
  const removedAge = ageBoards.filter((p, i) => ageSnaps[i].exists);
  const silver = ageBoards.filter((p, i) => {
    const d = ageBoardSnaps[i].exists ? ageBoardSnaps[i].data() : null;
    return !!(d && Array.isArray(d.silverUids) && d.silverUids.includes(uid));
  });
  const ops = [
    ...removed.map((p) => (b) => b.delete(entryRef(p, uid))),
    ...removedAge.map((p) => (b) => b.delete(ageFs.ageEntryRef(p, uid))),
    ...silver.map((p) => (b) => b.set(ageFs.ageBoardRef(p),
      { silverUids: admin.firestore.FieldValue.arrayRemove(uid) }, { merge: true })),
    (b) => b.delete(queueRef(uid)),
  ];
  if ((await queueRef(uid).get()).exists) {
    await showcaseFs.requestRebuildFor(uid, { mode: 'leaderboard', reason: 'withdrawn' });
  }
  await commitInChunks(ops);

  // Medals are re-derived from the remaining entries; a podium that named the
  // athlete is reallocated even if the entry was already gone.
  const medalBoards = boards.filter((p, i) => removed.includes(p) ||
    (medalSnaps[i].exists && medalSnapshotNames(medalSnaps[i].data(), uid)));
  const failures = [];
  for (const p of medalBoards) {
    try {
      await medalsFs.refreshMedals(p);
    } catch (err) {
      failures.push(p);
      await medalsFs.markMedalBoardDirty(p, 'withdraw');
    }
  }
  if (!opts.skipPublish) await ageFs.publishAll(nowMs || Date.now());
  if (failures.length) throw new Error(`medal refresh failed: ${failures.join(', ')}`);
  return { entries: removed, ageEntries: removedAge, silver, medals: medalBoards };
}

/**
 * The users/{uid} change handler. Returns before reading anything unless the
 * visibility choice changed. It then acts on the CURRENT saved choice, not the
 * event's copy, so duplicate, retried or out-of-order deliveries of an
 * off → on → off sequence all converge on whatever the athlete saved last:
 *   hidden  → withdrawUser
 *   visible → a bounded leaderboard rebuild from the athlete's existing
 *             private day scores (no new workout needed)
 */
async function handleVisibilityWrite(uid, before, after, nowMs) {
  if (isLeaderboardVisible(before) === isLeaderboardVisible(after)) return 'ignored';
  if (!isLeaderboardEligibleUid(uid)) return 'excluded';
  const [snap] = await db().getAll(userRef(uid), { fieldMask: [LEADERBOARD_VISIBLE_FIELD] });
  if (!isLeaderboardVisible(snap.exists ? snap.data() : null)) {
    const res = await withdrawUser(uid, nowMs);
    logger.info('leaderboard visibility: withdrawn', { uid, boards: res.entries.length });
    return 'withdrawn';
  }
  await showcaseFs.requestRebuildFor(uid, { mode: 'leaderboard', reason: 'visible' });
  logger.info('leaderboard visibility: rebuild requested', { uid });
  return 'rebuild';
}

const leaderboardOnVisibilityWrite = onDocumentWritten(
  { document: 'users/{uid}', retry: true },
  async (event) => {
    const uid = event.params.uid;
    const side = (s) => (s && s.exists ? s.data() : null);
    try {
      await handleVisibilityWrite(uid, side(event.data && event.data.before), side(event.data && event.data.after));
    } catch (err) {
      logger.error('leaderboardOnVisibilityWrite failed', { uid, error: err });
      throw err;
    }
  },
);

/**
 * Moves the monthly profile snapshots that still start at an earlier month on
 * to the current one — up to [limit] athletes, found by an indexed query. It
 * matches nothing on an ordinary day and reads each athlete once a month. The
 * app does not wait for it: every snapshot already holds the next month. An
 * athlete not built under the current formula gets a rebuild job instead.
 */
async function rollMonthlySnapshots(nowMs, limit, pageSize) {
  const field = 'currentPeriodKey';
  const size = pageSize || 50;
  const out = { rolled: 0, failures: [] };
  let seen = 0;
  let after = null;
  while (seen < limit) {
    let q = db().collection(MONTHLY_COLLECTION)
      .where(field, '<', currentPeriodKey(nowMs))
      .orderBy(field)
      .select(field)
      .limit(Math.min(size, limit - seen));
    if (after) q = q.startAfter(after);
    const page = await q.get();
    for (const doc of page.docs) {
      seen += 1;
      after = doc;
      try {
        const r = await applyRequestForUser(doc.id, { monthly: true, reason: 'month-roll' }, nowMs);
        if (r.monthly === 'set') out.rolled += 1;
      } catch (err) {
        out.failures.push({ uid: doc.id, error: String((err && err.message) || err) });
      }
    }
    if (page.size < size) break;
  }
  return out;
}

/** Firestore-backed dependencies for runReconciliation. */
function reconcileDeps(nowMs) {
  return {
    currentPeriodKey: () => currentPeriodKey(nowMs),
    async listOpenPeriods() {
      const q = await db().collection('leaderboards').where('status', '==', 'open').get();
      return q.docs.map((d) => d.id);
    },
    async closePeriod(p) {
      await periodRef(p).set(
        { status: 'closed', closedAt: serverTime(), updatedAt: serverTime() },
        { merge: true },
      );
    },
    async listStaleUids(limit) {
      const out = new Set();
      const onHeld = new Set();
      for (const p of [currentPeriodKey(nowMs), ALL_TIME_PERIOD]) {
        const held = await heldFormulaOf(p);
        const q = await periodRef(p)
          .collection('entries')
          .where('formulaVersion', '!=', LEADERBOARD_FORMULA_VERSION)
          // A held board lists every athlete, built or not.
          .limit(held ? 10000 : limit)
          .get();
        for (const d of q.docs) (held ? onHeld : out).add(d.id);
      }
      // A rebuild cannot move an entry on a held board; only its cut-over can.
      // So the only athletes left to rebuild there are the ones not built yet.
      // Without this, the same rebuilds would repeat every night.
      const waiting = [...onHeld].filter((uid) => !out.has(uid));
      for (let i = 0; i < waiting.length; i += 300) {
        const part = waiting.slice(i, i + 300);
        const states = await db().getAll(...part.map(stateRef));
        states.forEach((s, j) => {
          if (!isBuilt(s.exists ? s.data() : null)) out.add(part[j]);
        });
      }
      return [...out].filter(isLeaderboardEligibleUid).slice(0, limit);
    },
    enqueue: (uid, request, reason) => enqueueRecalc(uid, request, reason),
    async listQueue(pageSize, after) {
      let q = db().collection(QUEUE_COLLECTION).orderBy('updatedAt').limit(pageSize);
      if (after && after._snap) q = q.startAfter(after._snap);
      const page = await q.get();
      return page.docs.map((d) => Object.assign({ _snap: d }, d.data(), { uid: d.id }));
    },
    async processItem(item) {
      for (const req of requestsOfItem(item)) await applyRequestForUser(item.uid, req);
    },
    async kickStalledJobs(limit) {
      // Queued/running jobs that stopped advancing (a lost worker invocation)
      // are nudged; jobs in error are re-queued once a day. Bounded.
      const stale = (nowMs || Date.now()) - 15 * 60 * 1000;
      const dayAgo = (nowMs || Date.now()) - 24 * 60 * 60 * 1000;
      const jobs = db().collection('profileRebuildJobs');
      let kicked = 0;
      let requeued = 0;
      const active = await jobs
        .where('status', 'in', ['queued', 'running'])
        .where('updatedAtMs', '<', stale)
        .limit(limit)
        .get();
      for (const d of active.docs) {
        await d.ref.update({ kick: admin.firestore.FieldValue.increment(1), updatedAtMs: Date.now() });
        kicked += 1;
      }
      const failed = await jobs
        .where('status', '==', 'error')
        .where('updatedAtMs', '<', dayAgo)
        .limit(limit)
        .get();
      for (const d of failed.docs) {
        await d.ref.update({
          status: 'queued',
          attempts: 0,
          kick: admin.firestore.FieldValue.increment(1),
          updatedAtMs: Date.now(),
        });
        requeued += 1;
      }
      return { kicked, requeued };
    },
    async markDone(item) {
      try {
        // Only if nothing was queued for this athlete while it ran.
        await queueRef(item.uid).delete({ lastUpdateTime: item._snap.updateTime });
      } catch (err) {
        if (!(err && (err.code === 9 || err.code === 'failed-precondition'))) throw err;
      }
    },
    async markFailed(item, err) {
      await queueRef(item.uid).set(
        {
          attempts: admin.firestore.FieldValue.increment(1),
          lastError: String((err && err.message) || err).slice(0, 200),
          lastAttemptAt: serverTime(),
        },
        { merge: true },
      );
    },
    rollMonthlySnapshots: (limit) => rollMonthlySnapshots(nowMs, limit),
    allTimePeriodKey: ALL_TIME_PERIOD,
    refreshMedals: (periodKey) => medalsFs.refreshMedals(periodKey),
    listDirtyMedalBoards: (limit) => medalsFs.listDirtyMedalBoards(limit),
    clearMedalBoard: (item) => medalsFs.clearMedalBoard(item),
  };
}

/**
 * The daily maintenance: the raw reconciliation first, then the age
 * maintenance (leaderboard/age_firestore.js — model version, missing/drifted
 * entries, today's silver birthdays, orphans). Each is attempted whatever the
 * other did; per-item failures are logged by each and returned in its result.
 * If either path THROWS, the error is logged with its path and, once both have
 * been attempted, rethrown so the scheduler's retry re-runs both (each is
 * idempotent). [deps] is injected by tests.
 */
async function runDailyLeaderboardMaintenance(nowMs, deps) {
  const d = deps || {
    raw: (at) => runReconciliation(reconcileDeps(at)),
    age: (at) => ageFs.runDailyAgeMaintenance(at),
    held: (at) => heldBoards([currentPeriodKey(at), ALL_TIME_PERIOD]),
  };
  const out = { raw: null, age: null, errors: [] };
  // Only a report: live standings stay frozen until someone runs the cut-over.
  if (typeof d.held === 'function') {
    try {
      const boards = await d.held(nowMs);
      if (boards.length) logger.error('leaderboard boards need their formula cut-over', { boards });
    } catch (err) {
      logger.warn('leaderboard held-board check failed', { error: err });
    }
  }
  try {
    out.raw = await d.raw(nowMs);
    logger.info('leaderboard reconciliation', out.raw.counts);
    if (out.raw.failures.length) logger.warn('leaderboard reconciliation failures', { failures: out.raw.failures });
  } catch (err) {
    out.errors.push({ path: 'raw', error: err });
    logger.error('leaderboard raw maintenance failed', { error: err });
  }
  try {
    out.age = await d.age(nowMs);
  } catch (err) {
    out.errors.push({ path: 'age', error: err });
    logger.error('leaderboard age maintenance failed', { error: err });
  }
  if (out.errors.length) {
    const failed = out.errors.map((e) => e.path).join(' and ');
    const err = new Error(`leaderboard daily maintenance failed: ${failed}`);
    err.failures = out.errors;
    throw err;
  }
  return out;
}

/**
 * Once a day: close finished months, re-queue stale visible entries, retry
 * queued recomputations and maintain the age projections — bounded,
 * paginated, idempotent. It never scans users or workouts. The ONLY schedule
 * for both: the age maintenance has no job of its own.
 */
const leaderboardReconcileDaily = onSchedule(
  {
    schedule: 'every day 03:30',
    timeZone: BODYWEIGHT_TZ,
    retryCount: 1,
    timeoutSeconds: 540,
  },
  async () => {
    await runDailyLeaderboardMaintenance(Date.now());
  },
);

module.exports = {
  QUEUE_COLLECTION,
  MONTHLY_COLLECTION,
  monthlyRef,
  rollMonthlySnapshots,
  leaderboardOnPublicProfileWrite,
  leaderboardOnShowcaseWrite,
  leaderboardOnVisibilityWrite,
  handleShowcaseWrite,
  handleVisibilityWrite,
  withdrawUser,
  medalSnapshotNames,
  isBoardPeriod,
  refreshAllTimeForUser,
  refreshCurrentIdentity,
  leaderboardReconcileDaily,
  runDailyLeaderboardMaintenance,
  handlePublicProfileWrite,
  leaderboardStore,
  applyRequestForUser,
  applyOrEnqueue,
  applyForWorkout,
  applyForWeighIn,
  applyForRange,
  enqueueRecalc,
  ensurePeriods,
  currentPeriodKey,
  reconcileDeps,
  weighInRange,
  daysCol,
  stateRef,
  periodRef,
  entryRef,
  queueRef,
};
