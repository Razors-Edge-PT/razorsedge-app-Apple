// Firestore adapter for the profile showcase projection, plus the always-on
// workout trigger and the reusable per-athlete rebuild used by the backfill.
//
// Documents (see showcase/store.js for the full contract):
//   users/{uid}/showcase/state
//   users/{uid}/showcaseDays/{slot}__{dateKey}
//   users_showcase/{uid}.profileShowcaseV1
//
// V2 — categories and RE Points (see showcase/store_v2.js), maintained BESIDE
// V1 by the same triggers:
//   users/{uid}/showcase/stateV2
//   users/{uid}/showcase/v2/days/{category}__{slot}__{dateKey}
//   users_showcase/{uid}.profileShowcaseV2
//
// ── Where the published snapshots live ──────────────────────────────────────
// users_showcase/{uid} is readable only by the owner, confirmed friends,
// the support override holder, an assigned coach and the super admin
// (firestore.rules). The snapshots used to live on users_public/{uid}, which
// EVERY signed-in account can read, so a non-friend could fetch another
// athlete's derived training achievements directly. users_public keeps the
// public identity (username, avatar, bio) that search and the social screens
// need.
//
// Transition: builds before 1.7.58 read the snapshots from users_public.
// While MIRROR_SHOWCASE_TO_USERS_PUBLIC is true every snapshot write is also
// mirrored there, and reads fall back to that legacy field for athletes not
// yet copied by scripts/migrate_profile_showcase_private.js. The cutover —
// mirror off, legacy fields stripped — is documented in that script.
//
// Each snapshot write sets ONE key with mergeFields. It cannot disturb
// rePoints*, avatar, bio or any other field, which is what keeps the rolling
// 12-month RE / GoodLift calculation and this lifetime projection from ever
// overwriting each other.

'use strict';

const { onDocumentWritten, onDocumentUpdated } = require('firebase-functions/v2/firestore');
const { parseWeightUnit, WEIGHT_UNIT_FIELD } = require('./weight_unit');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');

const {
  applyWorkoutDay,
  rebuildPage,
  publishRebuilt,
  refreshBodyweight,
  dayDocId,
} = require('./store');
const {
  applyWorkoutDayV2,
  refreshV2,
  dayDocIdV2,
} = require('./store_v2');
const {
  rebuildStep,
  runRebuildToCompletion,
  isActive: isJobActive,
  Status: JobStatus,
} = require('./rebuild_job');
const { PROFILE_SHOWCASE_SCHEMA } = require('./reducer');
const { PROFILE_SHOWCASE_V2_SCHEMA, RE_SLOT_ORDER } = require('./reducer_v2');
const { scoringSexOf } = require('./re_points');
const { SLOT_ORDER } = require('./big_five');
const {
  BODYWEIGHT_QUERY_LIMIT,
  bodyweightCutoffMillis,
  pickBodyweightAsOf,
  weightEntryOfDoc: weightEntryOf,
  weighInSinceDateKey,
} = require('./bodyweight');

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Up to [limit] DATE-KEYED workouts with id >= [fromDateKey], in id order, as
 * [[dateKey, data, savedMs]] (savedMs: when that version was committed).
 *
 * Workout ids are mostly date keys, but legacy auto-ids ("0RmEOT…", "4b40…")
 * share the collection and sort INSIDE any documentId range starting with a
 * digit. A single `.limit(n)` query therefore returns fewer than n date-keyed
 * rows while more remain — which a caller paging by "short page = end" reads
 * as the end of history. This scans raw ids (startAfter the last raw id) until
 * it has [limit] date-keyed rows or the collection is exhausted.
 */
async function dateKeyedWorkouts(reader, uid, fromDateKey, limit) {
  const out = [];
  const RAW_PAGE = Math.max(limit, 25);
  let after = null;
  for (;;) {
    let q = userRef(uid)
      .collection('workouts')
      .where(admin.firestore.FieldPath.documentId(), '>=', fromDateKey || '0000-00-00')
      .where(admin.firestore.FieldPath.documentId(), '<=', '9999-99-99')
      .orderBy(admin.firestore.FieldPath.documentId())
      .limit(RAW_PAGE);
    if (after) q = q.startAfter(after);
    const snap = await reader.query(q);
    for (const d of snap.docs) {
      if (!DATE_KEY_RE.test(d.id)) continue;
      // [dateKey, data, the commit time of this version] (closing.js)
      out.push([d.id, d.data(), require('../leaderboard/board_formula').clock.commitMs(d.updateTime)]);
      if (out.length >= limit) return out;
    }
    if (snap.size < RAW_PAGE) return out;
    after = snap.docs[snap.docs.length - 1].id;
  }
}

/**
 * The RE Points leaderboard module, required lazily: it builds on this one
 * (its store reads V2 through bufferedStore), so a top-level require would be
 * circular.
 */
function leaderboard() {
  return require('../leaderboard/firestore_store');
}

const SNAPSHOT_FIELD = 'profileShowcaseV1';
const SNAPSHOT_V2_FIELD = 'profileShowcaseV2';

/**
 * The friend-gated home of both published snapshots (see the header).
 *
 * The name is load-bearing: `users_showcase/{uid}` sorts AFTER
 * `users/{uid}/...`, exactly as `users_public/{uid}` did, so the showcase
 * transactions still acquire their document locks in key order (state and
 * days first, then the snapshot). A name sorting before `users/` (such as
 * `profileShowcases`) made concurrent workout writes for one athlete wait out
 * the lock timeout instead of aborting and retrying at once — measured in the
 * emulator as 5–7 failures in 15 runs of the concurrency specs, against 0.
 */
const SHOWCASE_COLLECTION = 'users_showcase';

/**
 * While true, each snapshot write is also mirrored onto users_public for
 * installed builds that predate users_showcase. Turning it off is step 3 of
 * the cutover in scripts/migrate_profile_showcase_private.js.
 */
const MIRROR_SHOWCASE_TO_USERS_PUBLIC = true;

function db() {
  return admin.firestore();
}

function userRef(uid) {
  return db().collection('users').doc(uid);
}

function stateRef(uid) {
  return userRef(uid).collection('showcase').doc('state');
}

function daysCol(uid) {
  return userRef(uid).collection('showcaseDays');
}

function publicRef(uid) {
  return db().collection('users_public').doc(uid);
}

function showcaseRef(uid) {
  return db().collection(SHOWCASE_COLLECTION).doc(uid);
}

/**
 * The published [field] of [uid]: users_showcase first, then — only while
 * that document does not hold it yet (an athlete the migration has not
 * copied) — the legacy users_public field. Folds build on the prior snapshot,
 * so reading nothing for an unmigrated athlete would publish a showcase that
 * silently lost every lift the change did not touch.
 */
async function readSnapshotField(reader, uid, field) {
  const snap = await reader.get(showcaseRef(uid));
  const data = snap.exists ? snap.data() : null;
  if (data && data[field]) return data[field];
  const legacy = await reader.get(publicRef(uid));
  const old = legacy.exists ? legacy.data() : null;
  return old && old[field] ? old[field] : null;
}

/** The athlete's rebuild job (server-only, see rebuild_job.js). */
function jobRef(uid) {
  return db().collection('profileRebuildJobs').doc(uid);
}

function stateV2Ref(uid) {
  return userRef(uid).collection('showcase').doc('stateV2');
}

function daysV2Col(uid) {
  return userRef(uid).collection('showcase').doc('v2').collection('days');
}

/**
 * Where one projection lives. The V1 layout is the original one; the V2
 * layout nests its days under showcase/, which the rules already reserve for
 * the server.
 */
const LAYOUT_V1 = {
  snapshotField: SNAPSHOT_FIELD,
  stateRef,
  daysCol,
  dayDocId,
  slots: SLOT_ORDER,
};

const LAYOUT_V2 = {
  snapshotField: SNAPSHOT_V2_FIELD,
  stateRef: stateV2Ref,
  daysCol: daysV2Col,
  dayDocId: dayDocIdV2,
  slots: RE_SLOT_ORDER,
};

/**
 * The few most recent weigh-ins that could be the bodyweight for a lift on
 * [dateKey]. Read-only; the exact choice is pickBodyweightAsOf's.
 */
function bodyweightQuery(uid, dateKey) {
  return userRef(uid)
    .collection('weights')
    .where(
      'timestamp',
      '<',
      admin.firestore.Timestamp.fromMillis(bodyweightCutoffMillis(dateKey)),
    )
    .orderBy('timestamp', 'desc')
    .limit(BODYWEIGHT_QUERY_LIMIT);
}

/**
 * Buffered Firestore store, shared by the plain (batched) and the
 * TRANSACTIONAL adapters below.
 *
 * `reader` abstracts the only difference between them:
 *   plain        reads go straight to Firestore, writes commit in batches
 *   transaction  reads go through tx.get / tx.getAll, writes apply to the tx
 *
 * ── Why reads are overlaid with the pending buffer ──────────────────────────
 * Writes accumulate rather than committing one document at a time, so a read
 * issued AFTER a queued write would otherwise see the pre-write value. That
 * matters on the rebuild path: applyWorkoutDay writes the changed day
 * contributions and then calls listDaysForSlot() to re-fold the slot. Without
 * the overlay that fold reads the days as they were BEFORE the edit, and the
 * published snapshot lags one workout write behind the day documents it is
 * supposedly derived from.
 *
 * The in-memory store used by the unit tests never had this problem, because
 * its setDay() writes immediately — which is exactly why the divergence was
 * invisible to them. The overlay makes both adapters behave identically.
 */
function bufferedStore(uid, reader, layout) {
  const L = layout || LAYOUT_V1;
  const FIELD = L.snapshotField;
  const pending = new Map(); // ref path -> { ref, data, op }
  // dayDocId -> contribution, or null for a queued delete.
  const dayOverlay = new Map();
  // For the closing window (leaderboard/closing.js): the dates whose day
  // contributions this store changes, and the workouts it listed.
  const touched = new Set();
  const listed = new Map();
  let snapshotCache;
  let snapshotLoaded = false;
  let stateCache;
  let stateLoaded = false;
  let jobCache;
  let jobLoaded = false;

  function queueSet(ref, data, options) {
    pending.set(ref.path, { ref, data, op: 'set', options: options || { merge: true } });
  }
  function queueDelete(ref) {
    pending.set(ref.path, { ref, op: 'delete' });
  }

  return {
    async getState() {
      if (!stateLoaded) {
        const snap = await reader.get(L.stateRef(uid));
        stateCache = snap.exists ? snap.data() : null;
        stateLoaded = true;
      }
      return stateCache;
    },
    async setState(next) {
      stateCache = Object.assign({}, next);
      stateLoaded = true;
      queueSet(
        L.stateRef(uid),
        Object.assign({}, next, {
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }),
      );
    },
    async getSnapshot() {
      if (!snapshotLoaded) {
        snapshotCache = await readSnapshotField(reader, uid, FIELD);
        snapshotLoaded = true;
      }
      return snapshotCache;
    },
    async setSnapshot(next) {
      snapshotCache = next;
      snapshotLoaded = true;
      const payload = {};
      payload[FIELD] = Object.assign({}, next, {
        updatedAtMs: Date.now(),
      });
      // mergeFields, NOT merge.
      //
      // { merge: true } deep-merges maps, so an omitted key survives instead of
      // being removed. snapshotFromLifts() omits a lift that has no surviving
      // day, which means a plain merge could never take an achievement DOWN:
      // delete the last bench workout and the bench record stays on the public
      // profile forever, proving something the athlete no longer has any data
      // for.
      //
      // mergeFields replaces the WHOLE value at profileShowcaseV1 while
      // leaving every neighbouring field — rePoints*, avatar, bio, username —
      // completely untouched, which is the exact semantic this mirror needs.
      queueSet(showcaseRef(uid), payload, { mergeFields: [FIELD] });
      if (MIRROR_SHOWCASE_TO_USERS_PUBLIC) {
        queueSet(publicRef(uid), payload, { mergeFields: [FIELD] });
      }
    },
    async getDaysForDate(dateKey) {
      const refs = L.slots.map((slot) => L.daysCol(uid).doc(L.dayDocId(slot, dateKey)));
      const snaps = await reader.getAll(refs);
      const out = {};
      snaps.forEach((snap, i) => {
        if (snap.exists) out[L.slots[i]] = snap.data();
      });
      // Queued writes win over what is still stored.
      for (const slot of L.slots) {
        const id = L.dayDocId(slot, dateKey);
        if (!dayOverlay.has(id)) continue;
        const queued = dayOverlay.get(id);
        if (queued === null) delete out[slot];
        else out[slot] = queued;
      }
      return out;
    },
    /**
     * Every day contribution of [slot] (deterministic order). With [limit]
     * at most that many are read — enough for a caller to detect "more than
     * it may fold in place".
     */
    async listDaysForSlot(slot, limit) {
      let q = L.daysCol(uid).where('slot', '==', slot);
      if (limit) q = q.limit(limit);
      const snap = await reader.query(q);
      const byDate = new Map();
      for (const d of snap.docs) byDate.set(d.id, d.data());
      for (const [id, queued] of dayOverlay) {
        if (queued === null) {
          if (byDate.has(id)) byDate.delete(id);
        } else if (queued.slot === slot) {
          byDate.set(id, queued);
        }
      }
      const out = [...byDate.values()];
      // Deterministic order so the fold cannot depend on Firestore read order.
      out.sort((a, b) => (a.dateKey < b.dateKey ? -1 : a.dateKey > b.dateKey ? 1 : 0));
      return out;
    },
    /** Day contributions with since <= dateKey < until (until null = open). */
    async listDaysInRange(since, until, limit) {
      let q = L.daysCol(uid).where('dateKey', '>=', since || '');
      if (until) q = q.where('dateKey', '<', until);
      q = q.orderBy('dateKey');
      if (limit) q = q.limit(limit);
      const snap = await reader.query(q);
      const byId = new Map();
      for (const d of snap.docs) byId.set(d.id, d.data());
      for (const [id, queued] of dayOverlay) {
        if (queued === null) byId.delete(id);
        else if (queued.dateKey >= (since || '') && (!until || queued.dateKey < until)) byId.set(id, queued);
      }
      const out = [...byId.values()];
      out.sort((a, b) =>
        a.dateKey < b.dateKey ? -1 : a.dateKey > b.dateKey ? 1 : a.slot < b.slot ? -1 : 1);
      return limit ? out.slice(0, limit) : out;
    },
    async setDay(slot, dateKey, day) {
      touched.add(dateKey);
      dayOverlay.set(L.dayDocId(slot, dateKey), day);
      queueSet(L.daysCol(uid).doc(L.dayDocId(slot, dateKey)), day, {});
    },
    async deleteDay(slot, dateKey) {
      touched.add(dateKey);
      dayOverlay.set(L.dayDocId(slot, dateKey), null);
      queueDelete(L.daysCol(uid).doc(L.dayDocId(slot, dateKey)));
    },
    /** The dates whose day contributions this store has changed. */
    touchedDates: () => [...touched].sort(),
    /** { data, savedMs } of a workout this store listed, or undefined. */
    listedWorkout: (dateKey) => listed.get(dateKey),
    // The raw users/{uid}.sex value (V2 scoring input; never published).
    async getScoringSex() {
      const snap = await reader.get(userRef(uid));
      const data = snap.exists ? snap.data() : null;
      return data && data.sex !== undefined ? data.sex : null;
    },
    /** True when a date-keyed workout other than [dateKey] exists (≤ 2 reads). */
    async hasOtherWorkouts(dateKey) {
      const rows = await dateKeyedWorkouts(reader, uid, '', 2);
      return rows.some(([id]) => id !== dateKey);
    },
    /**
     * Up to [limit] date-keyed workouts with id >= [fromDateKey], in date
     * order, as [[dateKey, data]]. The rebuild job's page source.
     */
    async listWorkoutsFrom(fromDateKey, limit) {
      const rows = await dateKeyedWorkouts(reader, uid, fromDateKey, limit);
      for (const [dateKey, data, savedMs] of rows) listed.set(dateKey, { data, savedMs });
      return rows;
    },
    // ── Rebuild job (profileRebuildJobs/{uid}; see rebuild_job.js) ──
    async getRebuildJob() {
      if (!jobLoaded) {
        const snap = await reader.get(jobRef(uid));
        jobCache = snap.exists ? snap.data() : null;
        jobLoaded = true;
      }
      return jobCache;
    },
    async requestRebuild(request) {
      const { mergeRebuildRequest } = require('./rebuild_job');
      const next = mergeRebuildRequest(await this.getRebuildJob(), request, Date.now());
      jobCache = next;
      queueSet(jobRef(uid), next, {});
    },
    /**
     * Starts the whole rebuild again as a new job, even if one is running. An
     * ordinary request would be merged into that job, which may already have
     * read past a workout that has just changed.
     */
    async restartRebuild(reason) {
      const { newJob } = require('./rebuild_job');
      const next = newJob(await this.getRebuildJob(), { mode: 'full', reason }, Date.now());
      jobCache = next;
      queueSet(jobRef(uid), next, {});
    },
    async noteRebuildTouch(touch) {
      const { noteTouch } = require('./rebuild_job');
      const next = noteTouch(await this.getRebuildJob(), touch, Date.now());
      jobCache = next;
      if (next) queueSet(jobRef(uid), next, {});
    },
    async getBodyweightAsOf(dateKey) {
      const q = await reader.query(bodyweightQuery(uid, dateKey));
      return pickBodyweightAsOf(q.docs.map(weightEntryOf), dateKey);
    },
    /**
     * As-of bodyweights for many dates with a BOUNDED window read: the few
     * weigh-ins just before the earliest date, plus every weigh-in between the
     * earliest and the latest date. Every weigh-in that can be the as-of value
     * of one of the dates is in one of the two reads.
     */
    async getBodyweightAsOfMany(dateKeys) {
      const out = new Map();
      if (!dateKeys.length) return out;
      const sorted = [...new Set(dateKeys)].sort();
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      const before = await reader.query(bodyweightQuery(uid, first));
      let within = { docs: [] };
      if (last > first) {
        within = await reader.query(
          userRef(uid)
            .collection('weights')
            .where('timestamp', '>=', admin.firestore.Timestamp.fromMillis(bodyweightCutoffMillis(first)))
            .where('timestamp', '<', admin.firestore.Timestamp.fromMillis(bodyweightCutoffMillis(last))),
        );
      }
      const entries = [...before.docs, ...within.docs].map(weightEntryOf);
      for (const d of sorted) out.set(d, pickBodyweightAsOf(entries, d));
      return out;
    },
    async bodyweightsForDates(dateKeys) {
      return this.getBodyweightAsOfMany(dateKeys);
    },
    async flush() {
      const ops = [...pending.values()];
      pending.clear();
      dayOverlay.clear();
      await reader.commit(ops);
    },
  };
}

/** Reads straight from Firestore; writes commit in bounded batches. */
function plainReader() {
  return {
    get: (ref) => ref.get(),
    getAll: (refs) => db().getAll(...refs),
    query: (q) => q.get(),
    async commit(ops) {
      const CHUNK = 400;
      for (let i = 0; i < ops.length; i += CHUNK) {
        const batch = db().batch();
        for (const op of ops.slice(i, i + CHUNK)) {
          if (op.op === 'delete') batch.delete(op.ref);
          else batch.set(op.ref, op.data, op.options);
        }
        await batch.commit();
      }
    },
  };
}

/**
 * Reads and writes inside ONE Firestore transaction.
 *
 * Every read is issued before any write, which is the transaction contract:
 * applyWorkoutDay only ever queues writes into the buffer, and flush() is what
 * finally hands them to the transaction.
 */
function transactionReader(tx) {
  return {
    get: (ref) => tx.get(ref),
    getAll: (refs) => tx.getAll(...refs),
    query: (q) => tx.get(q),
    async commit(ops) {
      for (const op of ops) {
        if (op.op === 'delete') tx.delete(op.ref);
        else tx.set(op.ref, op.data, op.options);
      }
    },
  };
}

/** The transactional store. Used by the always-on trigger. */
function transactionalStore(uid, tx) {
  return bufferedStore(uid, transactionReader(tx));
}

/** The batched V2 store. Used by the offline V2 backfill. */
function firestoreStoreV2(uid) {
  return bufferedStore(uid, plainReader(), LAYOUT_V2);
}

/** The transactional V2 store. Used by the always-on triggers. */
function transactionalStoreV2(uid, tx) {
  return bufferedStore(uid, transactionReader(tx), LAYOUT_V2);
}

// ── A release that has been replaced ────────────────────────────────────────
// Once another release is approved (leaderboard/board_formula.js), this one
// must not write private scoring data: it would put back an old formula that
// the current release has already moved on from. Every transaction that writes
// any of it calls assertMayWritePrivate() first.
//
// The training that started the trigger must still be scored, so the trigger:
//   1. starts a full rebuild, which the current release's worker picks up;
//   2. fails. Its event is then retried, and reaches the current release once
//      this function has been updated. That also updates V1.
//
// With no positive authority (missing, damaged or disagreeing), nothing is
// written and nothing is handed over: the trigger fails and its event is
// retried. The workout itself is untouched, so nothing is lost.

/**
 * Throws if this release may not write private scoring data: it has been
 * replaced (`superseded`), or the authority is not positive (`indeterminate`).
 * Call it before any other read.
 */
function assertMayWritePrivate(reader) {
  return require('../leaderboard/board_formula').assertMayWritePrivate(reader);
}

/** Step 1 above, when [failure] says this release has been replaced. */
async function handOverIfSuperseded(uid, failure) {
  if (!failure || !failure.superseded) return;
  await db().runTransaction(async (tx) => {
    const store = transactionalStoreV2(uid, tx);
    await store.restartRebuild('superseded');
    await store.flush();
  });
  logger.error('a replaced release handed an athlete over', { uid, error: failure.message });
}

/**
 * The workout of [dateKey] as it is NOW, read through [reader] (CR04.a): the
 * latest committed version, or null once it is deleted. Every workout
 * transaction derives from this, never from the event that started it. A
 * duplicate, delayed or reordered delivery then converges on the latest
 * training, and a deleted workout can never come back.
 */
async function currentWorkout(reader, uid, dateKey) {
  const stored = await storedWorkout(reader, uid, dateKey);
  return stored ? stored.data : null;
}

/** { data, savedMs } of the workout as stored now, or null once deleted. */
async function storedWorkout(reader, uid, dateKey) {
  const snap = await reader.get(userRef(uid).collection('workouts').doc(dateKey));
  return snap.exists ? { data: snap.data(), savedMs: guard().clock.commitMs(snap.updateTime) } : null;
}

function guard() {
  return require('../leaderboard/board_formula');
}
function closing() {
  return require('../leaderboard/closing');
}

/**
 * What a workout event tells the closing window (leaderboard/closing.js): its
 * own commit time, and the versions before and after it with theirs. Null
 * for a call that is not an event.
 */
function workoutEventInfo(event) {
  if (!event || !event.data) return null;
  const side = (snap) => (snap && snap.exists
    ? { data: snap.data(), savedMs: snap.updateTime ? guard().clock.commitMs(snap.updateTime) : null }
    : null);
  return {
    timeMs: closing().eventMs(event),
    before: side(event.data.before),
    after: side(event.data.after),
  };
}

/**
 * V2 counterpart of applyWorkoutDayTransactionally (its own transaction).
 * [_delivered] is the event's copy. It is never scored: the current workout
 * is (currentWorkout). [event], when there is one, is the trigger's event:
 * after a month's deadline it tells the closing window which version was the
 * last one saved before it (leaderboard/closing.js).
 */
async function applyWorkoutDayV2Transactionally(uid, dateKey, _delivered, event) {
  return db().runTransaction(async (tx) => {
    const reader = transactionReader(tx);
    // The time is read again by every attempt (CR02.b).
    const nowMs = guard().clock.now();
    const scoring = await assertMayWritePrivate(reader);
    const stored = await storedWorkout(reader, uid, dateKey);
    // Reads the state this change is about to replace, before it is applied.
    const closingWindow = closing().closingHandler(reader, uid, scoring, nowMs);
    await closingWindow.workoutChange(dateKey, stored, workoutEventInfo(event));
    const store = transactionalStoreV2(uid, tx);
    const result = await applyWorkoutDayV2(store, dateKey, stored ? stored.data : null,
      { sourceMs: stored ? stored.savedMs : null });
    const record = closingWindow.commit();
    if (record) tx.set(record.ref, record.data, record.options);
    await store.flush();
    return result;
  });
}

/**
 * Runs store_v2.refreshV2 for one athlete inside a transaction.
 * options.closingInput, from a weigh-in or sex trigger, is
 *   { kind, timeMs, affects(periodKey), pre }
 * and tells a month's closing window about a change saved after its
 * deadline, before that change is applied (leaderboard/closing.js).
 */
async function refreshV2Transactionally(uid, options) {
  const opts = options || {};
  return db().runTransaction(async (tx) => {
    const reader = transactionReader(tx);
    const nowMs = guard().clock.now();
    const scoring = await assertMayWritePrivate(reader);
    const closingWindow = closing().closingHandler(reader, uid, scoring, nowMs);
    const input = opts.closingInput || (opts.sex
      ? { kind: 'sex', timeMs: null }
      : { kind: 'weigh-in', timeMs: null, affects: (p) => !opts.sinceDateKey || opts.sinceDateKey <= `${p}-31` });
    await closingWindow.inputChange(input.kind, input, input.affects || null);
    const store = transactionalStoreV2(uid, tx);
    const refreshOptions = Object.assign({}, opts);
    delete refreshOptions.closingInput;
    const result = await refreshV2(store, refreshOptions);
    const record = closingWindow.commit();
    if (record) tx.set(record.ref, record.data, record.options);
    await store.flush();
    return result;
  });
}

/**
 * Applies ONE workout day to ONE athlete's projection inside a single
 * Firestore transaction.
 *
 * ── Why a transaction and not a batch ───────────────────────────────────────
 * The projection is a READ-MODIFY-WRITE: the trigger reads the published
 * snapshot, folds one day into it, and writes the whole snapshot back. A batch
 * makes the WRITES atomic but does nothing about the read, so two trigger
 * instances for the same athlete — a squat day and a bench day landing
 * together, or an original delivery racing its own retry — can both read the
 * same snapshot, each fold in only their own lift, and each write the result.
 * The second commit wins and the first athlete's lift is silently gone from
 * users_public, even though its showcaseDays document is sitting right there.
 *
 * A transaction makes the read part of the atomic unit. Firestore aborts and
 * REPLAYS the losing attempt against the committed state, so the replay folds
 * its day into a snapshot that already contains the other one and both lifts
 * survive. Contention is per-athlete, and two workouts for the same athlete in
 * the same instant is rare, so the retry cost is negligible.
 *
 * Idempotency is unchanged and still carries the retry safety: document ids
 * are deterministic and every value is derived only from the surviving workout
 * days, so a duplicate delivery converges on the identical result rather than
 * double-counting.
 *
 * ── Why the current workout, not the event's copy ───────────────────────────
 * An event carries the workout as it was when it was saved. A delayed or
 * retried delivery of an older save, arriving after a newer one, would put the
 * older training back; one arriving after a deletion would bring the workout
 * back. Reading the workout inside this transaction makes every delivery, in
 * any order and any number of times, write the latest committed training
 * (CR04.a). [_delivered] is ignored for that reason.
 */
async function applyWorkoutDayTransactionally(uid, dateKey, _delivered) {
  return db().runTransaction(async (tx) => {
    const reader = transactionReader(tx);
    await assertMayWritePrivate(reader);
    // The current workout, never the delivered copy (currentWorkout).
    const workoutData = await currentWorkout(reader, uid, dateKey);
    const store = transactionalStore(uid, tx);
    const result = await applyWorkoutDay(store, dateKey, workoutData);
    // Hands the buffered writes to the transaction. Nothing was written to it
    // before this point, so every read above happened first.
    await store.flush();
    return result;
  });
}

/**
 * ALWAYS-ON lifetime Big Five projection. Runs for every user, with no Coach
 * Mode enrolment check — coachAnalytics has its own, separately gated trigger.
 *
 * retry: true is safe because every path is deterministic and idempotent
 * (deterministic document ids, content derived only from the surviving
 * workout days), so at-least-once delivery cannot corrupt the projection.
 */
const showcaseOnWorkoutWrite = onDocumentWritten(
  { document: 'users/{uid}/workouts/{workoutId}', retry: true },
  async (event) => {
    const uid = event.params.uid;
    const workoutId = event.params.workoutId;
    if (!DATE_KEY_RE.test(workoutId)) return; // only date-keyed workout docs

    const after = event.data && event.data.after && event.data.after.exists
      ? event.data.after.data()
      : null;
    let failure = null;
    try {
      const result = await applyWorkoutDayTransactionally(uid, workoutId, after);
      if (result.changed) {
        logger.info('showcase updated', {
          uid,
          dateKey: workoutId,
          path: result.path,
          slots: result.slots,
        });
      }
    } catch (err) {
      logger.error('showcaseOnWorkoutWrite failed', { uid, workoutId, error: err });
      failure = failure || err;
    }
    // V2 (categories + RE Points) beside V1, in its own transaction so neither
    // projection's contention or failure can hold the other back. Both are
    // idempotent, so the retry a failure triggers is a no-op for the one that
    // succeeded.
    let v2Result = null;
    try {
      v2Result = await applyWorkoutDayV2Transactionally(uid, workoutId, after, event);
      if (v2Result.changed) {
        logger.info('showcase V2 updated', {
          uid,
          dateKey: workoutId,
          path: v2Result.path,
          slots: v2Result.slots,
        });
      }
    } catch (err) {
      logger.error('showcaseOnWorkoutWrite V2 failed', { uid, workoutId, error: err });
      failure = failure || err;
    }
    // The RE Points leaderboard is derived from the V2 day contributions, so it
    // has work to do only when V2 changed — autosaves that change nothing cost
    // nothing. A failure here is queued for the daily reconciliation.
    // A 'queued' result means a rebuild job owns this athlete right now; the
    // job re-scores the leaderboard itself, so nothing is done here.
    if (v2Result && v2Result.changed && v2Result.path !== 'queued') {
      try {
        await leaderboard().applyForWorkout(uid, workoutId);
      } catch (err) {
        logger.error('showcaseOnWorkoutWrite leaderboard failed', { uid, workoutId, error: err });
        failure = failure || err;
      }
    }
    await handOverIfSuperseded(uid, failure);
    if (failure) throw failure;
  },
);

/**
 * Keeps Chin-Up records in step with the athlete's weigh-ins.
 *
 * A Chin-Up set is ranked at the weigh-in for THAT lift's date. A weigh-in
 * logged afterwards for that date or earlier — the common "trained, then
 * weighed in" morning, or a back-filled week — changes that bodyweight without
 * any workout being written, and with it the set's total load, its E1RM and
 * possibly which set holds the record.
 *
 * Transactional for the same reason the workout trigger is: both write
 * profileShowcaseV1 and the Chin-Up day documents, and a read-modify-write
 * that raced the other could republish a record the workout trigger had just
 * replaced.
 *
 * Idempotent and loop-free: it re-derives everything from the current
 * weigh-ins, writes only what changed, and never writes a weights document,
 * so it cannot re-trigger itself.
 */
async function refreshBodyweightTransactionally(uid, options) {
  return db().runTransaction(async (tx) => {
    await assertMayWritePrivate(transactionReader(tx));
    const store = transactionalStore(uid, tx);
    const result = await refreshBodyweight(store, options);
    // Every read above happened before this hands the writes to the tx.
    await store.flush();
    return result;
  });
}

/**
 * What a weigh-in event tells the closing window (leaderboard/closing.js): its
 * time, the dates it can change, and the weigh-in as it was before it.
 */
function weighInClosingInput(event, range) {
  const before = event.data && event.data.before;
  const r = range || {};
  return {
    kind: 'weigh-in',
    timeMs: closing().eventMs(event),
    affects: (p) => (!r.sinceDateKey || r.sinceDateKey <= `${p}-31`) && (!r.untilDateKey || r.untilDateKey > `${p}-01`),
    pre: {
      weighIn: {
        id: event.params.weightId,
        before: before && before.exists ? weightEntryOf(before) : null,
        beforeSavedMs: before && before.exists && before.updateTime ? guard().clock.commitMs(before.updateTime) : null,
      },
    },
  };
}

const showcaseOnWeightWrite = onDocumentWritten(
  { document: 'users/{uid}/weights/{weightId}', retry: true },
  async (event) => {
    const uid = event.params.uid;
    const since = weighInSinceDateKey(event);
    let failure = null;
    // The dates this weigh-in can re-score: [since, until) where until is the
    // next recorded weigh-in day after it (open-ended when there is none).
    let range = { sinceDateKey: since || '' };
    try {
      range = await leaderboard().weighInRange(uid, event);
    } catch (err) {
      logger.warn('showcaseOnWeightWrite range lookup failed; using open range', { uid, error: err });
    }
    try {
      const result = await refreshBodyweightTransactionally(
        uid,
        since ? { sinceDateKey: since } : undefined,
      );
      if (result.changed) {
        logger.info('showcase bodyweight refreshed', { uid, slots: result.slots });
      }
    } catch (err) {
      logger.error('showcaseOnWeightWrite failed', {
        uid,
        weightId: event.params.weightId,
        error: err,
      });
      failure = failure || err;
    }
    // V2: a weigh-in moves the bodyweight EVERY exercise is scored at, for
    // each day in its range — not only the bodyweight-loaded ones.
    let v2Weigh = null;
    try {
      v2Weigh = await refreshV2Transactionally(uid, Object.assign({ bodyweight: true }, range, {
        closingInput: weighInClosingInput(event, range),
      }));
      if (v2Weigh.changed) {
        logger.info('showcase V2 bodyweight refreshed', { uid, slots: v2Weigh.slots });
      }
    } catch (err) {
      logger.error('showcaseOnWeightWrite V2 failed', {
        uid,
        weightId: event.params.weightId,
        error: err,
      });
      failure = failure || err;
    }
    // Leaderboard: every date whose as-of bodyweight the weigh-in can change —
    // for every exercise, not only the bodyweight-loaded ones. Runs after the
    // V2 refresh so bodyweight-loaded days are already re-ranked.
    if (!failure && !(v2Weigh && v2Weigh.path === 'queued')) {
      try {
        await leaderboard().applyForRange(uid, range, 'weigh-in');
      } catch (err) {
        logger.error('showcaseOnWeightWrite leaderboard failed', { uid, error: err });
        failure = failure || err;
      }
    }
    await handOverIfSuperseded(uid, failure);
    if (failure) throw failure;
  },
);

/**
 * Re-scores V2 RE Points when the athlete's scoring sex changes, and refreshes
 * the optional age-adjusted leaderboard entries and raw-board silver flag when
 * the private birth date (`dob`) changes — a birth-date correction can change
 * age-adjusted scores even though raw RE Points do not.
 *
 * users/{uid} is written often (preferences, identity), so this returns
 * before any read unless `sex` changed in a way that changes the coefficient
 * (re_points.scoringSexOf) or `dob` changed. It writes only under
 * users/{uid}/showcase, users_public and leaderboardsAge, never users/{uid}
 * itself, so it cannot re-trigger itself.
 */
const showcaseOnSexChange = onDocumentUpdated(
  { document: 'users/{uid}', retry: true },
  async (event) => {
    const uid = event.params.uid;
    const before = event.data && event.data.before && event.data.before.exists
      ? event.data.before.data() || {}
      : {};
    const after = event.data && event.data.after && event.data.after.exists
      ? event.data.after.data() || {}
      : null;
    if (!after) return;
    const sexChanged = scoringSexOf(before.sex) !== scoringSexOf(after.sex);
    const dobOf = (d) => (d.dob === undefined || d.dob === null ? null : String(d.dob).trim());
    const dobChanged = dobOf(before) !== dobOf(after);
    if (!sexChanged && !dobChanged) return;
    if (sexChanged) {
      try {
        // Every record and every leaderboard day is scored with the coefficient
        // for this sex: one bounded rebuild job (fold + leaderboard) does both.
        const result = await refreshV2Transactionally(uid, {
          sex: true,
          closingInput: { kind: 'sex', timeMs: closing().eventMs(event), pre: { sex: before.sex === undefined ? null : before.sex } },
        });
        logger.info('showcase re-score requested for sex change', { uid, reason: result.reason });
      } catch (err) {
        logger.error('showcaseOnSexChange failed', { uid, error: err });
        await handOverIfSuperseded(uid, err);
        throw err;
      }
    }
    if (dobChanged) {
      try {
        // After a month's deadline, its eligible state keeps the birth date
        // it closed with (leaderboard/closing.js).
        await closing().noteInputChange(uid, 'birth date', {
          timeMs: closing().eventMs(event), pre: { dob: before.dob === undefined ? null : before.dob },
        });
        // The birth date itself is never copied: only derived age entries
        // and the silver set of the two live boards are recomputed.
        await require('../leaderboard/age_firestore').refreshAthleteAge(uid, 'dob-change');
      } catch (err) {
        logger.error('showcaseOnSexChange age refresh failed', { uid, error: err });
        throw err;
      }
    }
  },
);

/**
 * A plain (non-transactional) bodyweight lookup for one athlete, for the
 * backfill: reads the athlete's weigh-ins ONCE and answers every date from
 * them with the same rule the triggers use.
 */
function bodyweightResolver(uid) {
  let entries = null;
  return async (dateKey) => {
    if (entries === null) {
      const q = await userRef(uid).collection('weights').get();
      entries = q.docs.map(weightEntryOf);
    }
    return pickBodyweightAsOf(entries, dateKey);
  };
}

/** Dates per V1 rebuild transaction. At most five contributions each. */
const V1_PAGE_DATES = 40;
const V1_MAX_PASSES = 6;

/**
 * Rebuilds ONE athlete's V1 projection from their workouts, while they train.
 * Never writes a workout, a weigh-in or any media.
 *
 * Each page, and the publish, is one transaction (store.rebuildPage and
 * store.publishRebuilt). Nothing is decided from an earlier read, so a live
 * update made at any point is kept. Stopping part-way is safe: run it again.
 *
 * It repeats until a whole pass changes nothing. One pass is not enough. Until
 * the first publish, the profile is on the previous formula, and the weigh-in
 * trigger skips such a profile. A weigh-in for a page already done would be
 * missed. The second pass starts after that publish, so it sees that weigh-in,
 * and the trigger handles any later one.
 *
 * The clean last pass also proves that the stored contributions equal a fresh
 * replay. `onStep` lets a test change something between transactions.
 */
async function rebuildV1(uid, options) {
  const opts = Object.assign({ pageSize: V1_PAGE_DATES, maxPasses: V1_MAX_PASSES }, options);
  const step = async (name, pass) => {
    if (typeof opts.onStep === 'function') await opts.onStep(name, pass);
  };
  const run = (fn) => db().runTransaction(async (tx) => {
    await assertMayWritePrivate(transactionReader(tx));
    const store = transactionalStore(uid, tx);
    const result = await fn(store);
    await store.flush();
    return result;
  });
  let changed = 0;
  for (let pass = 1; pass <= opts.maxPasses; pass += 1) {
    let from = '';
    let latest = '';
    let workoutDays = 0;
    let changedNow = 0;
    while (from !== null) {
      const start = from;
      const page = await run((store) => rebuildPage(store, start, opts.pageSize));
      changedNow += page.changed;
      workoutDays += page.workoutDays;
      if (page.latestDateKey > latest) latest = page.latestDateKey;
      from = page.next;
      await step('page', pass);
    }
    const published = await run((store) => publishRebuilt(store, latest));
    await step('publish', pass);
    changed += changedNow;
    if (pass > 1 && changedNow === 0 && !published) return { passes: pass, changed, workoutDays };
  }
  throw new Error(`training was still changing after ${opts.maxPasses} passes`);
}

/**
 * The rebuild job I/O for one athlete (rebuild_job.rebuildStep): plain stores
 * for the reads made outside a unit, and a transactional unit that commits a
 * step's writes together with the job — only if the job's generation and step
 * are still the ones the step read.
 */
function rebuildIo(uid) {
  const lbFs = leaderboard();
  const L = require('../leaderboard/store');
  const R = require('../leaderboard/reducer');
  const v2Plain = bufferedStore(uid, plainReader(), LAYOUT_V2);
  return {
    now: () => Date.now(),
    async getJob() {
      const snap = await jobRef(uid).get();
      return snap.exists ? snap.data() : null;
    },
    v2: Object.assign(Object.create(v2Plain), {
      // An unlimited listing for the job (not a trigger): one exercise, paged.
      async listDaysForSlot(slot) {
        const out = [];
        let last = null;
        for (;;) {
          let q = daysV2Col(uid).where('slot', '==', slot).orderBy('dateKey').limit(500);
          if (last) q = q.startAfter(last);
          const page = await q.get();
          for (const d of page.docs) out.push(d.data());
          if (page.size < 500) break;
          last = page.docs[page.docs.length - 1];
        }
        return out;
      },
    }),
    lb: lbFs.leaderboardStore(uid, plainReader()),
    leaderboard: {
      scoreDay: R.scoreDay,
      sameDoc: L.sameDoc,
      recomputeMonth: L.recomputeMonth,
      recomputeDates: L.recomputeDates,
      refreshAllTime: L.refreshAllTime,
      refreshMonthly: L.refreshMonthly,
      LEADERBOARD_FORMULA_VERSION: R.LEADERBOARD_FORMULA_VERSION,
    },
    async unit(expect, fn) {
      return db().runTransaction(async (tx) => {
        const reader = transactionReader(tx);
        const nowMs = guard().clock.now();
        // The job is left exactly as it is, for the current release, and when
        // there is no positive authority.
        const scoring = await assertMayWritePrivate(reader);
        const snap = await tx.get(jobRef(uid));
        const job = snap.exists ? snap.data() : null;
        if (!isJobActive(job) || job.generation !== expect.generation || job.step !== expect.step) {
          return false;
        }
        const v2 = bufferedStore(uid, reader, LAYOUT_V2);
        const lb = lbFs.leaderboardStore(uid, reader);
        const patch = await fn({ v2, lb, job });
        if (!patch) return false;
        // A step that changes a closed month's days does what a trigger would
        // (leaderboard/closing.js). Every read happens before any write.
        const closingWindow = closing().closingHandler(reader, uid, scoring, nowMs);
        for (const d of v2.touchedDates()) {
          const row = v2.listedWorkout(d);
          await closingWindow.workoutChange(d, row === undefined ? await storedWorkout(reader, uid, d) : row, null);
        }
        const record = closingWindow.commit();
        tx.set(jobRef(uid), Object.assign({}, job, patch, {
          step: job.step + 1,
          status: patch.status || JobStatus.RUNNING,
          updatedAtMs: Date.now(),
        }));
        if (record) tx.set(record.ref, record.data, record.options);
        await v2.flush();
        await lb.flush();
        return true;
      });
    },
  };
}

/**
 * The bounded rebuild worker: ONE step per invocation. Each committed step
 * bumps the job's `step`, whose write fires the next invocation, until the job
 * is done or in error. A duplicate or overlapping invocation cannot commit
 * twice (see rebuildIo.unit); a lost one is re-kicked by the daily
 * reconciliation. Runs outside every other trigger's transaction.
 */
const showcaseRebuildWorker = onDocumentWritten(
  { document: 'profileRebuildJobs/{uid}', retry: true, timeoutSeconds: 300, memory: '512MiB' },
  async (event) => {
    const uid = event.params.uid;
    const after = event.data && event.data.after && event.data.after.exists
      ? event.data.after.data()
      : null;
    if (!isJobActive(after)) return;
    const before = event.data && event.data.before && event.data.before.exists
      ? event.data.before.data()
      : null;
    // A touch-only write (a trigger noting a change) does not start a step on
    // its own; a new or advanced step, or a reconciliation kick, does.
    const advanced = !before || before.step !== after.step || before.kick !== after.kick;
    if (!advanced) return;
    const r = await rebuildStep(rebuildIo(uid));
    if (r.error) {
      logger.warn('showcase rebuild step failed', {
        uid,
        phase: r.phase,
        error: String((r.error && r.error.message) || r.error),
      });
    } else if (r.done) {
      logger.info('showcase rebuild finished', { uid });
    }
  },
);

/** Requests a rebuild for [uid] (backfill / admin). Returns the job. */
async function requestRebuildFor(uid, request) {
  return db().runTransaction(async (tx) => {
    const store = bufferedStore(uid, transactionReader(tx), LAYOUT_V2);
    await store.requestRebuild(request);
    const job = await store.getRebuildJob();
    await store.flush();
    return job;
  });
}

/**
 * Drives [uid]'s job to completion from this process (the backfill), with the
 * exact step function the worker runs.
 */
async function runRebuildFor(uid, maxSteps) {
  return runRebuildToCompletion(rebuildIo(uid), maxSteps);
}

/**
 * Publishes the owner's per-exercise weight unit — the ONLY value copied out of
 * their private exerciseSettings — to users_public/{uid}.exerciseWeightUnits,
 * so friends see each exercise in the owner's unit.
 *
 * Only EXPLICIT, valid values that CHANGED in this block write are published
 * ('kg' | 'lb'; anything else is ignored), as one small update, so the owner's
 * last explicit choice per exercise survives a new block that has none. A unit
 * never changes points: nothing is rescored.
 */
function explicitUnitsOf(side) {
  const out = {};
  const d = side && side.exists ? side.data() : null;
  const settings = d && d.exerciseSettings;
  if (!settings || typeof settings !== 'object') return out;
  for (const id of Object.keys(settings)) {
    const s = settings[id];
    if (!s || typeof s !== 'object' || !(WEIGHT_UNIT_FIELD in s)) continue;
    const u = parseWeightUnit(s[WEIGHT_UNIT_FIELD], null);
    if (u && /^[A-Za-z0-9_-]{1,64}$/.test(id)) out[id] = u;
  }
  return out;
}

/** The users_public update for a planned-block write, or null (pure). */
function exerciseUnitUpdate(before, after) {
  const b = explicitUnitsOf(before);
  const a = explicitUnitsOf(after);
  const update = {};
  for (const id of Object.keys(a)) {
    if (b[id] !== a[id]) update[`exerciseWeightUnits.${id}`] = a[id];
  }
  return Object.keys(update).length ? update : null;
}

const showcaseOnExerciseUnitWrite = onDocumentWritten(
  { document: 'users/{uid}/planned_blocks/{blockId}', retry: true },
  async (event) => {
    const uid = event.params.uid;
    const update = exerciseUnitUpdate(event.data && event.data.before, event.data && event.data.after);
    if (!update) return;
    try {
      await publicRef(uid).set({}, { merge: true });
      await publicRef(uid).update(update);
    } catch (err) {
      logger.error('showcaseOnExerciseUnitWrite failed', { uid, error: err });
      throw err;
    }
  },
);

/** Reads the V2 snapshot currently published for [uid]. */
async function readPublishedSnapshotV2(uid) {
  return readSnapshotField(plainReader(), uid, SNAPSHOT_V2_FIELD);
}

/** Reads the snapshot currently published for [uid]. */
async function readPublishedSnapshot(uid) {
  return readSnapshotField(plainReader(), uid, SNAPSHOT_FIELD);
}

module.exports = {
  showcaseOnWorkoutWrite,
  showcaseOnWeightWrite,
  showcaseOnSexChange,
  applyWorkoutDayV2Transactionally,
  refreshV2Transactionally,
  firestoreStoreV2,
  transactionalStoreV2,
  showcaseRebuildWorker,
  showcaseOnExerciseUnitWrite,
  rebuildIo,
  handOverIfSuperseded,
  requestRebuildFor,
  runRebuildFor,
  jobRef,
  readPublishedSnapshotV2,
  exerciseUnitUpdate,
  daysV2Col,
  stateV2Ref,
  SNAPSHOT_V2_FIELD,
  PROFILE_SHOWCASE_V2_SCHEMA,
  LAYOUT_V1,
  LAYOUT_V2,
  bufferedStore,
  plainReader,
  transactionReader,
  userRef,
  applyWorkoutDayTransactionally,
  refreshBodyweightTransactionally,
  weighInSinceDateKey,
  bodyweightResolver,
  transactionalStore,
  rebuildV1,
  readPublishedSnapshot,
  daysCol,
  stateRef,
  publicRef,
  showcaseRef,
  readSnapshotField,
  SHOWCASE_COLLECTION,
  MIRROR_SHOWCASE_TO_USERS_PUBLIC,
  SNAPSHOT_FIELD,
  PROFILE_SHOWCASE_SCHEMA,
  DATE_KEY_RE,
};
