// Closing a month by when its changes were SAVED (docs/e1rm/LIFECYCLE.md,
// "When a month closes", CR02.a).
//
// A competition closes at C(M): noon on the New Zealand clock on the 1st of
// the next month (board_formula.closingTimeOf). A change saved before C counts
// for M even if it is processed later. One saved at or after C never does,
// whatever is processed, retried, rebuilt or switched afterwards. It still
// counts for the athlete's profile, personal analytics and All Time.
//
// ── The closing window ──────────────────────────────────────────────────────
// From C(M) until M+1 ends, M's board can still take an entry, age entry and
// medals worked out from each athlete's ELIGIBLE state for M, and nothing
// else (board_formula.boardStateOf with { eligible: true }). After that, M is
// final. An approved month whose switch was interrupted is switched from the
// same eligible state, inside the same window (cutover.js).
//
// ── The eligible state ──────────────────────────────────────────────────────
// Until something an athlete saves at or after C would change their scores
// for M, their stored private day scores ARE their eligible state: everything
// they hold was saved before C. The first such change creates
//
//   users/{uid}/showcase/closing-{M}    (server-only; the owner can read it)
//
// in the SAME transaction, before that change is applied. It holds, per date
// of M, the day score of the version of that workout saved last before C, and
// sex, birth date and the weigh-ins as they were. From then on it is the
// athlete's eligible state for M.
//
// ── Visibility at the end of the month ──────────────────────────────────────
// A month that ended while someone was hidden never included them. Someone
// shown when it ended, who opts out during the settling morning and returns
// later, gets their saved result back (archive.js). So what counts is the
// choice when the MONTH ENDED, not when it closed:
//
//   users/{uid}/showcase/monthEnd-{M}   { periodKey, visible, atMs }
//
// The first visibility change after M ends records the choice from before it
// (an earlier one, delivered late, replaces it). No marker means the choice
// has not changed since M ended. Privacy always wins: someone hidden now is
// never shown, whatever the marker says.
//
// ── Evidence ────────────────────────────────────────────────────────────────
// A date's version is replaced only by evidence that is newer, by commit time:
//   final  the workout as stored now, saved before C; or the before-image of
//          the first change after C, saved before C. Each is provably the
//          last version saved before C, so it is never replaced.
//   other  a pre-close event's own copy (its commit time), a pre-close
//          deletion (its time), or the processed private state at creation.
// A late pre-close weigh-in, sex, birth-date or visibility change that arrives
// after the record exists cannot be placed exactly: the record is marked
// `unresolved` and an error is logged. A switch then refuses the month and
// reports it. Nothing is ever guessed, and current data is never used instead.
//
// Every Firestore commit time goes through board_formula.clock.commitMs, so
// the emulator specs can give saves the time they model.

'use strict';

const admin = require('firebase-admin');
const logger = require('firebase-functions/logger');

const guard = require('./board_formula');
const { LEADERBOARD_FORMULA_VERSION, scoreDay } = require('./reducer');
const { summarizeWorkoutDayV2 } = require('../showcase/reducer_v2');
const { scoringSexOf } = require('../showcase/re_points');
const { canonicalJson } = require('../showcase/store');
const {
  BODYWEIGHT_QUERY_LIMIT,
  bodyweightCutoffMillis,
  pickBodyweightAsOf,
  weightEntryOfDoc,
} = require('../showcase/bodyweight');
const { isLeaderboardVisible } = require('./eligibility');

const RECORD_PREFIX = 'closing-';
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function db() {
  return admin.firestore();
}
function userRef(uid) {
  return db().collection('users').doc(uid);
}
/** users/{uid}/showcase/closing-{periodKey} */
function closingRef(uid, periodKey) {
  return userRef(uid).collection('showcase').doc(`${RECORD_PREFIX}${periodKey}`);
}

// ── Pure model ───────────────────────────────────────────────────────────────

/** Every date of [periodKey], in order (pure). */
function datesOf(periodKey) {
  const [y, m] = periodKey.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: days }, (_, i) => `${periodKey}-${String(i + 1).padStart(2, '0')}`);
}

const inMonth = (periodKey, dateKey) => typeof dateKey === 'string' && dateKey.startsWith(`${periodKey}-`);
const sameScore = (a, b) => canonicalJson(a || null) === canonicalJson(b || null);

/** A record with nothing placed yet (pure). */
function newRecord(fields) {
  return {
    periodKey: fields.periodKey,
    closesAtMs: fields.closesAtMs,
    formulaVersion: fields.formulaVersion || LEADERBOARD_FORMULA_VERSION,
    generation: fields.generation,
    createdAtMs: fields.createdAtMs,
    reason: fields.reason || null,
    dob: fields.dob === undefined ? null : fields.dob,
    sex: fields.sex === undefined ? null : fields.sex,
    bodyweights: fields.bodyweights || {},
    days: {},
    unresolved: [],
  };
}

/**
 * Places one piece of evidence for [dateKey] (pure). Returns true when the
 * record changed.
 *   ev = { day: day score or null, versionMs, final, source }
 * A final version is never replaced. Two final versions that disagree can't
 * both be the last save before the deadline: that is recorded as unresolved.
 */
function placeEvidence(record, dateKey, ev) {
  if (!inMonth(record.periodKey, dateKey)) return false;
  const cur = record.days[dateKey] || null;
  const next = {
    day: ev.day || null,
    versionMs: Number.isFinite(ev.versionMs) ? ev.versionMs : 0,
    final: ev.final === true,
    source: ev.source || 'unknown',
  };
  if (cur && cur.final) {
    if (next.final && !sameScore(cur.day, next.day)) {
      return markUnresolved(record, 'two versions saved last before the deadline disagree', dateKey);
    }
    return false;
  }
  if (!cur || next.final || next.versionMs > cur.versionMs) {
    if (cur && sameScore(cur.day, next.day) && cur.final === next.final && cur.versionMs === next.versionMs) {
      return false;
    }
    record.days[dateKey] = next;
    return true;
  }
  return false;
}

/** Records something that can't be placed exactly (pure). Returns true. */
function markUnresolved(record, what, dateKey) {
  const key = `${what}|${dateKey || ''}`;
  if (record.unresolved.some((u) => `${u.what}|${u.dateKey || ''}` === key)) return false;
  record.unresolved.push(dateKey ? { what, dateKey } : { what });
  return true;
}

/** The eligible day scores in [record], in date order (pure). */
function eligibleDays(record) {
  return Object.keys(record.days).sort()
    .map((d) => record.days[d].day)
    .filter((d) => d && Number.isInteger(d.totalPointsUnits) && d.totalPointsUnits > 0);
}

/**
 * Dates whose last pre-close version is still waiting for its evidence (pure):
 * the stored workout was saved after the deadline, and the record has no
 * final version for it yet. [savedAfter] lists those dates.
 */
function pendingDates(record, savedAfter) {
  return (savedAfter || []).filter((d) => !(record && record.days[d] && record.days[d].final));
}

// ── Commit times ─────────────────────────────────────────────────────────────

/** A Firestore Timestamp (or millis) as the commit time it records. */
function commitMs(ts) {
  if (ts === null || ts === undefined) return null;
  return guard.clock.commitMs(ts);
}

/** A trigger event's own time (the commit time of the change it reports). */
function eventMs(event) {
  if (!event) return null;
  if (typeof event.timeMs === 'number') return event.timeMs;
  const t = Date.parse(event.time);
  return Number.isFinite(t) ? t : null;
}

// ── Scoring one version ──────────────────────────────────────────────────────

/** The day score [workoutData] gives on [dateKey] (pure). Null when none. */
function scoreVersion(dateKey, workoutData, bodyweight, sexRaw) {
  if (!workoutData) return null;
  const sex = scoringSexOf(sexRaw);
  const contributions = Object.values(summarizeWorkoutDayV2(dateKey, workoutData, { bodyweight, sex }));
  return scoreDay(dateKey, contributions, bodyweight || null, sex);
}

// ── Reading through a transaction ────────────────────────────────────────────

const dataOf = (snap) => (snap && snap.exists ? snap.data() : null);

/** users/{uid}/showcase/monthEnd-{periodKey}: the choice when the month ended. */
function monthEndRef(uid, periodKey) {
  return userRef(uid).collection('showcase').doc(`monthEnd-${periodKey}`);
}

/**
 * Records [uid]'s leaderboard choice from before a change made at [atMs], if
 * that change is the first since the month before [atMs]'s month ended. An
 * earlier change delivered late replaces a later one. Pure privacy metadata:
 * any release writes it, whatever its role. Returns true when it wrote.
 */
async function noteMonthEndVisibility(uid, wasVisible, atMs) {
  const at = Number.isFinite(atMs) ? atMs : guard.clock.now();
  const periodKey = guard.previousMonthKey(guard.currentMonthKey(at));
  const ref = monthEndRef(uid, periodKey);
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists ? snap.data() : null;
    if (prev && Number.isFinite(prev.atMs) && prev.atMs <= at) return false;
    tx.set(ref, {
      periodKey,
      visible: wasVisible !== false,
      atMs: at,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return true;
  });
}

/** The athlete's closing record for [periodKey], read through [reader]. */
async function readRecord(reader, uid, periodKey) {
  return dataOf(await reader.get(closingRef(uid, periodKey)));
}

/**
 * The closing context for a writer at [nowMs]: { periodKey, closesAtMs,
 * switched, approved } when a month's closing window is open and its board is
 * this release's (switched to it, or approved and waiting for its switch),
 * and this release is active. Null otherwise.
 */
async function closingContext(reader, scoring, nowMs) {
  const periodKey = guard.closingWindowMonth(nowMs);
  if (!periodKey || !scoring || scoring.role !== guard.Role.ACTIVE) return null;
  const board = dataOf(await reader.get(guard.boardRef(periodKey)));
  const switched = guard.belongsTo(board, scoring.authority);
  const approved = !!scoring.approval && scoring.approval.periods.includes(periodKey);
  if (!switched && !approved) return null;
  return { periodKey, closesAtMs: guard.closingTimeOf(periodKey), switched, approved };
}

/**
 * The stored workouts of [periodKey]: Map(dateKey → { data, savedMs, createdMs }).
 */
async function monthWorkouts(reader, uid, periodKey) {
  const dates = datesOf(periodKey);
  const q = userRef(uid).collection('workouts')
    .where(admin.firestore.FieldPath.documentId(), '>=', dates[0])
    .where(admin.firestore.FieldPath.documentId(), '<=', dates[dates.length - 1]);
  const snap = await reader.query(q);
  const out = new Map();
  for (const d of snap.docs) {
    if (!DATE_KEY_RE.test(d.id)) continue;
    out.set(d.id, { data: d.data(), savedMs: commitMs(d.updateTime), createdMs: commitMs(d.createTime) });
  }
  return out;
}

/** The processed V2 contributions of [periodKey], grouped by date. */
async function monthContributions(reader, uid, periodKey) {
  const dates = datesOf(periodKey);
  const col = userRef(uid).collection('showcase').doc('v2').collection('days');
  const snap = await reader.query(col.where('dateKey', '>=', dates[0]).where('dateKey', '<=', dates[dates.length - 1]));
  const out = new Map();
  for (const d of snap.docs) {
    const v = d.data();
    if (!out.has(v.dateKey)) out.set(v.dateKey, []);
    out.get(v.dateKey).push(v);
  }
  return out;
}

/**
 * The as-of bodyweight of every date of [periodKey], from weigh-ins saved
 * before the deadline. [revert] optionally puts one weigh-in back as it was
 * before a change being processed: { id, before: entry or null }.
 * Returns { bodyweights, changedAfter }: `changedAfter` names a weigh-in that
 * existed before the deadline but was edited after it, whose earlier version
 * is gone.
 */
async function monthBodyweights(reader, uid, periodKey, closesAtMs, revert) {
  const dates = datesOf(periodKey);
  const weights = userRef(uid).collection('weights');
  const ts = (d) => admin.firestore.Timestamp.fromMillis(bodyweightCutoffMillis(d));
  const [before, within] = await Promise.all([
    reader.query(weights.where('timestamp', '<', ts(dates[0])).orderBy('timestamp', 'desc')
      .limit(BODYWEIGHT_QUERY_LIMIT + 4)),
    reader.query(weights.where('timestamp', '>=', ts(dates[0])).where('timestamp', '<', ts(dates[dates.length - 1]))),
  ]);
  const entries = [];
  let changedAfter = null;
  for (const doc of [...before.docs, ...within.docs]) {
    if (revert && doc.id === revert.id) continue;
    const saved = commitMs(doc.updateTime);
    const created = commitMs(doc.createTime);
    if (saved !== null && saved >= closesAtMs) {
      // Added after the deadline: it never counted. Edited after it: its
      // earlier version is gone, so this can't be worked out exactly.
      if (created !== null && created < closesAtMs) changedAfter = doc.id;
      continue;
    }
    entries.push(weightEntryOfDoc(doc));
  }
  if (revert && revert.before) {
    // A weigh-in being changed now: as it was before. If that version was
    // itself saved after the deadline, the one before it is gone.
    if (revert.beforeSavedMs !== null && revert.beforeSavedMs !== undefined && revert.beforeSavedMs >= closesAtMs) {
      changedAfter = revert.id;
    } else {
      entries.push(revert.before);
    }
  }
  const bodyweights = {};
  for (const d of dates) bodyweights[d] = pickBodyweightAsOf(entries, d) || null;
  return { bodyweights, changedAfter };
}

/**
 * Builds [uid]'s record for the context's month from what is stored now, in
 * the caller's transaction. [pre] gives values as they were before the change
 * being processed: { dob, sex, weighIn: { id, before } }.
 */
async function buildRecord(reader, uid, ctx, scoring, nowMs, pre, reason) {
  const { periodKey, closesAtMs } = ctx;
  const p = pre || {};
  const [userSnap] = await reader.getAll([userRef(uid)]);
  const user = dataOf(userSnap) || {};
  const [workouts, processed, weights] = await Promise.all([
    monthWorkouts(reader, uid, periodKey),
    monthContributions(reader, uid, periodKey),
    monthBodyweights(reader, uid, periodKey, closesAtMs, p.weighIn || null),
  ]);
  const sex = 'sex' in p ? p.sex : (user.sex === undefined ? null : user.sex);
  const record = newRecord({
    periodKey,
    closesAtMs,
    generation: scoring.authority.generation,
    createdAtMs: nowMs,
    reason,
    dob: 'dob' in p ? p.dob : (user.dob === undefined ? null : user.dob),
    sex,
    bodyweights: weights.bodyweights,
  });
  if (weights.changedAfter) {
    markUnresolved(record, 'a weigh-in this month depends on was edited after its deadline');
  }
  for (const d of datesOf(periodKey)) {
    const w = workouts.get(d);
    if (w && w.savedMs !== null && w.savedMs < closesAtMs) {
      // Stored now and saved before the deadline: the last version before it.
      placeEvidence(record, d, {
        day: scoreVersion(d, w.data, record.bodyweights[d], sex), versionMs: w.savedMs, final: true, source: 'stored',
      });
      continue;
    }
    // Changed after the deadline, or deleted: until better evidence arrives,
    // the version that was processed. Its commit time is the latest one any
    // of its contributions records.
    const c = processed.get(d) || [];
    const version = c.reduce((m, x) => Math.max(m, Number.isFinite(x.sourceMs) ? x.sourceMs : 0), 0);
    const bw = record.bodyweights[d];
    placeEvidence(record, d, {
      day: c.length ? scoreDay(d, c, bw, scoringSexOf(sex)) : null, versionMs: version, final: false, source: 'processed',
    });
  }
  return record;
}

// ── The handler a writing transaction attaches ───────────────────────────────

/**
 * What a transaction that changes [uid]'s private scoring inputs does for the
 * open closing window, if any. Create it after assertMayWritePrivate, with that
 * call's result as [scoring]. All its reads happen before `commit()`, which
 * returns the record write (or nothing) for the caller to add LAST.
 *
 *   workoutChange(dateKey, stored, event)   a workout trigger, or the worker
 *   inputChange(kind, eventInfo, affects)   weigh-in, sex, birth date or
 *                                           visibility
 *
 * stored: { data, savedMs } of the workout read in this transaction (null
 * when deleted). event: { timeMs, before: { data, savedMs } | null,
 * after: { data, savedMs } | null } or null (no event: the worker).
 */
function closingHandler(reader, uid, scoring, nowMs) {
  let ctx;
  let loaded = false;
  let record = null;
  let created = false;
  let changed = false;

  async function context() {
    if (ctx === undefined) ctx = await closingContext(reader, scoring, nowMs);
    return ctx;
  }
  async function load() {
    if (!loaded) {
      record = await readRecord(reader, uid, ctx.periodKey);
      loaded = true;
    }
    return record;
  }
  async function create(pre, reason) {
    record = await buildRecord(reader, uid, ctx, scoring, nowMs, pre, reason);
    created = true;
    changed = true;
  }
  const after = (ms) => ms === null || ms >= ctx.closesAtMs;
  const place = (dateKey, ev) => {
    if (placeEvidence(record, dateKey, ev)) changed = true;
  };
  const bodyweight = (d) => (record.bodyweights || {})[d] || null;

  return {
    async workoutChange(dateKey, stored, event) {
      if (!(await context()) || !inMonth(ctx.periodKey, dateKey)) return;
      await load();
      const t = event ? eventMs(event) : null;
      // What is being applied now is a pre-close version only if the stored
      // workout itself was saved before the deadline.
      const post = !stored || after(stored.savedMs);
      if (!record) {
        if (!post) return; // still the athlete's eligible state
        await create({}, event ? 'workout' : 'rebuild');
      }
      if (stored && !after(stored.savedMs)) {
        place(dateKey, {
          day: scoreVersion(dateKey, stored.data, bodyweight(dateKey), record.sex),
          versionMs: stored.savedMs, final: true, source: 'stored',
        });
      }
      if (!event) return;
      if (!after(t) && event.after) {
        // A pre-close save, delivered late. Newer than what the record holds?
        place(dateKey, {
          day: scoreVersion(dateKey, event.after.data, bodyweight(dateKey), record.sex),
          versionMs: event.after.savedMs === null ? t : event.after.savedMs, final: false, source: 'late save',
        });
      } else if (!after(t) && !event.after) {
        place(dateKey, { day: null, versionMs: t, final: false, source: 'late deletion' });
      } else if (event.before && !after(event.before.savedMs)) {
        // The first change after the deadline: what it replaced is the last
        // version saved before it.
        place(dateKey, {
          day: scoreVersion(dateKey, event.before.data, bodyweight(dateKey), record.sex),
          versionMs: event.before.savedMs, final: true, source: 'before first change after the deadline',
        });
      } else if (!event.before && !(record.days[dateKey] && record.days[dateKey].day)) {
        // Created after the deadline, and nothing was held for the date: it
        // was empty at the deadline. (Had it held a workout then, deleting it
        // would have been the first change after the deadline, with that
        // workout as its before-image. That evidence always wins: two final
        // versions that disagree are reported, never guessed.)
        place(dateKey, { day: null, versionMs: 0, final: true, source: 'created after the deadline' });
      }
    },

    async inputChange(kind, info, affectsMonth) {
      if (!(await context())) return;
      if (affectsMonth && !affectsMonth(ctx.periodKey)) return;
      await load();
      const t = info && info.timeMs !== undefined ? info.timeMs : null;
      if (!after(t)) {
        // Saved before the deadline, processed after it.
        if (record && markUnresolved(record, `a ${kind} change saved before the deadline arrived late`)) {
          changed = true;
          logger.error('closing: a late change could not be placed', { uid, periodKey: ctx.periodKey, kind });
        }
        return;
      }
      if (!record) await create((info && info.pre) || {}, kind);
    },

    /** The record write to add after every read, or null. */
    commit() {
      if (!ctx || !record || !changed) return null;
      const data = Object.assign({}, record, { updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      if (created) data.createdAt = admin.firestore.FieldValue.serverTimestamp();
      return { ref: closingRef(uid, ctx.periodKey), data, op: 'set', options: {} };
    },
  };
}

// ── The eligible state ───────────────────────────────────────────────────────

/**
 * [uid]'s eligible state for [periodKey], read through [reader]:
 *   { days, visible, dob, record }
 * `visible` is false if they were hidden when the month ended, or are hidden
 * now: privacy always wins.
 * From the closing record when there is one, otherwise from the stored day
 * scores (or [currentDays], which a caller passes with the ones it has just
 * worked out in the same transaction) and the current account. `visible` is false if they were hidden at
 * the deadline OR are hidden now: privacy always wins.
 */
async function eligibleState(reader, uid, periodKey, currentDays) {
  const record = await readRecord(reader, uid, periodKey);
  const [userSnap, endSnap] = await reader.getAll([userRef(uid), monthEndRef(uid, periodKey)]);
  const user = dataOf(userSnap);
  const end = dataOf(endSnap);
  const visibleNow = !!user && isLeaderboardVisible(user) && !(end && end.visible === false);
  if (record) {
    return { days: eligibleDays(record), visible: visibleNow, dob: record.dob, record };
  }
  let days = currentDays;
  if (!days) {
    const q = await reader.query(userRef(uid).collection('rePointDays').where('periodKey', '==', periodKey));
    days = q.docs.map((d) => d.data());
  }
  return { days, visible: visibleNow, dob: user ? user.dob : undefined, record: null };
}

/** A transaction reader over [tx], as the showcase stores use. */
function txReader(tx) {
  return {
    get: (ref) => tx.get(ref),
    getAll: (refs) => tx.getAll(...refs),
    query: (q) => tx.get(q),
  };
}

/**
 * Tells the closing window about a birth-date or visibility change, in its own
 * transaction, before that change is acted on: a change saved after a
 * month's deadline first records the athlete's eligible state, with the value
 * it had before. Only the active release does this. Returns true when it
 * wrote a record.
 */
async function noteInputChange(uid, kind, info) {
  return db().runTransaction(async (tx) => {
    const reader = txReader(tx);
    const scoring = await guard.readScoring(reader);
    if (scoring.role !== guard.Role.ACTIVE) return false;
    const handler = closingHandler(reader, uid, scoring, guard.clock.now());
    await handler.inputChange(kind, info, null);
    const record = handler.commit();
    if (record) tx.set(record.ref, record.data, record.options);
    return !!record;
  });
}

/** Why [record] can't be used to score [periodKey] now, or null (pure). */
function whyNotUsable(record) {
  if (!record) return null;
  if (record.formulaVersion !== LEADERBOARD_FORMULA_VERSION) {
    return `its eligible state is on ${record.formulaVersion}`;
  }
  if (record.unresolved && record.unresolved.length) {
    return `a change around the deadline could not be placed (${record.unresolved[0].what})`;
  }
  return null;
}

module.exports = {
  RECORD_PREFIX,
  closingRef,
  monthEndRef,
  noteMonthEndVisibility,
  closingContext,
  closingHandler,
  datesOf,
  eligibleDays,
  eligibleState,
  eventMs,
  markUnresolved,
  monthWorkouts,
  newRecord,
  noteInputChange,
  pendingDates,
  placeEvidence,
  readRecord,
  scoreVersion,
  txReader,
  whyNotUsable,
};
