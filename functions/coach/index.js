// Coach bi-weekly check-ins — Firebase-bound layer.
//
// Pure business logic lives in the sibling modules (e1rm, pb_engine,
// coverage, bodyweight, praise, message, draft, enrollment, authz,
// analytics_store, checkin_txns); this file wires it to Firestore, triggers,
// the scheduler and callables. Style follows the existing functions/index.js:
// CommonJS + firebase-functions v2 APIs.
//
// See docs/coach_checkins/COACH_CHECKINS.md for the full schema and design.

'use strict';

const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');
const crypto = require('crypto');

const { E1RM_FORMULA_VERSION } = require('./e1rm');
const cov = require('./coverage');
const adh = require('./adherence');
const bwx = require('./bodyweight');
const { COMPOSITION_VERSION, buildDraftText } = require('./draft');
const enrollment = require('./enrollment');
const provenance = require('./provenance');
const authz = require('./authz');
const {
  dayDocId, applyWorkoutDay, bulkRebuild,
} = require('./analytics_store');
const { summarizeWorkoutDay, hasBodyweightExercise } = require('./pb_engine');
const { makeExerciseTypeResolver } = require('./exercise_types');
const {
  bodyweightCutoffMillis, pickBodyweightAsOf, weightEntryOfDoc, weighInSinceDateKey,
} = require('../showcase/bodyweight');
const {
  TxnError, copyTransaction, undoTransaction, skipTransaction, refreshDraftTransaction,
} = require('./checkin_txns');

try { admin.initializeApp(); } catch (_) {}
const db = admin.firestore();

// v2: bounded exerciseDays storage shape
// v3: dominance-aware lifetime rep-target PBs (a higher-rep set establishes
//     every lower rep target at that weight), strict-improvement E1RM with
//     numeric tolerance, all-time-heaviest and lower-RIR-PB-match streams.
//     Bumping this is the versioned re-bootstrap mechanism: analyticsReady()
//     goes false for every athlete, generateReport() self-heals by claiming a
//     bootstrap, and runBootstrap() wholesale-rebuilds exerciseDays/exercises/
//     events from the untouched raw workout docs — which DELETES the events
//     the old algorithm wrongly created rather than merely ceasing to create
//     new ones. Idempotent: rerunning converges on the same documents.
// v4: rirMatchPB direction corrected. v3 fired on a LOWER logged RIR, which is
//     backwards — RIR is reps-in-reserve, so at the same weight and reps a
//     HIGHER value means the set was easier (evidence of improved strength),
//     while a lower one only means the athlete went closer to failure. The v4
//     re-bootstrap deletes every v3 lower-RIR event and rebuilds the baseline
//     as a monotonically increasing best-RIR.
// v5: bodyweight exercises (Chin-Up, Pull-Up, Dips …) compared on TOTAL load.
//     The legacy workout screen stored bodyweight + added load, WES2 stores the
//     added load alone, and v4 compared the raw numbers — so after an athlete
//     moved to WES2 no bodyweight-exercise PB could fire against their legacy
//     history, and a WES2-only history compared added loads that a weigh-in
//     would later turn into totals. v5 reads every set through the showcase's
//     normalisation boundary at the bodyweight recorded on or before its day,
//     and the re-bootstrap rebuilds those streams from the raw workouts.
// v6: an exercise is bodyweight-loaded when its catalogue `type` is
//     "Body Weight", not only when its id/name is in the hard-coded catalogue
//     — and a bodyweight set's RAW STORED weight of 0 is a real set at
//     "0 kg added", not an unlogged one. v5 dropped every bodyweight-only set
//     before it reached normalisation and read a catalogue-typed bodyweight
//     exercise (one added through the Exercises page) as an ordinary lift, so
//     its stream compared ADDED loads as if they were totals. v6 resolves the
//     catalogue type for historical rows at the analytics store's boundary and
//     rebuilds every affected stream, which is why it needs the version bump:
//     existing summaries/events were derived under the old interpretation and
//     cannot be patched incrementally into the new one.
const ANALYTICS_VERSION = 6;
const VERSIONS = { formulaVersion: E1RM_FORMULA_VERSION, analyticsVersion: ANALYTICS_VERSION };
const DEFAULT_TZ = 'Pacific/Auckland';
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── Small helpers ───────────────────────────────────────────────────────────

const analyticsRef = (uid) => db.collection('coachAnalytics').doc(uid);
/** What had been recorded when the E1RM formula last changed (provenance.js). */
const e1rmBaselineRef = (uid) => analyticsRef(uid).collection('baselines').doc('e1rm');
const coachRef = (coachUid) => db.collection('coachCheckIns').doc(coachUid);
const athleteSettingsRef = (coachUid, athleteUid) =>
  coachRef(coachUid).collection('athletes').doc(athleteUid);
const reportRef = (coachUid, athleteUid, checkpointKey) =>
  coachRef(coachUid).collection('reports').doc(`${athleteUid}_${checkpointKey}`);

const isCoachFor = (coachUid, athleteUid) => authz.isCoachFor(db, coachUid, athleteUid);

function safeTz(tz) {
  return cov.safeTimezone(tz) || DEFAULT_TZ;
}

function todayKeyIn(tz) {
  return cov.localDateKey(new Date(), safeTz(tz));
}

async function coachTimezone(coachUid) {
  const snap = await coachRef(coachUid).get();
  return safeTz(snap.exists ? snap.data().timezone : null);
}

/** Resolve gender/first-name from users/{uid} (never inferred from a name). */
async function resolveAthleteIdentity(athleteUid) {
  const snap = await db.collection('users').doc(athleteUid).get();
  const data = snap.exists ? snap.data() : {};
  let gender = null;
  const sex = typeof data.sex === 'string' ? data.sex.toUpperCase() : null;
  if (sex === 'M') gender = 'male';
  else if (sex === 'F') gender = 'female';
  if (!gender) {
    const pg = data.profile && typeof data.profile.gender === 'string'
      ? data.profile.gender.toLowerCase() : null;
    if (pg === 'male' || pg === 'female') gender = pg;
  }
  const nameSource = firstNonEmpty([data.fullName, data.displayName, data.username]);
  const firstName = nameSource ? String(nameSource).trim().split(/\s+/)[0] : null;
  return { gender, firstName, displayName: nameSource || athleteUid };
}

function firstNonEmpty(values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/** Weigh-in entries from users/{uid}/weights since a cutoff dateKey, with
 *  explicit chronological ordering so same-day/same-TOD duplicates resolve
 *  deterministically to the latest timestamp (matches BodyWeightTracker).
 *  Weigh-ins are stamped at device-local noon; the coach timezone recovers
 *  the intended calendar day. */
async function loadWeightEntries(athleteUid, sinceKey, tz) {
  const [y, m, d] = sinceKey.split('-').map(Number);
  const cutoff = admin.firestore.Timestamp.fromDate(new Date(Date.UTC(y, m - 1, d - 1)));
  const snap = await db.collection('users').doc(athleteUid)
    .collection('weights')
    .where('timestamp', '>=', cutoff)
    .orderBy('timestamp', 'asc')
    .get();
  const entries = [];
  for (const doc of snap.docs) {
    const w = doc.data();
    const ts = w.timestamp;
    if (!ts || typeof ts.toDate !== 'function') continue;
    const weight = Number(w.weight);
    if (!Number.isFinite(weight) || weight <= 0) continue;
    entries.push({
      dateKey: cov.localDateKey(ts.toDate(), safeTz(tz)),
      weightKg: weight,
      tod: (typeof w.tod === 'string' && w.tod.toLowerCase() === 'pm') ? 'pm' : 'am',
      tsMillis: ts.toMillis(),
    });
  }
  return entries;
}

/**
 * The latest recorded weigh-in (any age) as ONE entry — its date AND its own
 * recorded weight/unit — or null when the athlete has no weigh-in history.
 * The same query BodyWeightTracker's "Latest Weight" uses (timestamp desc);
 * the few top documents are read so same-timestamp AM/PM entries resolve
 * explicitly (bwx.pickLatestWeighIn) rather than by chance. Status and the
 * displayed detail both come from this one result. Read failures THROW — a
 * load error is never reported as "no weigh-ins".
 */
async function latestWeighIn(athleteUid, tz) {
  const snap = await db.collection('users').doc(athleteUid)
    .collection('weights')
    .orderBy('timestamp', 'desc')
    .limit(bwx.LATEST_WEIGH_IN_SCAN)
    .get();
  return bwx.pickLatestWeighIn(snap.docs.map(weightEntryOfDoc), safeTz(tz));
}

/** Latest weigh-in dateKey (any age), from latestWeighIn. */
async function latestWeighInKey(athleteUid, tz) {
  const latest = await latestWeighIn(athleteUid, tz);
  return latest ? latest.dateKey : null;
}

/** Live bodyweight numbers as of coach-local today (goal/milestone are
 *  attached later — milestone needs transactional praise state). */
async function liveBodyweightBase(athleteUid, tz, goal) {
  const todayKey = todayKeyIn(tz);
  const entries = await loadWeightEntries(athleteUid, cov.addDaysKey(todayKey, -21), tz);
  const rolling = bwx.rollingComparison(entries, todayKey);
  const lastWeighKey = await latestWeighInKey(athleteUid, tz);
  return {
    currentAvg: rolling.currentAvg,
    currentCount: rolling.currentCount,
    previousAvg: rolling.previousAvg,
    previousCount: rolling.previousCount,
    trend: bwx.classifyTrend(goal, rolling.currentAvg, rolling.previousAvg),
    lastWeighInKey: lastWeighKey,
    weighInStatus: bwx.weighInStatus(lastWeighKey, todayKey),
  };
}

// ── Firestore adapter for the analytics store interface ─────────────────────

/** Transaction-bound store: reads via tx.get (docs and queries), writes via
 *  tx.set/tx.delete. reconcileExercise performs all reads before writes,
 *  satisfying the transaction contract. */
function txStore(tx, base) {
  return {
    async getSummary(exerciseId) {
      const s = await tx.get(base.collection('exercises').doc(exerciseId));
      return s.exists ? s.data() : null;
    },
    async getDay(exerciseId, dateKey) {
      const s = await tx.get(base.collection('exerciseDays').doc(dayDocId(exerciseId, dateKey)));
      return s.exists ? s.data().day : null;
    },
    async listDaysForExercise(exerciseId) {
      const s = await tx.get(base.collection('exerciseDays').where('exerciseId', '==', exerciseId));
      return s.docs.map((d) => ({ dateKey: d.data().dateKey, day: d.data().day }));
    },
    async listExerciseIdsForDate(dateKey) {
      const s = await tx.get(base.collection('exerciseDays').where('dateKey', '==', dateKey));
      return [...new Set(s.docs.map((d) => d.data().exerciseId))];
    },
    async listEventIdsForExercise(exerciseId) {
      const s = await tx.get(base.collection('events').where('exerciseId', '==', exerciseId));
      return s.docs.map((d) => d.id);
    },
    async setDay(exerciseId, dateKey, day) {
      tx.set(base.collection('exerciseDays').doc(dayDocId(exerciseId, dateKey)),
        { exerciseId, dateKey, day });
    },
    async deleteDay(exerciseId, dateKey) {
      tx.delete(base.collection('exerciseDays').doc(dayDocId(exerciseId, dateKey)));
    },
    async setSummary(exerciseId, data) {
      tx.set(base.collection('exercises').doc(exerciseId), {
        ...data,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    },
    async deleteSummary(exerciseId) {
      tx.delete(base.collection('exercises').doc(exerciseId));
    },
    async setEvent(ev) {
      tx.set(base.collection('events').doc(ev.id), ev);
    },
    async deleteEvent(eventId) {
      tx.delete(base.collection('events').doc(eventId));
    },
    async withExerciseLock() {
      throw new Error('nested exercise locks are not supported');
    },
    async flush() {},
  };
}

/**
 * The bodyweight recorded on or before each of [dateKeys] — the showcase's
 * rule (showcase/bodyweight.js pickBodyweightAsOf) — as a Map. One read of the
 * athlete's weigh-ins before the latest cutoff. Read-only.
 */
async function recordedBodyweights(athleteUid, dateKeys, source) {
  const out = new Map();
  if (dateKeys.length === 0) return out;
  const latest = dateKeys.reduce((a, b) => (a > b ? a : b));
  const query = db.collection('users').doc(athleteUid).collection('weights')
    .where('timestamp', '<', admin.firestore.Timestamp.fromMillis(bodyweightCutoffMillis(latest)));
  const snap = await query.get();
  // Every weigh-in this answer depends on, for the commit checks (CR04.a).
  if (source) {
    source.weights = { query, digest: revisionsOf(snap) };
    if (workoutHooks.afterWeights) await workoutHooks.afterWeights(athleteUid, source);
  }
  const entries = snap.docs.map(weightEntryOfDoc);
  for (const d of dateKeys) out.set(d, pickBodyweightAsOf(entries, d));
  return out;
}

// ── The sources a write was worked out from (CR04.a/coach-workout) ──────────
//
// Analytics ownership (allowed) orders two RELEASES. It does not order two
// writers of the same release: A reads a workout, B reads and commits a newer
// version, then A commits last. So every write also proves, in its own
// transaction, that what it was worked out from is still what is stored:
//   * the workout: the same update time, or still absent once deleted;
//   * on a day scored at a bodyweight: the same weigh-ins, by the exact query
//     it read (every weigh-in before the cutoff, not a bounded sample).
// Otherwise it throws StaleSource, writes nothing, and applyOrDefer works it
// out again from a fresh read. The later change has its own trigger too.

/** Test hooks only: never set in production. */
const workoutHooks = { afterRead: null, afterWeights: null };

/** Thrown when a workout or its weigh-ins changed since they were read. */
class StaleSource extends Error {
  constructor() {
    super('the workout or its weigh-ins changed while it was being applied');
    this.staleSource = true;
  }
}

/** "id@seconds.nanos" of every document [snap] holds, in order (pure). */
function revisionsOf(snap) {
  return snap.docs.map((d) => `${d.id}@${d.updateTime.seconds}.${d.updateTime.nanoseconds}`).join('|');
}

/** The workout of [dateKey] as stored now, with its revision. */
async function readSource(uid, dateKey) {
  const ref = db.collection('users').doc(uid).collection('workouts').doc(dateKey);
  const snap = await ref.get();
  return { ref, data: snap.exists ? snap.data() : null, updateTime: snap.exists ? snap.updateTime : null, weights: null };
}

/** Throws StaleSource unless [source] is still what is stored (read through [tx]). */
async function assertSourceCurrent(tx, source) {
  if (!source) return;
  const snap = await tx.get(source.ref);
  const same = snap.exists
    ? !!source.updateTime && snap.updateTime.isEqual(source.updateTime)
    : !source.updateTime;
  if (!same) throw new StaleSource();
  if (source.weights && revisionsOf(await tx.get(source.weights.query)) !== source.weights.digest) {
    throw new StaleSource();
  }
}

/** Thrown when a write is no longer allowed. Nothing in that write happened. */
class NotAllowed extends Error {}

/** Throws unless [allowed] accepts the analytics state, read through [tx]. */
async function assertAllowed(tx, athleteUid, allowed) {
  const snap = await tx.get(analyticsRef(athleteUid));
  if (!allowed(snap.exists ? snap.data() : null)) throw new NotAllowed('analytics state has moved on');
}

/**
 * Applies [ops] (each called with the transaction) only while [allowed]
 * accepts the analytics state, all in one transaction.
 */
async function commitAllowed(athleteUid, allowed, ops, source) {
  await db.runTransaction(async (tx) => {
    await assertAllowed(tx, athleteUid, allowed);
    await assertSourceCurrent(tx, source);
    for (const op of ops) op(tx);
  });
}

/**
 * Buffered-write store over coachAnalytics/{athleteUid}. Writes are queued
 * (and flushed at 400 ops and before every read). withExerciseLock runs
 * its body inside a Firestore transaction, serialising concurrent
 * reconciliation per exercise (concurrent triggers retry and converge).
 *
 * EVERY write checks the analytics state with [allowed] in its own
 * transaction, and throws NotAllowed if it no longer applies. Checking once at
 * the start is not enough. A rebuild that another run has replaced, or a
 * trigger that checked just before a rebuild began, could still overwrite the
 * new run's analytics.
 */
function firestoreStore(athleteUid, allowed = () => true, source = null) {
  const base = analyticsRef(athleteUid);
  const typeResolver = makeExerciseTypeResolver(db, athleteUid);
  let pending = [];

  async function flush() {
    if (pending.length > 0) {
      const ops = pending;
      pending = [];
      await commitAllowed(athleteUid, allowed, ops, source);
    }
  }
  async function queue(fn) {
    pending.push(fn);
    if (pending.length >= 400) await flush();
  }

  return {
    async getSummary(exerciseId) {
      await flush();
      const s = await base.collection('exercises').doc(exerciseId).get();
      return s.exists ? s.data() : null;
    },
    async getDay(exerciseId, dateKey) {
      await flush();
      const s = await base.collection('exerciseDays').doc(dayDocId(exerciseId, dateKey)).get();
      return s.exists ? s.data().day : null;
    },
    async listDaysForExercise(exerciseId) {
      await flush();
      const snap = await base.collection('exerciseDays')
        .where('exerciseId', '==', exerciseId).get();
      return snap.docs.map((d) => ({ dateKey: d.data().dateKey, day: d.data().day }));
    },
    async listExerciseIdsForDate(dateKey) {
      await flush();
      const snap = await base.collection('exerciseDays')
        .where('dateKey', '==', dateKey).get();
      return [...new Set(snap.docs.map((d) => d.data().exerciseId))];
    },
    async setDay(exerciseId, dateKey, day) {
      await queue((b) => b.set(
        base.collection('exerciseDays').doc(dayDocId(exerciseId, dateKey)),
        { exerciseId, dateKey, day }));
    },
    async deleteDay(exerciseId, dateKey) {
      await queue((b) => b.delete(
        base.collection('exerciseDays').doc(dayDocId(exerciseId, dateKey))));
    },
    async setSummary(exerciseId, data) {
      await queue((b) => b.set(base.collection('exercises').doc(exerciseId), {
        ...data,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }));
    },
    async deleteSummary(exerciseId) {
      await queue((b) => b.delete(base.collection('exercises').doc(exerciseId)));
    },
    async listEventIdsForExercise(exerciseId) {
      await flush();
      const snap = await base.collection('events')
        .where('exerciseId', '==', exerciseId).get();
      return snap.docs.map((d) => d.id);
    },
    async setEvent(ev) {
      await queue((b) => b.set(base.collection('events').doc(ev.id), ev));
    },
    async deleteEvent(eventId) {
      await queue((b) => b.delete(base.collection('events').doc(eventId)));
    },
    async withExerciseLock(exerciseId, fn) {
      await flush(); // buffered writes must land before the txn reads
      await db.runTransaction(async (tx) => {
        await assertAllowed(tx, athleteUid, allowed);
        // The workout and weigh-ins this was worked out from (CR04.a).
        await assertSourceCurrent(tx, source);
        await fn(txStore(tx, base));
      });
    },
    getBodyweightAsOfMany: (dateKeys) => recordedBodyweights(athleteUid, dateKeys, source),
    // THE bounded exercise-type boundary. The resolver caches per exercise id
    // for this store's lifetime, so a whole-history bulk rebuild reads each
    // exercise document at most once, and a row that carries its own `type`
    // snapshot costs no read at all.
    getExerciseTypesFor: (workoutData) => typeResolver.forWorkout(workoutData),
    flush,
  };
}

// ── Incremental analytics trigger ───────────────────────────────────────────

/**
 * Incremental updates are allowed only while no rebuild is running, and never
 * on analytics that newer code owns (CR04.c).
 */
const mayApply = (state) => enrollment.workoutTriggerDecision(state, VERSIONS) === 'apply';

/** Thrown when newer code owns an athlete's analytics. The event is retried. */
class OwnedByNewerRelease extends Error {
  constructor(athleteUid) {
    super(`coach analytics for ${athleteUid} belong to a newer release`);
    this.ownedByNewer = true;
  }
}

/**
 * Runs [work] while incremental updates are allowed, or leaves [dateKeys] for
 * the rebuild that is running. The decision is a transaction on the analytics
 * state, so it serialises against that rebuild's claim and completion. If a
 * rebuild starts part-way through [work], its remaining writes are refused and
 * the decision is made again.
 */
async function applyOrDefer(uid, dateKeys, work) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const decision = await db.runTransaction(async (tx) => {
      const snap = await tx.get(analyticsRef(uid));
      const dec = enrollment.workoutTriggerDecision(snap.exists ? snap.data() : null, VERSIONS);
      if (dec === 'defer') {
        tx.update(analyticsRef(uid), {
          dirtyDates: admin.firestore.FieldValue.arrayUnion(...dateKeys),
        });
      }
      return dec;
    });
    // Fail, so the event is retried until the newer release handles it.
    if (decision === 'newer') throw new OwnedByNewerRelease(uid);
    if (decision !== 'apply') return decision;
    try {
      await work();
      return decision;
    } catch (err) {
      // Decided again, and worked out again from a fresh read.
      if (!(err instanceof NotAllowed) && !(err instanceof StaleSource)) throw err;
    }
  }
  throw new Error('analytics rebuilds kept starting, or the workout kept changing');
}

/**
 * Trigger: keeps coach analytics in sync with workout writes (create, edit,
 * delete): skip, defer to the running bootstrap, or apply (applyOrDefer).
 * Runs alongside (never replaces) the existing repointsMonthlyAggregator.
 */
const coachAnalyticsOnWorkoutWrite = onDocumentWritten(
  // retry: analytics maintenance is idempotent (deterministic ids/content),
  // and without retries a crashed invocation would silently lose this
  // workout's PB analytics until the next edit of the same day.
  { document: 'users/{uid}/workouts/{workoutId}', retry: true },
  async (event) => {
    const uid = event.params.uid;
    const workoutId = event.params.workoutId;
    if (!DATE_KEY_RE.test(workoutId)) return; // only date-keyed workout docs

    try {
      await applyOrDefer(uid, [workoutId], async () => {
        // The workout as it is stored now, never the event's copy: a late or
        // repeated delivery must not put back older or deleted training
        // (the same rule as the profile showcase, CR04.a). Every write checks
        // that it is still what is stored.
        const source = await readSource(uid, workoutId);
        if (workoutHooks.afterRead) await workoutHooks.afterRead(uid, workoutId, source);
        const store = firestoreStore(uid, mayApply, source);
        await applyWorkoutDay(store, workoutId, source.data);
        await store.flush();
      });
    } catch (err) {
      logger.error('coachAnalyticsOnWorkoutWrite failed', { uid, workoutId, error: err });
      throw err;
    }
  }
);

/**
 * Trigger: a weigh-in added, edited or deleted changes the bodyweight that a
 * bodyweight exercise's sets are compared at (their TOTAL load — see
 * pb_engine.summarizeWorkoutDay) on every workout day on or after it.
 *
 * Re-applies exactly those days that hold a bodyweight exercise, under the
 * same decision gate as the workout trigger: nothing for an athlete without
 * maintained analytics, and a running bootstrap receives the days through
 * dirtyDates. Idempotent (applyWorkoutDay is), and it never writes a weights
 * document, so it cannot re-trigger itself.
 */
const coachAnalyticsOnWeightWrite = onDocumentWritten(
  { document: 'users/{uid}/weights/{weightId}', retry: true },
  async (event) => {
    const uid = event.params.uid;
    try {
      const pre = await analyticsRef(uid).get();
      const gate = enrollment.workoutTriggerDecision(pre.exists ? pre.data() : null, VERSIONS);
      if (gate === 'skip') return;
      if (gate === 'newer') throw new OwnedByNewerRelease(uid);

      const since = weighInSinceDateKey(event);
      let q = db.collection('users').doc(uid).collection('workouts')
        .orderBy(admin.firestore.FieldPath.documentId());
      if (since) q = q.startAt(since);
      const snap = await q.get();
      // The same cached type boundary the analytics store uses, so the
      // weigh-in reprocessing path selects exactly the days the workout path
      // would treat as bodyweight — including catalogue-typed exercises whose
      // rows predate the `type` snapshot.
      const typeResolver = makeExerciseTypeResolver(db, uid);
      const days = [];
      for (const d of snap.docs) {
        if (!DATE_KEY_RE.test(d.id)) continue;
        const data = d.data();
        if (hasBodyweightExercise(data, await typeResolver.forWorkout(data))) {
          days.push(d);
        }
      }
      if (days.length === 0) return;

      const decision = await applyOrDefer(uid, days.map((d) => d.id), async () => {
        for (const d of days) {
          // Each day as stored now, checked again by every write (CR04.a).
          const source = await readSource(uid, d.id);
          const store = firestoreStore(uid, mayApply, source);
          await applyWorkoutDay(store, d.id, source.data);
          await store.flush();
        }
      });
      if (decision !== 'apply') return;
      logger.info('coach analytics re-applied after a weigh-in', { uid, days: days.length });
    } catch (err) {
      logger.error('coachAnalyticsOnWeightWrite failed', {
        uid, weightId: event.params.weightId, error: err,
      });
      throw err;
    }
  }
);

// ── Historical bootstrap (atomic ownership) ─────────────────────────────────

/**
 * The workouts from [fromKey] on, read through [tx], as
 * { dateKey: { exerciseId: [set] } }. See provenance.js.
 */
async function recordedSince(tx, athleteUid, fromKey) {
  const id = admin.firestore.FieldPath.documentId();
  const q = await tx.get(db.collection('users').doc(athleteUid).collection('workouts')
    .where(id, '>=', fromKey)
    .where(id, '<=', '9999-99-99')
    .orderBy(id));
  const days = {};
  for (const d of q.docs) {
    if (DATE_KEY_RE.test(d.id)) days[d.id] = provenance.recordedSets(d.data());
  }
  return days;
}

/**
 * Atomically claims bootstrap ownership. Returns the new runId when this
 * caller owns a fresh run, or null when a live run exists / analytics are
 * already ready. The manual script forces a rebuild of ready analytics by
 * passing maintenanceWasOff. It still never replaces a live run.
 *
 * When the E1RM formula has changed, the same transaction also saves the date
 * (e1rmRebaselinedAtKey) and every set recorded by then (provenance.js). If
 * this run fails, the next claim keeps that first record.
 */
async function claimBootstrap(athleteUid, { maintenanceWasOff }) {
  const stateRef = analyticsRef(athleteUid);
  return db.runTransaction(async (tx) => {
    const [snap, baselineSnap] = await tx.getAll(stateRef, e1rmBaselineRef(athleteUid));
    const state = snap.exists ? snap.data() : null;
    const decision = enrollment.claimDecision(state, Date.now(), VERSIONS, maintenanceWasOff);
    if (decision !== 'claim') return null;

    const recorded = baselineSnap.exists
      && baselineSnap.get('formulaVersion') === E1RM_FORMULA_VERSION;
    const rebaseline = recorded
      ? {}
      : enrollment.rebaselineFields(state, E1RM_FORMULA_VERSION, todayKeyIn(DEFAULT_TZ));
    if (rebaseline.e1rmRebaselinedAtKey) {
      const fromKey = cov.addDaysKey(rebaseline.e1rmRebaselinedAtKey, -provenance.BASELINE_DAYS);
      tx.set(e1rmBaselineRef(athleteUid), {
        formulaVersion: E1RM_FORMULA_VERSION,
        previousVersion: state.e1rmFormulaVersion,
        atKey: rebaseline.e1rmRebaselinedAtKey,
        fromKey,
        days: await recordedSince(tx, athleteUid, fromKey),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    const runId = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const claim = {
      bootstrapStatus: 'running',
      bootstrapRunId: runId,
      // Who claimed it: older code never takes over a newer run (CR04.c).
      bootstrapFormulaVersion: E1RM_FORMULA_VERSION,
      bootstrapAnalyticsVersion: ANALYTICS_VERSION,
      bootstrapAt: admin.firestore.FieldValue.serverTimestamp(),
      bootstrapAtMs: Date.now(),
      dirtyDates: [],
      ...rebaseline,
    };
    tx.set(stateRef, claim, { merge: true });
    return runId;
  });
}

/**
 * Bounded, idempotent per-athlete backfill, owned by runId.
 *
 * Concurrency contract: while this run owns bootstrapStatus 'running', the
 * workout trigger defers every write into dirtyDates (transactionally).
 * After the bulk rebuild, a reconciliation loop drains dirtyDates by
 * replaying each day from its CURRENT workout doc; the completion
 * transaction flips to 'complete' only when dirtyDates is empty AND this
 * run still owns the state. A superseded run (stale owner replaced by a
 * newer claim) aborts silently without touching the newer run's state or
 * analytics: every write checks that this run still owns them.
 *
 * `onStep` lets a test change something between steps.
 */
async function runBootstrap(athleteUid, runId, { onStep } = {}) {
  const stateRef = analyticsRef(athleteUid);
  const owns = (state) => enrollment.ownsRun(state, runId);
  const step = async (name) => {
    if (onStep) await onStep(name);
  };
  try {
    // 1) Chronological scan (doc ids are YYYY-MM-DD), paged.
    const entries = []; // [dateKey, data]
    const PAGE = 300;
    let last = null;
    for (;;) {
      let q = db.collection('users').doc(athleteUid).collection('workouts')
        .orderBy(admin.firestore.FieldPath.documentId())
        .limit(PAGE);
      if (last) q = q.startAfter(last);
      const page = await q.get();
      if (page.empty) break;
      for (const doc of page.docs) {
        if (DATE_KEY_RE.test(doc.id)) entries.push([doc.id, doc.data()]);
      }
      last = page.docs[page.docs.length - 1];
      if (page.size < PAGE) break;
    }

    await step('scanned');

    // 2) Deterministic wholesale rebuild (only the owner may destroy).
    for (const name of ['exerciseDays', 'exercises', 'events']) {
      await deleteCollection(stateRef.collection(name), athleteUid, owns);
    }
    await step('deleted');
    const store = firestoreStore(athleteUid, owns);
    let optionsFor = null;
    const exerciseCount = await bulkRebuild(store, entries, {
      onOptions: (f) => { optionsFor = f; },
    });
    await store.flush();
    await finishE1rmBaseline(athleteUid, owns, entries, optionsFor);
    await step('built');

    // 3) Drain writes that raced the scan, then complete atomically.
    const MAX_ROUNDS = 20;
    for (let round = 0; ; round++) {
      if (round >= MAX_ROUNDS) {
        throw new Error('bootstrap reconciliation did not settle');
      }
      const outcome = await db.runTransaction(async (tx) => {
        const snap = await tx.get(stateRef);
        const state = snap.exists ? snap.data() : null;
        if (!enrollment.ownsRun(state, runId)) return { superseded: true };
        const dd = Array.isArray(state.dirtyDates) ? state.dirtyDates : [];
        if (dd.length === 0) {
          tx.set(stateRef, {
            bootstrapStatus: 'complete',
            bootstrapError: admin.firestore.FieldValue.delete(),
            e1rmFormulaVersion: E1RM_FORMULA_VERSION,
            analyticsVersion: ANALYTICS_VERSION,
          }, { merge: true });
          return { complete: true };
        }
        tx.set(stateRef, { dirtyDates: [] }, { merge: true });
        return { dirty: dd };
      });
      if (outcome.superseded) throw new NotAllowed('superseded');
      if (outcome.complete) break;
      await step('draining');

      for (const dateKey of [...new Set(outcome.dirty)]) {
        if (!DATE_KEY_RE.test(dateKey)) continue;
        const snap = await db.collection('users').doc(athleteUid)
          .collection('workouts').doc(dateKey).get();
        const s = firestoreStore(athleteUid, owns);
        await applyWorkoutDay(s, dateKey, snap.exists ? snap.data() : null);
        await s.flush();
      }
    }

    logger.info('coach bootstrap complete', { athleteUid, runId, exercises: exerciseCount });
  } catch (err) {
    if (err instanceof NotAllowed) {
      logger.warn('bootstrap superseded by a newer run', { athleteUid, runId });
      return;
    }
    logger.error('coach bootstrap failed', { athleteUid, runId, error: err });
    // Record the error only if this run still owns the state.
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(stateRef);
      if (enrollment.ownsRun(snap.exists ? snap.data() : null, runId)) {
        tx.set(stateRef, {
          bootstrapStatus: 'error',
          bootstrapError: String(err && err.message ? err.message : err),
        }, { merge: true });
      }
    });
    throw err;
  }
}

/**
 * Adds the sets that were E1RM PBs under the previous formula to the record of
 * a formula change, which makes it usable (provenance.js). They are worked out
 * from exactly the workouts, weigh-ins and types this rebuild used. Only once:
 * a later rebuild must not change them.
 */
async function finishE1rmBaseline(athleteUid, owns, entries, optionsFor) {
  const ref = e1rmBaselineRef(athleteUid);
  const snap = await ref.get();
  const baseline = snap.exists ? snap.data() : null;
  if (!baseline || baseline.formulaVersion !== E1RM_FORMULA_VERSION || baseline.previousPbs) return;
  const previousPbs = provenance.previousPbs(
    entries, optionsFor, baseline.previousVersion, baseline.fromKey);
  await commitAllowed(athleteUid, owns, [(tx) => tx.update(ref, { previousPbs })]);
}

async function deleteCollection(colRef, athleteUid, allowed) {
  for (;;) {
    const page = await colRef.limit(400).get();
    if (page.empty) return;
    await commitAllowed(athleteUid, allowed, page.docs.map((d) => (tx) => tx.delete(d.ref)));
    if (page.size < 400) return;
  }
}

/** Claims + runs a bootstrap when the state requires one. Returns true when
 *  analytics are ready afterwards. */
async function bootstrapIfNeeded(athleteUid, { maintenanceWasOff }) {
  const runId = await claimBootstrap(athleteUid, { maintenanceWasOff });
  if (runId) await runBootstrap(athleteUid, runId);
  const snap = await analyticsRef(athleteUid).get();
  return enrollment.analyticsReady(snap.exists ? snap.data() : null, VERSIONS);
}

// ── Enrollment / settings / assignment triggers ─────────────────────────────

/**
 * Trigger: coach flips reporting on/off for an athlete (or the settings doc
 * is deleted). Also stamps the server-authoritative goal phase: goalSetAt
 * changes ONLY when the goal value genuinely changes (or was never stamped),
 * so unrelated settings writes and same-goal resaves cannot reset milestone
 * praise eligibility.
 */
const coachOnAthleteSettingsWritten = onDocumentWritten(
  { document: 'coachCheckIns/{coachUid}/athletes/{athleteUid}', timeoutSeconds: 540, memory: '512MiB' },
  async (event) => {
    const { coachUid, athleteUid } = event.params;
    const before = event.data.before.exists ? event.data.before.data() : null;
    const after = event.data.after.exists ? event.data.after.data() : null;

    // Server-authoritative goal phase.
    if (after && after.goal
        && (!before || before.goal !== after.goal || after.goalSetAt == null)) {
      await athleteSettingsRef(coachUid, athleteUid).set({
        goalSetAt: Date.now(),
      }, { merge: true });
    }

    const action = enrollment.settingsTransition(before, after);
    if (action === 'none') return;

    if (action === 'register') {
      if (!(await isCoachFor(coachUid, athleteUid))) {
        logger.warn('settings write for non-assigned athlete ignored', { coachUid, athleteUid });
        return;
      }
      // Materialise the coach doc so the scheduler's collection scan sees it.
      const coachSnap = await coachRef(coachUid).get();
      if (!coachSnap.exists) {
        await coachRef(coachUid).set({ timezone: DEFAULT_TZ }, { merge: true });
      }

      // Register atomically and learn whether maintenance had been off.
      const maintenanceWasOff = await db.runTransaction(async (tx) => {
        const snap = await tx.get(analyticsRef(athleteUid));
        const enabledBy = snap.exists ? (snap.data().enabledBy || {}) : {};
        const wasOff = Object.keys(enabledBy).length === 0;
        tx.set(analyticsRef(athleteUid), {
          enabledBy: { [coachUid]: true },
        }, { merge: true });
        return wasOff;
      });

      await bootstrapIfNeeded(athleteUid, { maintenanceWasOff });
    } else if (action === 'deregister') {
      await analyticsRef(athleteUid).set({
        enabledBy: { [coachUid]: admin.firestore.FieldValue.delete() },
      }, { merge: true });
    }
  }
);

/**
 * Re-evaluates one coach⇄athlete relationship and server-disables reporting
 * when NO valid assignment source remains. Idempotent; preserves access when
 * either source still authorises.
 */
async function reevaluateEnrollment(coachUid, athleteUid, reason) {
  const settingsSnap = await athleteSettingsRef(coachUid, athleteUid).get();
  const enabled = settingsSnap.exists && settingsSnap.data().reportingEnabled === true;
  if (!enabled) return; // nothing to clean up (deregistration already handled)
  if (await isCoachFor(coachUid, athleteUid)) return; // still authorised

  logger.warn('auto-disabling revoked coach/athlete enrollment', { coachUid, athleteUid, reason });
  await athleteSettingsRef(coachUid, athleteUid).set({
    reportingEnabled: false,
    disabledReason: reason,
    disabledAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  // The settings trigger also deregisters, but remove enabledBy directly so
  // analytics maintenance stops immediately even if trigger delivery lags.
  await analyticsRef(athleteUid).set({
    enabledBy: { [coachUid]: admin.firestore.FieldValue.delete() },
  }, { merge: true });
}

/** Trigger: immediate cleanup when an athlete's assignment doc changes
 *  (approval flipped/removed, coach entry deleted, document deleted). */
const coachOnAthleteAssignmentsWritten = onDocumentWritten(
  'athleteAssignments/{athleteUid}',
  async (event) => {
    const athleteUid = event.params.athleteUid;
    const before = event.data.before.exists ? (event.data.before.data().coaches || {}) : {};
    const after = event.data.after.exists ? (event.data.after.data().coaches || {}) : {};
    const coachUids = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const coachUid of coachUids) {
      try {
        await reevaluateEnrollment(coachUid, athleteUid, 'assignment-revoked');
      } catch (err) {
        logger.error('athleteAssignments cleanup failed', { coachUid, athleteUid, error: err });
      }
    }
  }
);

/** Trigger: immediate cleanup when a coach's seeded roster changes. */
const coachOnCoachAssignmentsWritten = onDocumentWritten(
  'coachAssignments/{coachUid}',
  async (event) => {
    const coachUid = event.params.coachUid;
    const before = event.data.before.exists ? (event.data.before.data().athletes || {}) : {};
    const after = event.data.after.exists ? (event.data.after.data().athletes || {}) : {};
    // Only athletes REMOVED from the seeded roster can lose access here.
    for (const athleteUid of Object.keys(before)) {
      if (after[athleteUid] != null) continue;
      try {
        await reevaluateEnrollment(coachUid, athleteUid, 'assignment-revoked');
      } catch (err) {
        logger.error('coachAssignments cleanup failed', { coachUid, athleteUid, error: err });
      }
    }
  }
);

// ── Checkpoint report generation ────────────────────────────────────────────

const { hasCompletedSets } = adh;

/**
 * Per-day training facts for a bounded list of date keys. ONE source of
 * truth, shared by the coverage count and the calendar-week adherence:
 *
 *   trained       – the existing completed-workout-day rule (hasCompletedSets,
 *                   identical to HomeV2CalendarService).
 *   exerciseCount – distinct exercises with at least one VALID completed set
 *                   on that date, from pb_engine.summarizeWorkoutDay (whose
 *                   keys are the case-folded stable exercise ids). Multiple
 *                   sets of one exercise, and two sessions merged into the
 *                   same date document, therefore collapse correctly.
 *
 * Bounded direct gets — one per date key.
 */
async function workoutDayStats(athleteUid, dateKeys) {
  const stats = {};
  if (dateKeys.length === 0) return stats;
  const refs = dateKeys.map((k) =>
    db.collection('users').doc(athleteUid).collection('workouts').doc(k));
  const snaps = await db.getAll(...refs);
  // One cached type resolver for this bounded set of days: historical rows
  // that carry no `type` snapshot get their catalogue type here, ONCE per
  // distinct exercise id, and the pure rules below are handed plain data.
  const typeResolver = makeExerciseTypeResolver(db, athleteUid);
  for (let i = 0; i < snaps.length; i++) {
    const snap = snaps[i];
    if (!snap.exists) continue;
    const data = snap.data();
    const exerciseTypes = await typeResolver.forWorkout(data);
    if (!hasCompletedSets(data, exerciseTypes)) continue;
    stats[dateKeys[i]] = {
      trained: true,
      exerciseCount:
        Object.keys(summarizeWorkoutDay(data, { exerciseTypes })).length,
    };
  }
  return stats;
}

/** Which of the dateKeys have a completed workout doc. */
async function completedWorkoutDays(athleteUid, dateKeys) {
  const stats = await workoutDayStats(athleteUid, dateKeys);
  return dateKeys.filter((k) => stats[k] && stats[k].trained);
}

/** Active block meta ({blockId, name, startKey, endKey}) or null.
 *  A missing/unparseable startDate no longer discards the block: the weekly
 *  target comes from the block's TEMPLATES, not from its start date, so only
 *  the block-start-derived fields go null. */
async function activeBlock(athleteUid, tz) {
  const q = await db.collection('users').doc(athleteUid)
    .collection('planned_blocks')
    .where('isActive', '==', true)
    .limit(1)
    .get();
  if (q.empty) return null;
  const doc = q.docs[0];
  const d = doc.data() || {};
  const start = d.startDate && typeof d.startDate.toDate === 'function' ? d.startDate.toDate() : null;
  const end = d.endDate && typeof d.endDate.toDate === 'function' ? d.endDate.toDate() : null;
  return {
    blockId: doc.id,
    name: typeof d.name === 'string' ? d.name : null,
    startKey: start ? cov.localDateKey(start, safeTz(tz)) : null,
    endKey: end ? cov.localDateKey(end, safeTz(tz)) : null,
  };
}

/** Every planned block's dates ({blockId, name, startKey, endKey}). Bounded
 *  by the athlete's block count; read only when the active block started
 *  after the attendance week began. */
async function plannedBlocks(athleteUid, tz) {
  const snap = await db.collection('users').doc(athleteUid)
    .collection('planned_blocks').get();
  return snap.docs.map((doc) => {
    const d = doc.data() || {};
    const start = d.startDate && typeof d.startDate.toDate === 'function' ? d.startDate.toDate() : null;
    const end = d.endDate && typeof d.endDate.toDate === 'function' ? d.endDate.toDate() : null;
    return {
      blockId: doc.id,
      name: typeof d.name === 'string' ? d.name : null,
      startKey: start ? cov.localDateKey(start, safeTz(tz)) : null,
      endKey: end ? cov.localDateKey(end, safeTz(tz)) : null,
    };
  });
}

async function templateAssignments(athleteUid) {
  const snap = await db.collection('users').doc(athleteUid)
    .collection('templates').get();
  return snap.docs.map((doc) => {
    const t = doc.data() || {};
    return { id: doc.id, blockId: t.blockId, blockAssignment: t.blockAssignment };
  });
}

/**
 * The weekly training TARGET for an attendance week: how many workout
 * templates are assigned to the block that governed that week — normally the
 * active block, the same set the Workout Planner lists under it (association
 * rules in adherence.js, mirrored from lib/templates.dart). A block that
 * became active after the week began never lends it its target
 * (adh.resolveWeekBlock).
 *
 * Never collapses an unknown target to 0: no governing block or a failed read
 * yields count=null/known=false.
 *
 * @returns {{planned: Object, block: Object|null}}
 */
async function plannedTargetForWeek(athleteUid, tz, period) {
  const active = await activeBlock(athleteUid, tz);
  let blocks = [];
  if (active && active.startKey && active.startKey > period.weekStart) {
    try {
      blocks = await plannedBlocks(athleteUid, tz);
    } catch (err) {
      logger.error('planned block read failed; weekly target left unknown', { athleteUid, error: err });
      return { planned: adh.plannedTarget(null, adh.PLANNED_SOURCE.unavailable), block: null };
    }
  }
  const resolution = adh.resolveWeekBlock({
    activeBlock: active, blocks, weekStart: period.weekStart, weekEnd: period.weekEnd,
  });
  if (!resolution.block) {
    return { planned: adh.plannedForWeek(resolution, []), block: null };
  }
  try {
    const templates = await templateAssignments(athleteUid);
    return { planned: adh.plannedForWeek(resolution, templates), block: resolution.block };
  } catch (err) {
    logger.error('template read failed; weekly target left unknown', {
      athleteUid, blockId: resolution.block.blockId, error: err,
    });
    return {
      planned: adh.plannedTarget(null, adh.PLANNED_SOURCE.unavailable),
      block: resolution.block,
    };
  }
}

function rangeKeys(startKey, endKeyExclusive) {
  const out = [];
  for (let k = startKey; k < endKeyExclusive; k = cov.addDaysKey(k, 1)) out.push(k);
  return out;
}

/**
 * The attendance week a checkpoint report describes (adh.attendancePeriod):
 * Monday → the preceding Monday–Sunday; Thursday → the current Monday–Sunday
 * counted through the checkpoint cutoff. Days are read with the shared
 * completed-set rule; only days before the cutoff are read. NOT the check-in
 * coverage window — see adherence.js. Workout read failures THROW (no report
 * is built from missing data).
 *
 * @returns {{week: Object, block: Object|null}} week = the
 *          currentWeekAdherence payload.
 */
async function attendanceFor(athleteUid, checkpointKey, tz) {
  const period = adh.attendancePeriod(checkpointKey);
  const [{ planned, block }, dayStats] = await Promise.all([
    plannedTargetForWeek(athleteUid, tz, period),
    workoutDayStats(athleteUid, adh.countedDateKeys(period.weekStart, period.cutoffKey)),
  ]);
  const week = adh.buildWeekAdherence({
    weekStart: period.weekStart,
    planned,
    dayStats,
    blockId: block ? block.blockId : null,
    blockName: block ? block.name : null,
    cutoffKey: period.cutoffKey,
    period: period.period,
  });
  return { week, block };
}

/** Most recent trained week (for the no-training coach fallback label).
 *  Derived from the bounded exerciseDays analytics (dateKey desc, limit 1) —
 *  reports only generate on ready analytics, so this is authoritative and
 *  avoids scanning raw workout history. */
async function lastTrainedWeek(athleteUid, beforeKey) {
  const q = await analyticsRef(athleteUid).collection('exerciseDays')
    .where('dateKey', '<', beforeKey)
    .orderBy('dateKey', 'desc')
    .limit(1)
    .get();
  if (q.empty) return null;
  const lastKey = q.docs[0].data().dateKey;
  const wk = adh.calendarWeekOf(lastKey);
  const days = await completedWorkoutDays(
    athleteUid, rangeKeys(wk.weekStart, wk.weekEnd));
  if (days.length > 0) {
    return { weekStart: wk.weekStart, weekEnd: wk.weekEnd, workoutDates: days };
  }
  return { weekStart: lastKey, weekEnd: cov.addDaysKey(lastKey, 1), workoutDates: [lastKey] };
}

/**
 * What a report's draft was composed from (CR04.c/draft), read BEFORE it is
 * composed: the analytics state, the E1RM baseline, the coach's settings, the
 * PB events in its window and the weigh-ins its bodyweight section uses. The
 * report is created only if none of them has changed since, in the same
 * transaction that also requires the analytics to be ready and not owned by
 * newer code. So a release that composed a draft and was then replaced (the
 * newer release claimed or rebuilt the analytics) can never create it.
 */
async function reportEvidence(coachUid, athleteUid, checkpointKey) {
  const maxStartKey = cov.previousSameWeekdayKey(checkpointKey);
  const [y, m, d] = cov.addDaysKey(checkpointKey, -21).split('-').map(Number);
  const weights = db.collection('users').doc(athleteUid).collection('weights');
  const docs = {
    state: analyticsRef(athleteUid),
    baseline: e1rmBaselineRef(athleteUid),
    settings: athleteSettingsRef(coachUid, athleteUid),
  };
  const queries = {
    events: analyticsRef(athleteUid).collection('events')
      .where('dateKey', '>=', maxStartKey).where('dateKey', '<', checkpointKey),
    // loadWeightEntries and latestWeighIn, exactly.
    weighIns: weights.where('timestamp', '>=', admin.firestore.Timestamp.fromDate(new Date(Date.UTC(y, m - 1, d - 1))))
      .orderBy('timestamp', 'asc'),
    latest: weights.orderBy('timestamp', 'desc').limit(bwx.LATEST_WEIGH_IN_SCAN),
  };
  return { docs, queries };
}

/** The revisions of everything in [evidence], read through [reader] (pure shape). */
async function revisionsOfEvidence(evidence, get) {
  const out = {};
  for (const [k, ref] of Object.entries(evidence.docs)) {
    const snap = await get(ref);
    out[k] = snap.exists ? `${snap.updateTime.seconds}.${snap.updateTime.nanoseconds}` : null;
  }
  for (const [k, q] of Object.entries(evidence.queries)) out[k] = revisionsOf(await get(q));
  return out;
}

/** The report document for one checkpoint, composed from what is stored now. */
async function composeReport(coachUid, athleteUid, checkpointKey, tz, state) {
  const baselineSnap = await e1rmBaselineRef(athleteUid).get();

  const settingsSnap = await athleteSettingsRef(coachUid, athleteUid).get();
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const goal = bwx.GOALS.includes(settings.goal) ? settings.goal : 'maintain';

  const prevKey = cov.previousCheckpointKey(checkpointKey);
  const maxStartKey = cov.previousSameWeekdayKey(checkpointKey);

  // PB events inside the widest possible window [maxStart, checkpoint).
  const eventsSnap = await analyticsRef(athleteUid).collection('events')
    .where('dateKey', '>=', maxStartKey)
    .where('dateKey', '<', checkpointKey)
    .get();
  // Saved on the report with its marks, so every later draft treats an E1RM PB
  // that only the formula change created in the same way.
  const { events, e1rmPraiseFloorKey } = provenance.eventsForReport(
    eventsSnap.docs.map((d) => d.data()),
    state,
    baselineSnap.exists ? baselineSnap.data() : null,
    E1RM_FORMULA_VERSION,
  );

  const workoutDates = await completedWorkoutDays(
    athleteUid, rangeKeys(maxStartKey, checkpointKey));

  const { week: weekAdherence, block } = await attendanceFor(athleteUid, checkpointKey, tz);
  // Kept for readers of the legacy field; it no longer drives any message.
  const completion = block ? adh.completionFromWeek(weekAdherence) : null;
  const fallbackWeek = workoutDates.length === 0
    ? await lastTrainedWeek(athleteUid, checkpointKey)
    : null;

  // Bodyweight state at the checkpoint. Milestone suppression is per-coach
  // and per-goal-phase (settings.praisedMilestones / goalSetAt).
  const weightEntries = await loadWeightEntries(athleteUid, cov.addDaysKey(checkpointKey, -21), tz);
  const rolling = bwx.rollingComparison(weightEntries, checkpointKey);
  const trend = bwx.classifyTrend(goal, rolling.currentAvg, rolling.previousAvg);
  const awarded = bwx.awardedForPhase(settings.praisedMilestones, settings.goalSetAt);
  const newMilestoneId = bwx.detectMilestone(goal, rolling.previousAvg, rolling.currentAvg, awarded);
  const lastWeighIn = await latestWeighIn(athleteUid, tz);
  const lastWeighKey = lastWeighIn ? lastWeighIn.dateKey : null;
  const weighInStatus = bwx.weighInStatus(lastWeighKey, todayKeyIn(tz));

  const identity = await resolveAthleteIdentity(athleteUid);
  const variantSeed = seedFrom(`${athleteUid}|${checkpointKey}`);

  const bodyweight = {
    goal,
    currentAvg: rolling.currentAvg,
    currentCount: rolling.currentCount,
    previousAvg: rolling.previousAvg,
    previousCount: rolling.previousCount,
    trend,
    newMilestoneId: newMilestoneId || null,
    lastWeighInKey: lastWeighKey,
    lastWeighIn,
    weighInStatus,
  };

  const draftFor = (startKey) => buildDraftText({
    events, settings, bodyweight,
    coverageStart: startKey, coverageEnd: checkpointKey, variantSeed,
    e1rmPraiseFloorKey,
  });

  return {
    athleteUid,
    checkpointKey,
    weekday: cov.weekdayOfKey(checkpointKey),
    status: 'draft',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    variantSeed,
    gender: identity.gender,
    firstName: identity.firstName,
    displayName: identity.displayName,
    prevCheckpointKey: prevKey,
    maxStartKey,
    events,
    workoutDates,
    completion: completion || null,
    currentWeekAdherence: weekAdherence,
    fallbackWeek: fallbackWeek || null,
    blockStartKey: block ? block.startKey : null,
    bodyweight,
    e1rmPraiseFloorKey,
    draftIfPrevCopied: draftFor(prevKey),
    draftIfPrevNotCopied: draftFor(maxStartKey),
    compositionVersion: COMPOSITION_VERSION,
    analyticsVersion: ANALYTICS_VERSION,
    e1rmFormulaVersion: E1RM_FORMULA_VERSION,
  };
}

const REPORT_ATTEMPTS = 3;
/** Test hooks only: never set in production. */
const reportHooks = { afterCompose: null };

/**
 * Generates one athlete's checkpoint report document. Idempotent (create-
 * only). THROWS when analytics are not verifiably ready — a report is never
 * fabricated from missing, failed, mid-bootstrap or wrong-generation
 * analytics; the scheduler leaves the slot empty and retries. It throws
 * OwnedByNewerRelease when newer code owns the analytics, also if that
 * happens while the draft is being composed (CR04.c).
 */
async function generateReport(coachUid, athleteUid, checkpointKey, tz) {
  const ref = reportRef(coachUid, athleteUid, checkpointKey);
  if ((await ref.get()).exists) return false;

  // Readiness gate (may self-heal an errored/never-run bootstrap).
  let stateSnap = await analyticsRef(athleteUid).get();
  let state = stateSnap.exists ? stateSnap.data() : null;
  // A report from older code would praise PBs on its own formula (CR04.c).
  if (enrollment.isNewerState(state, VERSIONS)) throw new OwnedByNewerRelease(athleteUid);
  if (!enrollment.analyticsReady(state, VERSIONS)) {
    const ready = await bootstrapIfNeeded(athleteUid, { maintenanceWasOff: false });
    if (!ready) {
      throw new Error(`analytics not ready for ${athleteUid} (status=${state && state.bootstrapStatus})`);
    }
  }
  const evidence = await reportEvidence(coachUid, athleteUid, checkpointKey);
  for (let attempt = 1; attempt <= REPORT_ATTEMPTS; attempt += 1) {
    // The revisions first, then the composition: a commit that finds them
    // unchanged proves the composition read exactly them.
    const seen = await revisionsOfEvidence(evidence, (target) => target.get());
    stateSnap = await analyticsRef(athleteUid).get();
    state = stateSnap.exists ? stateSnap.data() : null;
    const doc = await composeReport(coachUid, athleteUid, checkpointKey, tz, state);
    if (reportHooks.afterCompose) await reportHooks.afterCompose(attempt);
    const outcome = await db.runTransaction(async (tx) => {
      if ((await tx.get(ref)).exists) return 'exists';
      const now = await tx.get(analyticsRef(athleteUid));
      const current = now.exists ? now.data() : null;
      if (enrollment.isNewerState(current, VERSIONS)) return 'newer';
      if (!enrollment.analyticsReady(current, VERSIONS)) return 'not-ready';
      const revisions = await revisionsOfEvidence(evidence, (target) => tx.get(target));
      if (JSON.stringify(revisions) !== JSON.stringify(seen)) return 'stale';
      tx.create(ref, doc);
      return 'created';
    });
    if (outcome === 'created') return true;
    if (outcome === 'exists') return false;
    if (outcome === 'newer') throw new OwnedByNewerRelease(athleteUid);
    if (outcome === 'not-ready') throw new Error(`analytics not ready for ${athleteUid}`);
  }
  throw new Error(`the report inputs for ${athleteUid} kept changing`);
}

/**
 * Brings ONE existing draft report up to the current COMPOSITION_VERSION: the
 * two draft previews are recomposed from the report's own frozen inputs
 * (events, bodyweight, variantSeed, E1RM floor) with the current settings, and
 * the attendance payload is rebuilt for the report's checkpoint. Bounded: one
 * report, its settings, at most seven workout days, the athlete's blocks and
 * templates — no history scan, no analytics change.
 *
 * Only an outdated 'draft' is touched, and the write is a transaction that
 * re-checks that (refreshDraftTransaction), so copied/skipped/expired history,
 * finalText, coverage watermarks and undo bookkeeping are never modified.
 *
 * @returns {'refreshed'|'current'|'finalized'|'missing'}
 */
async function refreshDraftReport(coachUid, athleteUid, checkpointKey, tz) {
  const snap = await reportRef(coachUid, athleteUid, checkpointKey).get();
  if (!snap.exists) return 'missing';
  const report = snap.data();
  if (report.status !== 'draft') return 'finalized';
  if ((Number(report.compositionVersion) || 1) >= COMPOSITION_VERSION) return 'current';

  const settingsSnap = await athleteSettingsRef(coachUid, athleteUid).get();
  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const { week, block } = await attendanceFor(athleteUid, checkpointKey, tz);

  const draftFor = (startKey) => buildDraftText({
    events: report.events || [],
    settings,
    bodyweight: report.bodyweight || null,
    coverageStart: startKey,
    coverageEnd: checkpointKey,
    variantSeed: report.variantSeed,
    e1rmPraiseFloorKey: report.e1rmPraiseFloorKey || null,
  });
  return refreshDraftTransaction(db, {
    coachUid,
    athleteUid,
    checkpointKey,
    patch: {
      draftIfPrevCopied: draftFor(report.prevCheckpointKey || cov.previousCheckpointKey(checkpointKey)),
      draftIfPrevNotCopied: draftFor(report.maxStartKey || cov.previousSameWeekdayKey(checkpointKey)),
      currentWeekAdherence: week,
      completion: block ? adh.completionFromWeek(week) : null,
    },
  });
}

/** Runs fn over items with at most `limit` in flight. */
async function mapLimited(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** Deterministic 32-bit seed from a string. */
function seedFrom(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/**
 * Scheduler: hourly sweep with deterministic catch-up. For every coach,
 * computes the bounded list of Mon/Thu checkpoints still unprocessed in
 * their (validated) timezone — so an outage over a whole checkpoint day is
 * recovered on the next run — and generates any missing per-athlete reports.
 *
 * Checkpoint IDENTITY is not derived from the watermark (the dashboard gets
 * it from coachReviewContext), so one failing athlete never hides other
 * athletes' finished reports; the watermark only bounds re-scanning and
 * advances contiguously over fully-successful checkpoints.
 */
const coachCheckpointScheduler = onSchedule(
  { schedule: 'every 60 minutes', timeoutSeconds: 540, memory: '512MiB' },
  async () => {
    const coaches = await db.collection('coachCheckIns').get();
    const now = new Date();

    for (const coachDoc of coaches.docs) {
      const coachUid = coachDoc.id;
      const data = coachDoc.data() || {};
      const tz = safeTz(data.timezone);
      const todayKey = cov.localDateKey(now, tz);
      const pending = cov.pendingCheckpoints(data.lastCheckpointKey || null, todayKey);
      if (pending.length === 0) continue;

      try {
        const athletes = await coachRef(coachUid).collection('athletes')
          .where('reportingEnabled', '==', true)
          .get();

        let watermark = data.lastCheckpointKey || null;
        for (const checkpointKey of pending) {
          let allOk = true;
          for (const aDoc of athletes.docs) {
            const athleteUid = aDoc.id;
            try {
              if (!(await isCoachFor(coachUid, athleteUid))) {
                // Defence in depth — assignment triggers normally handle this.
                await reevaluateEnrollment(coachUid, athleteUid, 'assignment-revoked');
                continue;
              }
              await generateReport(coachUid, athleteUid, checkpointKey, tz);
              await expireStaleDraft(coachUid, athleteUid, checkpointKey);
            } catch (err) {
              allOk = false;
              logger.error('report generation failed', { coachUid, athleteUid, checkpointKey, error: err });
            }
          }
          if (allOk) {
            watermark = checkpointKey; // contiguous advance only
          } else {
            break; // retry this checkpoint (and later ones) next run
          }
        }
        if (watermark && watermark !== (data.lastCheckpointKey || null)) {
          await coachRef(coachUid).set({ lastCheckpointKey: watermark }, { merge: true });
        }
      } catch (err) {
        logger.error('checkpoint sweep failed for coach', { coachUid, error: err });
      }
    }
  }
);

/** Expires the draft two checkpoints back (older than the new "previous"). */
async function expireStaleDraft(coachUid, athleteUid, checkpointKey) {
  const prev = cov.previousCheckpointKey(checkpointKey);
  const prevPrev = cov.previousCheckpointKey(prev);
  const ref = reportRef(coachUid, athleteUid, prevPrev);
  const snap = await ref.get();
  if (snap.exists && snap.data().status === 'draft') {
    await ref.set({ status: 'expired', expiredAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  }
}

// ── Callables ───────────────────────────────────────────────────────────────

function requireAuth(request) {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError('unauthenticated', 'Sign in required.');
  }
  return request.auth.uid;
}

function requireArgs(request) {
  const { athleteUid, checkpointKey } = request.data || {};
  if (typeof athleteUid !== 'string' || !DATE_KEY_RE.test(String(checkpointKey || ''))) {
    throw new HttpsError('invalid-argument', 'athleteUid and checkpointKey required.');
  }
  return { athleteUid, checkpointKey };
}

/** Every athlete-specific callable revalidates the approved relationship at
 *  invocation time — a revoked coach cannot copy, undo or skip. */
async function requireAssignment(coachUid, athleteUid) {
  if (!(await isCoachFor(coachUid, athleteUid))) {
    throw new HttpsError('permission-denied', 'Not an assigned coach for this athlete.');
  }
}

function mapTxnError(err) {
  if (err instanceof TxnError) return new HttpsError(err.codeName, err.message);
  return err;
}

/**
 * Server-derived Weekly Review context: coach-local today, checkpoint
 * identity (pure timezone computation — independent of scheduler success)
 * and per-athlete live weigh-in staleness. The device timezone never
 * influences any of these.
 */
// Declares the intended posture for Firebase callables: requests may REACH
// the handler, and all real authorisation happens inside it (requireAuth,
// App Check, requireAssignment).
//
// ⚠️ OPERATIONAL NOTE — this option alone is NOT sufficient in this project.
// The organisation enforces Domain Restricted Sharing
// (constraints/iam.allowedPolicyMemberDomains), so granting `allUsers` the
// roles/run.invoker binding is rejected:
//     FAILED_PRECONDITION: One or more users named in the policy do not
//     belong to a permitted customer, perhaps due to an organization policy.
// That is why the first deploy logged "Unable to set the invoker for the IAM
// policy" and every request then hit a Cloud Run 403 before reaching our code.
//
// This project's public functions (e.g. stripeWebhook) instead run with the
// Cloud Run invoker IAM check disabled. Any NEWLY CREATED callable therefore
// needs, once, out-of-band:
//   gcloud run services update <lowercased-function-name> \
//     --no-invoker-iam-check --region=us-central1 --project=goodlift-us-storage
// Verify with: the service annotation run.googleapis.com/invoker-iam-disabled
// is "true", and an unauthenticated POST returns 401 (application layer)
// rather than 403 (infrastructure block).
const CALLABLE_OPTS = { invoker: 'public' };

const coachReviewContext = onCall({ ...CALLABLE_OPTS, timeoutSeconds: 120 }, async (request) => {
  const coachUid = requireAuth(request);
  const athleteUids = Array.isArray(request.data && request.data.athleteUids)
    ? [...new Set(request.data.athleteUids.filter((u) => typeof u === 'string'))].slice(0, 100)
    : [];

  const tz = await coachTimezone(coachUid);
  const todayKey = todayKeyIn(tz);
  const currentCheckpointKey = cov.checkpointOnOrBefore(todayKey);
  const prevCheckpointKey = cov.previousCheckpointKey(currentCheckpointKey);

  const athletes = {};
  await mapLimited(athleteUids, 10, async (athleteUid) => {
    if (!(await isCoachFor(coachUid, athleteUid))) return; // silently omit
    athletes[athleteUid] = await reviewContextForAthlete(
      coachUid, athleteUid, tz, todayKey, currentCheckpointKey);
  });

  return { timezone: tz, todayKey, currentCheckpointKey, prevCheckpointKey, athletes };
});

/**
 * One authorised athlete's live review context. Each part fails on its own:
 *   – weigh-in: the latest recorded entry (date + its own weight) and the
 *     staleness derived from that same entry; on a read failure the fields
 *     are omitted and weighInError is set, so the card never reads a load
 *     error as "no weigh-ins recorded";
 *   – draft refresh: brings the current checkpoint's outdated draft up to the
 *     current composition (refreshDraftReport) BEFORE the client reads the
 *     report, so an upgrade shows the new wording and attendance on the next
 *     screen load/refresh.
 */
async function reviewContextForAthlete(coachUid, athleteUid, tz, todayKey, checkpointKey) {
  const info = {};
  try {
    const latest = await latestWeighIn(athleteUid, tz);
    info.lastWeighInKey = latest ? latest.dateKey : null;
    info.lastWeighIn = latest;
    info.weighInStatus = bwx.weighInStatus(info.lastWeighInKey, todayKey);
  } catch (err) {
    logger.warn('latest weigh-in read failed', { coachUid, athleteUid, error: err });
    info.weighInError = true;
  }
  try {
    info.draftRefresh = await refreshDraftReport(coachUid, athleteUid, checkpointKey, tz);
  } catch (err) {
    logger.error('draft refresh failed; report left unchanged', {
      coachUid, athleteUid, checkpointKey, error: err,
    });
    info.draftRefresh = 'failed';
  }
  return info;
}

/** Copy: live bodyweight recheck + atomic freeze; returns the exact frozen
 *  finalText the client must display and put on the clipboard. */
const coachPrepareCheckInCopy = onCall(CALLABLE_OPTS, async (request) => {
  const coachUid = requireAuth(request);
  const { athleteUid, checkpointKey } = requireArgs(request);
  await requireAssignment(coachUid, athleteUid);

  const tz = await coachTimezone(coachUid);
  const todayKey = todayKeyIn(tz);

  // Live (non-state) prefetch; the goal/milestone/praise parts are resolved
  // inside the transaction from transactional state.
  const reportSnap = await reportRef(coachUid, athleteUid, checkpointKey).get();
  if (!reportSnap.exists) throw new HttpsError('not-found', 'Report not found.');
  const goal = (reportSnap.data().bodyweight && reportSnap.data().bodyweight.goal) || 'maintain';
  const liveBodyweight = await liveBodyweightBase(athleteUid, tz, goal);

  try {
    return await copyTransaction(db, {
      coachUid, athleteUid, checkpointKey, todayKey, liveBodyweight,
    });
  } catch (err) {
    throw mapTxnError(err);
  }
});

/** Undo / Mark-Not-Sent. */
const coachUndoCheckIn = onCall(CALLABLE_OPTS, async (request) => {
  const coachUid = requireAuth(request);
  const { athleteUid, checkpointKey } = requireArgs(request);
  await requireAssignment(coachUid, athleteUid);
  const tz = await coachTimezone(coachUid);
  try {
    return await undoTransaction(db, {
      coachUid, athleteUid, checkpointKey, todayKey: todayKeyIn(tz),
    });
  } catch (err) {
    throw mapTxnError(err);
  }
});

/** Skip check-in. */
const coachSkipCheckIn = onCall(CALLABLE_OPTS, async (request) => {
  const coachUid = requireAuth(request);
  const { athleteUid, checkpointKey } = requireArgs(request);
  await requireAssignment(coachUid, athleteUid);
  try {
    return await skipTransaction(db, { coachUid, athleteUid, checkpointKey });
  } catch (err) {
    throw mapTxnError(err);
  }
});

module.exports = {
  coachAnalyticsOnWorkoutWrite,
  coachAnalyticsOnWeightWrite,
  coachOnAthleteSettingsWritten,
  coachOnAthleteAssignmentsWritten,
  coachOnCoachAssignmentsWritten,
  coachCheckpointScheduler,
  coachReviewContext,
  coachPrepareCheckInCopy,
  coachUndoCheckIn,
  coachSkipCheckIn,
  // Exported for emulator integration tests (not deployed as functions):
  _internals: {
    ANALYTICS_VERSION,
    VERSIONS,
    firestoreStore,
    applyOrDefer,
    mayApply,
    e1rmBaselineRef,
    claimBootstrap,
    runBootstrap,
    bootstrapIfNeeded,
    generateReport,
    reportHooks,
    workoutHooks,
    readSource,
    StaleSource,
    refreshDraftReport,
    reviewContextForAthlete,
    attendanceFor,
    latestWeighIn,
    reevaluateEnrollment,
    liveBodyweightBase,
    loadWeightEntries,
  },
};
