// How saved workout records relate to each other. Pure and read-only.
//
// WES2 saves each day's workout under its date, and only those are scored.
// Older screens used random ids, and an old summary screen could save another
// copy of a day, without its exercise ids, and sometimes of the NEXT day. So a
// record can be a copy, or hold training that is nowhere else, and its best set
// can't show which. Every set is compared, and how often it appears.
//
//   exact      exactly the same sets as another record for its day
//   ambiguous  as exact, but an exercise can only be matched by its name. Two
//              different exercises can share a name.
//   wrongDay   the same sets as a record for the day before or after, which may
//              be where they belong. Its exercises may match only by name.
//   similar    shares a set with a record for its day, or for the day before or
//              after, but they are not the same
//   unique     shares nothing with them
//   noDate     its day can't be known. It is never guessed.
//
// A match is never proof that a record can be changed or deleted.
//
// Pinned mirror of lib/saved_record_match.dart. Both suites assert
// saved_record_vectors.json.

'use strict';

const { localDateKey } = require('../coach/coverage');
const { BODYWEIGHT_TZ, setLoadBasis } = require('./bodyweight');

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
// A day, perhaps with a time, perhaps with its time zone.
const STAMP_RE = new RegExp('^(\\d{4}-\\d{2}-\\d{2})'
  + '(?:[T ](?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d{1,9})?)?'
  + '([zZ]|[+-](?:[01]\\d|2[0-3]):?[0-5]\\d)?)?$');

const text = (v) => (v === null || v === undefined ? '' : String(v).trim().toLowerCase());

function number(v) {
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Every set that was lifted, as it is compared. */
function setsOf(exercises) {
  const out = [];
  for (const row of Array.isArray(exercises) ? exercises : []) {
    if (!row || typeof row !== 'object' || !Array.isArray(row.sets)) continue;
    // Usually one. An old row has none, and a damaged one can have two.
    const ids = [...new Set([text(row.exerciseId), text(row.id)])].filter(Boolean).sort();
    const name = text(row.name);
    for (const s of row.sets) {
      if (!s || typeof s !== 'object') continue;
      // The names older screens saved are read as scoring reads them (CR03.a).
      const pick = (a, b) => (a !== null && a !== undefined ? a : b);
      const weight = number(pick(s.weight, s.actualWeight));
      const reps = number(pick(s.reps, s.actualReps));
      if (weight === null && reps === null) continue; // nothing was lifted
      const unit = text(s.unit !== null && s.unit !== undefined ? s.unit : row.unit) || 'kg';
      const added = number(s.weightAdded);
      out.push({
        id: ids.length === 1 ? ids[0] : null, // null: only its name can say
        identity: ids.length ? `id:${ids.join('/')}` : `name:${name}`,
        name,
        // A missing RIR is not a RIR of 0.
        exact: [setLoadBasis(s), unit, weight, added !== null ? added : number(s.addedWeight), reps, number(pick(s.rir, s.actualRir))]
          .join('|'),
        load: `${weight} x ${reps}`,
      });
    }
  }
  return out;
}

function count(keys) {
  const out = new Map();
  for (const k of keys) out.set(k, (out.get(k) || 0) + 1);
  return out;
}

/** The same sets, each the same number of times, with the same ids. */
function sameIds(a, b) {
  if (a.length !== b.length) return false;
  // Only a proven id makes an exact copy: a name alone never does (CR03.b).
  if (a.some((s) => s.id === null) || b.some((s) => s.id === null)) return false;
  const key = (s) => `${s.identity}|${s.exact}`;
  const left = count(b.map(key));
  return [...count(a.map(key))].every(([k, n]) => left.get(k) === n);
}

/**
 * The same sets, each the same number of times. Two sets may match by name,
 * unless both have ids and they differ.
 */
function sameNames(a, b) {
  if (a.length !== b.length) return false;
  // First pair up everything with the same id. That never prevents a match.
  const key = (s) => `${s.id}|${s.exact}`;
  const paired = count(b.filter((s) => s.id !== null).map(key));
  const used = new Map();
  const restA = a.filter((s) => {
    const n = used.get(key(s)) || 0;
    if (s.id === null || n >= (paired.get(key(s)) || 0)) return true;
    used.set(key(s), n + 1);
    return false;
  });
  const restB = b.filter((s) => {
    const n = used.get(key(s)) || 0;
    if (s.id === null || n === 0) return true;
    used.set(key(s), n - 1);
    return false;
  });
  const byName = (s) => `${s.name}|${s.exact}`;
  const allA = count(restA.map(byName));
  const allB = count(restB.map(byName));
  const idsA = count(restA.filter((s) => s.id !== null).map(byName));
  const idsB = count(restB.filter((s) => s.id !== null).map(byName));
  // What has an id on one side needs a partner without one on the other.
  return allA.size === allB.size && [...allA].every(([k, n]) => allB.get(k) === n
    && (idsA.get(k) || 0) + (idsB.get(k) || 0) <= n);
}

function sharesASet(a, b) {
  const keys = (s) => [
    ...(s.id !== null ? [`id:${s.id}|${s.load}`] : []),
    ...(s.name ? [`name:${s.name}|${s.load}`] : []),
  ];
  const theirs = new Set(b.flatMap(keys));
  return a.flatMap(keys).some((k) => theirs.has(k));
}

function matchSets(record, sameDay, nearby) {
  if (!record.length) return 'unique';
  if (sameDay.some((o) => sameIds(record, o))) return 'exact';
  if (sameDay.some((o) => sameNames(record, o))) return 'ambiguous';
  if (nearby.some((o) => sameIds(record, o) || sameNames(record, o))) return 'wrongDay';
  return [...sameDay, ...nearby].some((o) => sharesASet(record, o)) ? 'similar' : 'unique';
}

/** Whether a record with this id is the one WES2 and scoring use for its date. */
const isDayRecord = (id) => DAY_KEY_RE.test(id);

/** [key] moved by [days], or null when [key] is not a real day. */
function shiftDay(key, days) {
  const at = new Date(`${key}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== key) return null;
  return new Date(at.getTime() + days * 86400000).toISOString().slice(0, 10);
}

/**
 * The day a record is for (`YYYY-MM-DD`), or null when it can't be known. A
 * moment in time is read in New Zealand, as scoring reads weigh-ins. A date
 * with no time zone is already a local one.
 */
function recordDayKey(id, date) {
  if (isDayRecord(id)) return shiftDay(id, 0);
  if (date && typeof date.toDate === 'function') return localDateKey(date.toDate(), BODYWEIGHT_TZ);
  const s = typeof date === 'string' ? date.trim() : '';
  const found = STAMP_RE.exec(s);
  if (!found || !shiftDay(found[1], 0)) return null;
  if (!found[2]) return found[1];
  const at = new Date(s.toUpperCase().replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(at.getTime()) ? null : localDateKey(at, BODYWEIGHT_TZ);
}

/**
 * How each record that is NOT a day's own record compares with the others, by
 * id. [records] is a list of `[id, data]`.
 *
 * It is compared with the day's own records, and with any other record whose id
 * comes first. So of two identical extra records, only one is a copy.
 */
function matchRecords(records) {
  const byDay = new Map();
  const add = (day, sets) => {
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(sets);
  };
  const others = [];
  for (const [id, data] of records) {
    const day = recordDayKey(id, data && data.date);
    const sets = setsOf(data && data.exercises);
    if (!isDayRecord(id)) others.push({ id, day, sets });
    else if (day) add(day, sets);
  }
  others.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out = new Map();
  for (const { id, day, sets } of others) {
    if (!day) {
      out.set(id, 'noDate');
      continue;
    }
    const on = (offset) => byDay.get(shiftDay(day, offset)) || [];
    out.set(id, matchSets(sets, on(0), [...on(-1), ...on(1)]));
    add(day, sets);
  }
  return out;
}

module.exports = { isDayRecord, matchRecords, recordDayKey };
