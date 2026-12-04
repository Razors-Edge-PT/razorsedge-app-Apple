// What a closed month is made of: the database exactly as it was committed
// before its deadlines (docs/e1rm/LIFECYCLE.md, "When a month closes").
//
// A competition M ends at E(M), midnight on the New Zealand clock at the start
// of the 1st, and closes at C(M), noon on the same day
// (board_formula.endTimeOf / closingTimeOf). The owner's rule (2 December
// 2026): a change SAVED before C counts for M, even if it is processed later.
// One saved at or after C never does. Whether someone takes part is decided by
// their choice when the month ENDED.
//
// Firestore keeps every committed version of a document. A read at a read
// time returns, for every document and every query, exactly the last version
// committed at or before that time, deletions included. So the closer
// (closer.js) reads:
//   * at E − 1 µs: who had opted out (users/{uid}.leaderboardVisible);
//   * at C − 1 µs: each account, its sex and birth date, every workout dated
//     in M, and the weigh-ins each of those dates is scored at.
// One microsecond before the deadline, so a change committed AT the deadline
// is never included. That is the owner's rule itself, for every kind of input
// at once, whatever order its events arrive in, or whether they arrive at all.
// Nothing here depends on an event, a before-image or a projection.
//
// What is saved, per athlete (server-only; the owner may read it):
//
//   users/{uid}/showcase/closing-{M}    the closing record (schema 2)
//       periodKey, formulaVersion, generation   the release that scored it
//       readTime            C − 1 µs, as "seconds.nanoseconds"
//       accountCreated      when users/{uid} was created, so that an account
//                           deleted and created again is never taken for it
//       sex, dob            as they were
//       days                { dateKey: day score } of every date that scored
//       sources             { dateKey: the workout's commit time }, for every
//                           workout dated in M, scored or not
//       weighIns            ["id@time"] of every weigh-in read for those dates
//       bodyweights         { dateKey: the as-of bodyweight it was scored at }
//       digest              SHA-256 of all of the above
//
//   users/{uid}/showcase/monthEnd-{M}   only for someone hidden at E
//       { periodKey, visible: false, readTime, source: 'snapshot' }
//
// Day scores use exactly the scorer and bodyweight lookup every live update
// uses, so a month closed this way equals the same month scored live from the
// same saved versions.

'use strict';

const crypto = require('crypto');
const admin = require('firebase-admin');

const { scoreDay, monthEntryFromDays } = require('./reducer');
const { summarizeWorkoutDayV2 } = require('../showcase/reducer_v2');
const { scoringSexOf } = require('../showcase/re_points');
const { canonicalJson } = require('../showcase/store');

const RECORD_SCHEMA = 2;
const RECORD_PREFIX = 'closing-';
const MONTH_END_PREFIX = 'monthEnd-';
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
/** users/{uid}/showcase/monthEnd-{periodKey}: someone hidden when M ended. */
function monthEndRef(uid, periodKey) {
  return userRef(uid).collection('showcase').doc(`${MONTH_END_PREFIX}${periodKey}`);
}

// ── Pure model ───────────────────────────────────────────────────────────────

/** Every date of [periodKey], in order (pure). */
function datesOf(periodKey) {
  const [y, m] = periodKey.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: days }, (_, i) => `${periodKey}-${String(i + 1).padStart(2, '0')}`);
}

/**
 * The read time just before the instant [ms]: one microsecond earlier, the
 * finest a read time can be. A change committed AT [ms] is never included.
 */
function justBefore(ms) {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms - seconds * 1000) * 1e6;
  return nanos >= 1000
    ? new admin.firestore.Timestamp(seconds, nanos - 1000)
    : new admin.firestore.Timestamp(seconds - 1, 1e9 - 1000 + nanos);
}

/** A Firestore Timestamp as "seconds.nanoseconds" (pure). Exact, unlike millis. */
function stamp(ts) {
  if (!ts) return null;
  return `${ts.seconds}.${String(ts.nanoseconds).padStart(9, '0')}`;
}

/** Whether Timestamp [a] is strictly before [b] (pure). */
function isBefore(a, b) {
  return a.seconds !== b.seconds ? a.seconds < b.seconds : a.nanoseconds < b.nanoseconds;
}

const digestOf = (value) => crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');

/** The day score [workoutData] gives on [dateKey] (pure). Null when none. */
function scoreVersion(dateKey, workoutData, bodyweight, sexRaw) {
  if (!workoutData) return null;
  const sex = scoringSexOf(sexRaw);
  const contributions = Object.values(summarizeWorkoutDayV2(dateKey, workoutData, { bodyweight, sex }));
  return scoreDay(dateKey, contributions, bodyweight || null, sex);
}

/**
 * One athlete's closing record from what was read at C − 1 µs (pure).
 *   input: { uid, periodKey, formulaVersion, generation, readTime,
 *            user: { sex, dob, createTime },
 *            workouts: [{ id, data, updateTime }],
 *            bodyweights: { dateKey: as-of bodyweight or null },
 *            weighIns: [{ id, updateTime }] }
 * Null when the athlete had no workout dated in the month.
 */
function buildRecord(input) {
  const { periodKey } = input;
  const workouts = (input.workouts || [])
    .filter((w) => DATE_KEY_RE.test(w.id) && w.id.startsWith(`${periodKey}-`))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  if (!workouts.length) return null;
  const sex = input.user.sex === undefined ? null : input.user.sex;
  const days = {};
  const sources = {};
  const bodyweights = {};
  for (const w of workouts) {
    sources[w.id] = stamp(w.updateTime);
    const bw = (input.bodyweights || {})[w.id] || null;
    bodyweights[w.id] = bw;
    const day = scoreVersion(w.id, w.data, bw, sex);
    if (day) days[w.id] = day;
  }
  const record = {
    schema: RECORD_SCHEMA,
    periodKey,
    uid: input.uid,
    formulaVersion: input.formulaVersion,
    generation: input.generation,
    readTime: stamp(input.readTime),
    accountCreated: stamp(input.user.createTime),
    sex,
    dob: input.user.dob === undefined ? null : input.user.dob,
    days,
    sources,
    weighIns: [...new Set((input.weighIns || []).map((w) => `${w.id}@${stamp(w.updateTime)}`))].sort(),
    bodyweights,
  };
  record.digest = digestOf(record);
  return record;
}

/** Whether [record] is intact: its own digest matches (pure). */
function recordIntact(record) {
  if (!record || record.schema !== RECORD_SCHEMA || typeof record.digest !== 'string') return false;
  const copy = Object.assign({}, record);
  delete copy.digest;
  delete copy.createdAt;
  return digestOf(copy) === record.digest;
}

/** The scored day documents of [record], in date order (pure). */
function eligibleDays(record) {
  return Object.keys(record.days || {}).sort()
    .map((d) => record.days[d])
    .filter((d) => d && Number.isInteger(d.totalPointsUnits) && d.totalPointsUnits > 0);
}

/**
 * The month entry [record] gives (pure), labelled with the formula that
 * scored it, or null when nothing scored. The arithmetic is the live one
 * (reducer.monthEntryFromDays).
 */
function entryFromRecord(uid, periodKey, record, identity) {
  const entry = monthEntryFromDays(uid, periodKey, eligibleDays(record), identity);
  return entry ? Object.assign(entry, { formulaVersion: record.formulaVersion }) : null;
}

module.exports = {
  DATE_KEY_RE,
  MONTH_END_PREFIX,
  RECORD_PREFIX,
  RECORD_SCHEMA,
  buildRecord,
  closingRef,
  datesOf,
  digestOf,
  eligibleDays,
  entryFromRecord,
  isBefore,
  justBefore,
  monthEndRef,
  recordIntact,
  scoreVersion,
  stamp,
};
