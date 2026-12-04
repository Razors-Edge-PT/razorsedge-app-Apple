'use strict';

// The pure parts of closing a month from the database as it was committed
// before its deadlines (leaderboard/closing.js, leaderboard/closer.js).
// Every expected value is written out by hand from the owner's rules: noon
// (C) for training, midnight (E) for visibility, privacy now. The emulator
// specs (test-emulator/leaderboard_closer.spec.js) run the real capture.

const test = require('node:test');
const assert = require('node:assert/strict');

if (!require('firebase-admin').apps.length) {
  require('firebase-admin').initializeApp({ projectId: 'closing-unit-test' });
}
const admin = require('firebase-admin');

const closing = require('../leaderboard/closing');
const closer = require('../leaderboard/closer');
const guard = require('../leaderboard/board_formula');
const { LEADERBOARD_FORMULA_VERSION: MINE } = require('../leaderboard/reducer');

const M = '2026-12';

test('a month has every one of its dates, and only them', () => {
  assert.equal(closing.datesOf('2026-12').length, 31);
  assert.equal(closing.datesOf('2028-02').length, 29);
  assert.equal(closing.datesOf('2027-02')[27], '2027-02-28');
  assert.equal(closing.datesOf('2026-11')[0], '2026-11-01');
});

test('the read time is one microsecond before the deadline, never rounded', () => {
  // C(2026-12) is 12:00 on 1 January 2027 in New Zealand: 23:00 UTC on 31 December.
  const c = guard.closingTimeOf('2026-12');
  assert.equal(new Date(c).toISOString(), '2026-12-31T23:00:00.000Z');
  const t = closing.justBefore(c);
  assert.equal(t.seconds, Date.UTC(2026, 11, 31, 23) / 1000 - 1);
  assert.equal(t.nanoseconds, 999999000);
  // E(2026-12) is midnight that morning: 11:00 UTC on 31 December.
  assert.equal(new Date(guard.endTimeOf('2026-12')).toISOString(), '2026-12-31T11:00:00.000Z');
  // Daylight saving ends on 1 April 2029: noon is then 00:00 UTC.
  assert.equal(new Date(guard.closingTimeOf('2029-03')).toISOString(), '2029-04-01T00:00:00.000Z');
  assert.equal(new Date(guard.endTimeOf('2029-03')).toISOString(), '2029-03-31T11:00:00.000Z');
  // A time that is not a whole second keeps its microseconds.
  const odd = closing.justBefore(Date.UTC(2027, 0, 1, 0, 0, 0, 250));
  assert.equal(odd.nanoseconds, 249999000);
  assert.equal(closing.stamp(t), `${t.seconds}.999999000`);
  assert.equal(closing.isBefore(t, admin.firestore.Timestamp.fromMillis(c)), true);
  assert.equal(closing.isBefore(admin.firestore.Timestamp.fromMillis(c), t), false);
});

const ts = (iso) => admin.firestore.Timestamp.fromMillis(Date.parse(iso));
/** A bench press workout, in the stored shape (the catalogue's bench id). */
const bench = (kg, reps) => ({
  exercises: [{ exerciseId: 'AmfUWbF1DH3I7qPAdh5k', name: 'x', sets: [{ weight: kg, reps }] }],
});
const input = (extra) => Object.assign({
  uid: 'amy',
  periodKey: M,
  formulaVersion: MINE,
  generation: 1,
  readTime: closing.justBefore(guard.closingTimeOf(M)),
  user: { sex: 'Female', dob: '1990-01-01', createTime: ts('2025-01-01T00:00:00Z') },
  workouts: [
    { id: '2026-12-03', data: bench(60, 5), updateTime: ts('2026-12-03T05:00:00Z') },
    { id: '2026-12-31', data: {}, updateTime: ts('2026-12-31T22:59:00Z') },
    { id: '2027-01-01', data: bench(200, 1), updateTime: ts('2026-12-31T22:00:00Z') },
  ],
  bodyweights: { '2026-12-03': { weightKg: 70, dateKey: '2026-12-01' } },
  weighIns: [{ id: 'w1', updateTime: ts('2026-12-01T05:00:00Z') }],
}, extra || {});

test('a record holds the month\'s workouts as they were, every one, and nothing from another month', () => {
  const r = closing.buildRecord(input());
  assert.deepEqual(Object.keys(r.sources), ['2026-12-03', '2026-12-31'], 'an empty workout still counts as evidence');
  assert.deepEqual(Object.keys(r.days), ['2026-12-03'], 'only a date that scored has a day score');
  assert.equal(r.days['2026-12-03'].dateKey, '2026-12-03');
  assert.equal(r.days['2026-12-03'].formulaVersion, MINE);
  assert.equal(r.sex, 'Female');
  assert.equal(r.dob, '1990-01-01');
  assert.equal(r.accountCreated, closing.stamp(ts('2025-01-01T00:00:00Z')));
  assert.deepEqual(r.weighIns, [`w1@${closing.stamp(ts('2026-12-01T05:00:00Z'))}`]);
  assert.equal(r.schema, 2);
  assert.ok(closing.recordIntact(r));
  assert.equal(closing.buildRecord(input({ workouts: [] })), null, 'no workout, no record');
});

test('a record\'s digest covers every input: any change is a different record', () => {
  const base = closing.buildRecord(input());
  const variants = [
    input({ user: { sex: 'Male', dob: '1990-01-01', createTime: ts('2025-01-01T00:00:00Z') } }),
    input({ user: { sex: 'Female', dob: '1950-01-01', createTime: ts('2025-01-01T00:00:00Z') } }),
    input({ user: { sex: 'Female', dob: '1990-01-01', createTime: ts('2026-12-20T00:00:00Z') } }),
    input({ generation: 2 }),
    input({ weighIns: [{ id: 'w2', updateTime: ts('2026-12-01T05:00:00Z') }] }),
    input({ workouts: input().workouts.map((w) => (w.id === '2026-12-31' ? { ...w, updateTime: ts('2026-12-31T22:59:30Z') } : w)) }),
  ];
  for (const v of variants) assert.notEqual(closing.buildRecord(v).digest, base.digest);
  assert.equal(closing.buildRecord(input()).digest, base.digest, 'the same inputs always give the same record');
  const tampered = Object.assign({}, base, { dob: '1950-01-01' });
  assert.equal(closing.recordIntact(tampered), false);
});

// ── Finalising (closer.planFinal) ───────────────────────────────────────────

const day = (dateKey, units) => ({
  formulaVersion: MINE,
  dateKey,
  periodKey: dateKey.slice(0, 7),
  totalPointsUnits: units,
  categories: { horizontalPress: { pointsUnits: units, exerciseId: 'barbell_bench_press', slot: 'bench', displayName: 'Bench' } },
});
const record = (uid, units, extra) => Object.assign({
  schema: 2, periodKey: M, uid, formulaVersion: MINE, generation: 1, accountCreated: '100.000000000',
  dob: '1990-01-01', sex: null,
  days: Object.fromEntries(units.map((u, i) => [`2026-12-${String(i + 2).padStart(2, '0')}`, day(`2026-12-${String(i + 2).padStart(2, '0')}`, u)])),
}, extra || {});
const athlete = (uid, units, extra) => Object.assign({
  uid,
  record: units ? record(uid, units) : null,
  account: { exists: true, visible: true, createdStamp: '100.000000000' },
  hiddenAtE: false,
  profile: { username: uid },
  saved: null,
}, extra || {});
const plan = (athletes, entries) => closer.planFinal(M, {
  athletes, entries: entries || new Map(), ages: new Map(), ageBoard: null, medals: null,
  owner: { generation: 1, formulaVersion: MINE },
});

test('who takes part: an account that is the one at noon, shown now, and not hidden when the month ended', () => {
  const p = plan([
    athlete('amy', [300, 200]),
    athlete('ben', [400], { hiddenAtE: true }),
    athlete('cat', [500], { account: { exists: true, visible: false, createdStamp: '100.000000000' } }),
    athlete('dan', [600], { account: { exists: false, visible: false, createdStamp: null } }),
    athlete('eve', [700], { account: { exists: true, visible: true, createdStamp: '999.000000000' } }),
    athlete('fay', null),
    athlete('LWXGJ5SlIzM4OxEkOdTuv6d1c5b2', [900]),
  ]);
  assert.deepEqual([...p.next.keys()].sort(), ['amy']);
  assert.equal(p.next.get('amy').totalPointsUnits, 500, '300 + 200');
  assert.equal(p.next.get('amy').formulaVersion, MINE);
  assert.equal(p.next.get('amy').tieBreakDateKey, '2026-12-03');
  assert.deepEqual(p.none, {
    'hidden-at-end': 1, hidden: 1, 'no-account': 2, 'no-record': 1, excluded: 1,
  });
  // Someone hidden now, who was shown at the end of the month, gets the final
  // result back if they return. Nobody else has a copy made.
  assert.deepEqual([...p.saved.keys()], ['cat']);
  assert.equal(p.saved.get('cat').entry.totalPointsUnits, 500);
  assert.equal(p.nextAge.get('amy').uid, 'amy');
  assert.equal(p.nextAge.get('amy').ageModelVersion !== undefined, true);
});

test('finalising writes only what differs, removes who no longer takes part, and replaces stale copies', () => {
  const stale = { uid: 'old', totalPointsUnits: 50, formulaVersion: MINE };
  const first = plan([athlete('amy', [300])], new Map([['old', stale]]));
  assert.deepEqual(first.changed, ['amy']);
  assert.deepEqual(first.removed, ['old']);
  const again = plan([athlete('amy', [300])], new Map([['amy', first.next.get('amy')]]));
  assert.deepEqual(again.changed, []);
  assert.deepEqual(again.removed, []);
  // A copy kept for someone shown again, or for a month they never took part
  // in, is removed. One that is still right is left alone.
  const copies = plan([
    athlete('amy', [300], { saved: { [M]: { entry: stale, age: null, silver: false } } }),
    athlete('ben', [400], { hiddenAtE: true, account: { exists: true, visible: false, createdStamp: '100.000000000' },
      saved: { [M]: { entry: stale, age: null, silver: false } } }),
  ]);
  assert.deepEqual(copies.saved.get('amy'), null);
  assert.deepEqual(copies.saved.get('ben'), null);
  assert.deepEqual(copies.savedChanged.sort(), ['amy', 'ben']);
});

test('the medals of a final month are worked out from its final entries, under the formula that scored them', () => {
  const p = plan([athlete('amy', [300]), athlete('ben', [500]), athlete('cat', [100])]);
  assert.equal(p.medals.formulaVersion, MINE);
  assert.equal(p.medals.rePointsFormulaVersion, Number(/-re(\d+)-/.exec(MINE)[1]));
  assert.deepEqual(p.medals.categories.horizontalPress.map((w) => w.uid), ['ben', 'amy', 'cat']);
  assert.equal(closer.rePointsVersionOf('lb2-agg2-re5-e1rm2'), 5);
});

test('a capture is chained: a page that is missing, reordered or changed breaks it', () => {
  const pages = [{ phase: 'close', n: 1, digests: { a: '1' } }, { phase: 'close', n: 2, digests: { b: '2' } }];
  const chain = closer.chainOf(pages);
  assert.notEqual(closer.chainOf(pages.slice(0, 1)), chain);
  assert.notEqual(closer.chainOf([pages[1], pages[0]]), chain);
  assert.notEqual(closer.chainOf([pages[0], { ...pages[1], digests: { b: '3' } }]), chain);
  assert.equal(closer.chainOf(pages), chain);
});

test('an orphan (listed, with no account now or at noon) is left exactly as it is, and reported', () => {
  const orphan = { uid: 'gone', periodKey: M, totalPointsUnits: 40, formulaVersion: MINE };
  const p = plan([
    athlete('amy', [300]),
    athlete('gone', null, { account: { exists: false, visible: false, createdStamp: null } }),
  ], new Map([['gone', orphan]]));
  assert.deepEqual(p.removed, [], 'never removed without a decision');
  assert.equal(p.next.get('gone'), orphan);
  assert.equal(p.none.orphan, 1);
  // An account that existed at noon and is gone now was deleted: privacy.
  const deleted = plan([athlete('del', [500], { account: { exists: false, visible: false, createdStamp: null } })],
    new Map([['del', { uid: 'del', totalPointsUnits: 500, formulaVersion: MINE }]]));
  assert.deepEqual(deleted.removed, ['del']);
});

test('AV1: obsolete authority or an obsolete capture failure never mutates progress', async (t) => {
  const part = { cursor: 'amy', pages: 1, digest: 'page-one', complete: false };
  const observed = { generation: 1, formulaVersion: MINE, status: 'capturing-close',
    close: part, lease: { holder: 'A', untilMs: 1000 } };
  let current = observed;
  let scoring = { role: guard.Role.UNKNOWN, authority: null };
  let writes = 0;
  t.mock.method(closer.timing, 'now', () => 500);
  t.mock.method(guard, 'readScoring', async () => scoring);
  t.mock.method(admin.firestore(), 'runTransaction', async (fn) => fn({
    get: async () => ({ exists: true, data: () => current }), update: () => { writes++; },
  }));
  assert.equal(await closer.acquireLease(M, 'A'), false);
  assert.equal(await closer.markUnprovable(M, 'read expired', observed, 'close', 'A'), false);
  scoring = { role: guard.Role.ACTIVE, authority: { generation: 1, formulaVersion: MINE } };
  for (const changed of [
    { status: 'captured', close: { ...part, complete: true } },
    { lease: { holder: 'B', untilMs: 1100 } },
    { lease: { holder: 'A', untilMs: 499 } },
    { close: { ...part, pages: 2, cursor: 'bea' } },
    { generation: 2 },
  ]) {
    current = { ...observed, ...changed };
    assert.equal(await closer.markUnprovable(M, 'read expired', observed, 'close', 'A'), false);
  }
  assert.equal(writes, 0);
  current = observed;
  assert.equal(await closer.markUnprovable(M, 'read expired', observed, 'close', 'A'), true);
  assert.equal(writes, 1);
});

test('AV3: retaining an orphan cannot certify a different formula in raw or age', () => {
  const gone = athlete('former', null, { account: { exists: false, visible: false, createdStamp: null } });
  const input = { athletes: [gone, athlete('amy', [123])], owner: { generation: 1, formulaVersion: MINE },
    ageBoard: null, medals: null };
  for (const [raw, age] of [[guard.BASE_FORMULA, MINE], [MINE, guard.BASE_FORMULA]]) {
    assert.throws(() => closer.planFinal(M, { ...input,
      entries: new Map([['former', { uid: 'former', formulaVersion: raw, totalPointsUnits: 850 }]]),
      ages: new Map([['former', { uid: 'former', leaderboardFormulaVersion: age }]]),
    }), /incompatible orphan/);
  }
});
