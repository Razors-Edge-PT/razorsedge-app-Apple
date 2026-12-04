'use strict';

// The pure parts of the formula cut-over. Everything that touches Firestore is
// in test-emulator/leaderboard_formula_cutover.spec.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseArgs, report, inventoryReport, RECOVERY,
} = require('../scripts/cutover_leaderboard_formula');
const {
  planAthlete, planBoard, isSettled, isOver,
  proposedPeriods, boardProblems, recoveryState,
} = require('../leaderboard/cutover');
const {
  BASE_FORMULA, activationFrom, currentMonthKey, isBoardPeriod, markerFields, roleFrom, verifyHistory,
} = require('../leaderboard/board_formula');
const { asOfKey, keepHeldAgeResult } = require('../leaderboard/age_firestore');
const age = require('../leaderboard/age');
const {
  LEADERBOARD_FORMULA_VERSION: NOW_ON,
} = require('../leaderboard/reducer');
const { EXCLUDED_LEADERBOARD_UIDS } = require('../leaderboard/eligibility');

const OLD = 'lb2-agg2-re4-e1rm1';
const NOW = Date.UTC(2026, 11, 5); // 5 December 2026

/** This release, once it has been approved. */
const AUTHORITY = { generation: 1, formulaVersion: NOW_ON };
const MARKED = markerFields(AUTHORITY);

const day = (dateKey, units, formulaVersion = NOW_ON) => ({
  formulaVersion,
  dateKey,
  periodKey: dateKey.slice(0, 7),
  totalPointsUnits: units,
  categories: { horizontalPress: { pointsUnits: units, exerciseId: 'b', slot: 'bench', displayName: 'Bench' } },
});
const ready = (uid, days, extra) => ({
  uid,
  hasAccount: true,
  visible: true,
  state: { formulaVersion: NOW_ON },
  job: { status: 'done' },
  profile: { username: uid },
  days,
  ...extra,
});

test('a dry run is the default, and unsafe or unknown options are refused', () => {
  assert.deepEqual(parseArgs([]), {
    projectId: 'goodlift-us-storage',
    periods: null,
    apply: false,
    verify: false,
    inventory: false,
    bootstrap: false,
    restore: false,
    expect: null,
    help: false,
  });
  assert.equal(parseArgs(['--restore-authority', '--expect', 'lb2-agg2-re5-e1rm2@1']).restore, true);
  assert.deepEqual(
    parseArgs(['--apply', '--periods', 'all_time, 2026-12,2027-01,2026-12']).periods,
    ['2026-12', '2027-01', 'all_time'],
  );
  for (const bad of [
    ['--apply', '--verify'],
    ['--apply', '--inventory'],
    // A restore names exactly what it must produce, and nothing else.
    ['--restore-authority'],
    ['--restore-authority', '--bootstrap', '--expect', 'x@1'],
    ['--expect', 'x@1'],
    ['--restore-authority', '--expect', 'x@1', '--periods', '2026-12,all_time'],
    ['--verify', '--inventory'],
    ['--force'],
    ['--periods'],
    ['--project', '--apply'],
    ['--periods', '2026-12,all_time'], // only an approval names boards
    ['--verify', '--periods', '2026-12'],
    ['--apply', '--periods', '2026-13'],
    ['--apply', '--periods', '2026-11_male'],
    ['--apply', '--periods', '../users'],
    ['--apply', '--periods', '2026-12,'],
    // PowerShell splits an unquoted list, so the rest must not be ignored.
    ['--apply', '--periods', '2026-12', '2027-01', 'all_time'],
    // A completed month can never be re-scored.
    ['--include-closed'],
    ['--drop-unscorable'],
    ['--period', '2026-10'],
  ]) {
    assert.throws(() => parseArgs(bad), undefined, bad.join(' '));
  }
});

test('New Zealand decides which months have ended', () => {
  assert.equal(isOver('2026-11', NOW), true);
  assert.equal(isOver('2026-12', NOW), false);
  assert.equal(isOver('all_time', NOW), false);
  // New Zealand decides: it is already 1 December there.
  assert.equal(isOver('2026-11', Date.UTC(2026, 10, 30, 12)), true);
  assert.equal(isOver('2026-11', Date.UTC(2026, 10, 30, 10)), false);
  assert.equal(asOfKey('2026-11', NOW), '2026-11-30');
  assert.equal(asOfKey('2028-02', Date.UTC(2028, 5, 1)), '2028-02-29');
  assert.equal(asOfKey('2026-12', NOW), '2026-12-05');
});

test('every athlete is ready, has nothing to publish, or blocks the board', () => {
  const P = '2026-12';
  const days = [day('2026-12-02', 500)];
  const plan = (a) => planAthlete(P, a);
  assert.equal(plan(ready('amy', days)).entry.totalPointsUnits, 500);
  assert.equal(plan(ready('amy', days)).entry.formulaVersion, NOW_ON);

  assert.deepEqual(plan(ready('amy', [])), { none: 'no-score' });
  assert.deepEqual(plan(ready('amy', days, { visible: false })), { none: 'hidden' });
  assert.deepEqual(plan(ready('amy', days, { hasAccount: false })), { none: 'no-account' });
  assert.deepEqual(plan(ready(EXCLUDED_LEADERBOARD_UIDS[0], days)), { none: 'excluded' });
  assert.deepEqual(plan(ready('new', [], { state: null, job: null })), { none: 'no-training' });

  const blocked = {
    'old build': { state: { formulaVersion: OLD }, hasWorkouts: true },
    'never built, on the board': { state: null, hasEntry: true },
    running: { job: { status: 'running' } },
    queued: { job: { status: 'queued' } },
    failed: { job: { status: 'error' } },
    'old day': { days: [day('2026-12-02', 500), day('2026-12-03', 400, OLD)] },
    'day with no formula': { days: [{ ...day('2026-12-02', 5), formulaVersion: undefined }] },
  };
  for (const [name, extra] of Object.entries(blocked)) {
    assert.ok(plan(ready('amy', days, extra)).block, name);
  }
  // An opted-out athlete has nothing to publish, so they never hold others up.
  assert.deepEqual(
    plan(ready('amy', days, { visible: false, job: { status: 'running' } })),
    { none: 'hidden' },
  );
});

test('all time takes only a profile on this formula', () => {
  const stale = { schema: 'profileShowcaseV2', e1rmFormulaVersion: 1, rePointsFormulaVersion: 4, categories: {} };
  assert.deepEqual(
    planAthlete('all_time', ready('amy', undefined, { snapshot: stale })),
    { block: 'the profile is on another formula' },
  );
  assert.deepEqual(planAthlete('all_time', ready('amy', undefined, { snapshot: null })), { none: 'no-score' });
});

test('the board plan counts ranks and removals, and settles only when nothing is left', () => {
  const P = '2026-12';
  const input = (extra) => ({
    athletes: [ready('amy', [day('2026-12-02', 500)]), ready('bea', [day('2026-12-03', 600)])],
    entries: new Map([
      ['amy', { uid: 'amy', totalPointsUnits: 700, tieBreakDateKey: '2026-12-02', formulaVersion: OLD }],
      ['bea', { uid: 'bea', totalPointsUnits: 650, tieBreakDateKey: '2026-12-03', formulaVersion: OLD }],
      ['gone', { uid: 'gone', totalPointsUnits: 10, tieBreakDateKey: '2026-12-01', formulaVersion: OLD }],
    ]),
    ages: new Map(),
    board: {},
    ageBoard: null,
    medals: null,
    authority: AUTHORITY,
    over: false,
    live: true,
    asOf: '2026-12-05',
    ...extra,
  });
  const plan = planBoard(P, input());
  assert.deepEqual(plan.from, { [OLD]: 3 });
  assert.deepEqual(plan.changed, ['amy', 'bea']);
  assert.deepEqual(plan.removed, ['gone']);
  assert.equal(plan.rankChanges, 2, 'bea now leads amy');
  assert.ok(Math.abs(plan.largestChangePct - (100 * -200) / 700) < 1e-9);
  // 2 entries + 1 removal + 2 age entries + medals + age board + the marker
  assert.equal(plan.writes, 8);
  assert.equal(isSettled(plan), false);

  const settled = planBoard(P, input({
    entries: new Map([...plan.next].map(([k, v]) => [k, { ...v, updatedAt: 1 }])),
    ages: new Map([...plan.nextAge].map(([k, v]) => [k, { ...v, updatedAt: 1 }])),
    board: MARKED,
    ageBoard: {
      ageModelVersion: age.AGE_MODEL_VERSION, silverUids: [], rankedCount: 0, incompleteCount: 2,
    },
    medals: plan.medals,
  }));
  assert.equal(settled.writes, 0);
  assert.equal(isSettled(settled), true);

  // Each count matters, even when every row is right (N05).
  for (const [counts, left] of [
    [{ rankedCount: 999, incompleteCount: 2 }, 1],
    [{ rankedCount: 0, incompleteCount: 999 }, 1],
    [{ rankedCount: 999, incompleteCount: 999 }, 1],
    [{}, 1],
  ]) {
    const p = planBoard(P, input({
      entries: plan.next,
      ages: plan.nextAge,
      board: MARKED,
      ageBoard: { ageModelVersion: age.AGE_MODEL_VERSION, silverUids: [], ...counts },
      medals: plan.medals,
    }));
    assert.equal(p.writes, left, JSON.stringify(counts));
    assert.deepEqual(p.ageBoard, { silverUids: [], rankedCount: 0, incompleteCount: 2 });
    assert.deepEqual([p.changed, p.ageChanged, p.medals], [[], [], null], 'rows and medals stay');
  }
  // An empty live board must say zero.
  const empty = (ageBoard) => planBoard(P, input({
    athletes: [], entries: new Map(), board: MARKED, medals: plan.medals, ageBoard,
  })).ageBoard;
  const zero = { silverUids: [], rankedCount: 0, incompleteCount: 0 };
  assert.deepEqual(empty({ ageModelVersion: age.AGE_MODEL_VERSION, silverUids: [], rankedCount: 1 }), zero);
  assert.equal(empty({ ageModelVersion: age.AGE_MODEL_VERSION, ...zero }), null);

  // Right entries are not enough: until it is marked, the board stays held for
  // any instance that still finds an old entry.
  const unmarked = planBoard(P, input({
    entries: plan.next, ages: plan.nextAge, medals: plan.medals,
    ageBoard: {
      ageModelVersion: age.AGE_MODEL_VERSION, silverUids: [], rankedCount: 0, incompleteCount: 2,
    },
  }));
  assert.equal(unmarked.writes, 1);
  assert.equal(isSettled(unmarked), false);

  // The formula alone never makes it this release's board.
  const right = {
    entries: plan.next, ages: plan.nextAge, medals: plan.medals,
    ageBoard: {
      ageModelVersion: age.AGE_MODEL_VERSION, silverUids: [], rankedCount: 0, incompleteCount: 2,
    },
  };
  for (const [board, authority] of [
    [{ entryFormulaVersion: NOW_ON }, AUTHORITY], // no generation
    [{ ...MARKED, entryGeneration: 2 }, AUTHORITY], // another generation
    [MARKED, { generation: 2, formulaVersion: 'lb2-agg2-re6-e1rm3' }], // another release
    [{}, { generation: 0, formulaVersion: BASE_FORMULA }], // not approved yet
    [MARKED, null], // a damaged authority
  ]) {
    const p = planBoard(P, input({ ...right, board, authority }));
    assert.deepEqual([p.open, p.writes], [false, 1], JSON.stringify([board, authority]));
  }
  assert.equal(planBoard(P, input({ ...right, board: MARKED })).open, true);
});

// ── Approval and recovery ───────────────────────────────────────────────────

const approval = (extra) => ({
  ...AUTHORITY,
  previousFormula: BASE_FORMULA,
  firstMonth: '2026-12',
  periods: ['2026-12', '2027-01', 'all_time'],
  approvedOn: '2026-12-05',
  ...extra,
});
const settledAll = { '2026-12': 1, '2027-01': 1, all_time: 1 };
const DONE = { settled: settledAll, published: 1 };
const board = (periodKey, kind, extra) => ({
  periodKey, kind, marker: null, entries: { [OLD]: 3 }, ages: {}, medals: OLD, ...extra,
});
const onNew = {
  marker: NOW_ON, generation: 1, entries: { [NOW_ON]: 3 }, ages: { [NOW_ON]: 3 }, medals: NOW_ON,
};
const BASE = { generation: 0, formulaVersion: BASE_FORMULA };
const inventory = (boards, saved) => {
  // A positive history: the bootstrapped generation 0, or this approval.
  const docs = saved
    ? [{ id: 'authority', data: { ...AUTHORITY, previousFormula: BASE_FORMULA } }, { id: NOW_ON, data: saved }]
    : [{ id: 'authority', data: { ...BASE, bootstrap: true } }];
  const history = verifyHistory(docs);
  return {
    current: '2026-12',
    settling: null,
    boards,
    authority: history.authority,
    approval: saved || null,
    approvalExists: !!saved,
    history,
    role: roleFrom(history),
    closedSteps: {},
  };
};

test('an approval counts only when it is complete and covers no earlier month', () => {
  assert.ok(activationFrom(approval()));
  for (const bad of [
    null, {},
    approval({ formulaVersion: OLD }),
    approval({ formulaVersion: undefined }),
    approval({ generation: undefined }),
    approval({ generation: 0 }), // generation 0 is never approved
    approval({ generation: 1.5 }),
    approval({ generation: '1' }),
    approval({ firstMonth: undefined }),
    approval({ firstMonth: 'all_time' }),
    approval({ firstMonth: '2027-01' }), // it would then cover an earlier month
    approval({ periods: undefined }),
    approval({ periods: ['2026-12'] }),
    approval({ periods: ['all_time'] }),
    approval({ periods: ['2026-12', 'all_time', '2026-12_male'] }),
    approval({ periods: ['2026-11', '2026-12', 'all_time'] }),
  ]) {
    assert.equal(activationFrom(bad), null, JSON.stringify(bad));
  }
  assert.equal(isBoardPeriod('2026-12_male'), false);
  // New Zealand decides which month is current.
  assert.equal(currentMonthKey(Date.UTC(2026, 10, 30, 10)), '2026-11');
  assert.equal(currentMonthKey(Date.UTC(2026, 10, 30, 12)), '2026-12');
});

test('the proposed boards are this month, the next, any later board and all time', () => {
  assert.deepEqual(proposedPeriods(inventory([])), ['2026-12', '2027-01', 'all_time']);
  assert.deepEqual(
    proposedPeriods(inventory([
      board('2026-11', 'closed'),
      board('2026-12', 'current'),
      board('2027-04', 'future', { entries: {} }),
      board('all_time', 'all time'),
    ])),
    ['2026-12', '2027-01', '2027-04', 'all_time'],
  );
});

test('a board is a problem only when it uses the new formula the wrong way', () => {
  const ok = [
    [board('2026-11', 'closed'), null],
    [board('2026-11', 'closed', { entries: { [OLD]: 2, 'lb2-agg2-re3-e1rm1': 1, '(none)': 1 } }), approval()],
    [board('2026-12', 'current', onNew), approval()],
    [board('2027-03', 'future', { ...onNew, ages: {} }), approval()],
    [board('2027-03', 'future', { ...onNew, entries: {}, ages: {}, medals: null }), approval()],
  ];
  const problems = (b, a) => boardProblems(b, inventory([b], a));
  for (const [b, a] of ok) assert.deepEqual(problems(b, a), [], b.periodKey);

  const wrong = [
    [board('2026-12', 'current', onNew), null, /not approved/],
    [board('2026-11', 'closed', onNew), approval(), /not approved/],
    [board('2026-12', 'current', { entries: { [NOW_ON]: 1 } }), approval(), /not marked/],
    [board('2026-12', 'current', { ages: { [NOW_ON]: 1 } }), approval(), /not marked/],
    [board('2026-12', 'current', { medals: NOW_ON }), approval(), /not marked/],
    [board('2026-12', 'current', { ...onNew, entries: { [NOW_ON]: 2, [OLD]: 1 } }), approval(), /entries are not/],
    [board('2026-12', 'current', { ...onNew, entries: { [NOW_ON]: 2, '(none)': 1 } }), approval(), /entries are not/],
    [board('2026-12', 'current', { ...onNew, ages: { [OLD]: 1 } }), approval(), /age entries are not/],
    [board('2026-12', 'current', { ...onNew, medals: OLD }), approval(), /medals are not/],
    [board('2026-12', 'current', { ...onNew, generation: 2 }), approval(), /approved generation/],
    [board('2026-12', 'current', { ...onNew, generation: null }), approval(), /do not go together/],
    [board('2026-12', 'current', { generation: 1 }), approval(), /do not go together/],
  ];
  for (const [b, a, why] of wrong) assert.match(problems(b, a).join('; '), why);
});

test('recovery depends on what the boards hold, and old functions are refused in every state', () => {
  const old = [board('2026-11', 'closed'), board('2026-12', 'current'), board('all_time', 'all time')];
  const start = recoveryState(inventory(old));
  assert.equal(start.state, 'not-started');
  assert.deepEqual(start.waiting, []);

  const part = recoveryState(inventory([old[0], board('2026-12', 'current', onNew), old[2]], approval()));
  assert.equal(part.state, 'part-way');
  assert.deepEqual(part.waiting, [
    'switch 2027-01', 'switch all_time',
    'settle 2026-12', 'settle 2027-01', 'settle all_time', 'publish',
  ]);

  const all = [
    old[0],
    ...['2026-12', '2027-01', 'all_time'].map((p) => board(p, 'x', onNew)),
  ];
  assert.equal(recoveryState(inventory(all, approval({ phases: DONE }))).state, 'switched');
  // Every score is right, but a later step stopped.
  for (const [phases, left] of [
    [undefined, ['settle 2026-12', 'settle 2027-01', 'settle all_time', 'publish']],
    [{ settled: { '2026-12': 1, '2027-01': 1 }, published: 1 }, ['settle all_time']],
    [{ settled: settledAll }, ['publish']],
  ]) {
    const s = recoveryState(inventory(all, approval({ phases })));
    assert.equal(s.state, 'part-way', JSON.stringify(phases));
    assert.deepEqual(s.waiting, left);
  }

  const stray = recoveryState(inventory([board('2026-12', 'current', { entries: { [OLD]: 9, [NOW_ON]: 1 } })]));
  assert.equal(stray.state, 'unclear', 'one unmarked score is enough');
  assert.match(stray.refusals.join('; '), /mix formulas on 2026-12/);
  const unknown = (why) => ({ positive: false, why, authority: null, approvals: [] });
  const damaged = recoveryState({
    ...inventory(old), approvalExists: true, history: unknown(`the approval ${NOW_ON} is damaged`), role: 'unknown',
  });
  assert.equal(damaged.state, 'unclear');
  assert.match(damaged.problems.map((p) => p.problem).join('; '), /is damaged.*restore-authority/);
  const lost = recoveryState({
    ...inventory(all, approval()), authority: null, role: 'unknown',
    history: unknown('the scoring authority does not name the latest approval'),
  });
  assert.equal(lost.state, 'unclear', 'approved, but the authority was rolled back');
  assert.match(lost.problems.map((p) => p.problem).join('; '), /does not name the latest approval/);
  const broken = recoveryState({ ...inventory(old), authority: null, role: 'unknown' });
  assert.match(broken.problems.map((p) => p.problem).join('; '), /authority is missing or damaged/);
  const replaced = recoveryState({
    ...inventory(all, approval({ phases: DONE })),
    authority: { generation: 2, formulaVersion: 'lb2-agg2-re6-e1rm3' },
    role: 'superseded',
  });
  assert.equal(replaced.state, 'superseded', 'even when every step is done');

  for (const s of [start, part, stray, damaged, lost, broken, replaced, recoveryState(inventory([]))]) {
    assert.ok(s.refusals.length > 0, s.state);
    assert.ok(RECOVERY[s.state], s.state);
  }
  const text = inventoryReport(inventory([board('2026-12', 'current', { entries: { [NOW_ON]: 1 } })]), stray);
  assert.match(text, /Approved: nothing/);
  assert.match(text, new RegExp(`Scoring now: generation 0, ${BASE_FORMULA}`));
  assert.match(text, /This release: candidate/);
  assert.match(text, /PROBLEM 2026-12: it uses the new formula, but is not approved for it/);
});

test('the report shows counts and hashes, never who', () => {
  const plan = planBoard('2026-12', {
    athletes: [ready('uid-secret', [day('2026-12-02', 5, OLD)], { dob: '1980-05-01' })],
    entries: new Map([['uid-secret', { uid: 'uid-secret', username: 'Name', totalPointsUnits: 5, formulaVersion: OLD }]]),
    ages: new Map(), board: null, ageBoard: null, medals: null,
    over: false, live: true, asOf: '2026-12-05',
  });
  const text = report(plan, 450);
  assert.match(text, /BLOCKED by 1/);
  assert.match(text, /[0-9a-f]{8}: the score for 2026-12-02 is on lb2-agg2-re4-e1rm1/);
  assert.doesNotMatch(text, /uid-secret|Name|1980/);
  assert.match(report({ ...plan, writes: 451 }, 450), /MORE THAN 450/);
});

test('an age score is kept only for the exact entry it was worked out from', () => {
  const raw = { formulaVersion: OLD, totalPointsUnits: 500 };
  const prev = {
    ageComplete: true,
    ageModelVersion: age.AGE_MODEL_VERSION,
    leaderboardFormulaVersion: OLD,
    rawTotalPointsUnits: 500,
    adjustedTotalUnits: 520,
    adjustedCategoryUnits: { horizontalPress: 520 },
  };
  const mismatch = { complete: false, reason: age.REASONS.SOURCE_MISMATCH };
  assert.equal(keepHeldAgeResult(raw, prev, mismatch).totalUnits, 520);

  const dropped = [
    [{ ...raw, formulaVersion: NOW_ON }, { ...prev, leaderboardFormulaVersion: NOW_ON }, mismatch],
    [{ ...raw, totalPointsUnits: 501 }, prev, mismatch],
    [raw, { ...prev, ageComplete: false }, mismatch],
    [raw, { ...prev, ageModelVersion: 'other' }, mismatch],
    [raw, { ...prev, leaderboardFormulaVersion: NOW_ON }, mismatch],
    [raw, null, mismatch],
    [raw, prev, { complete: false, reason: age.REASONS.MISSING_DOB }],
  ];
  for (const args of dropped) assert.equal(keepHeldAgeResult(...args), args[2]);
  const fresh = { complete: true, totalUnits: 999 };
  assert.equal(keepHeldAgeResult(raw, prev, fresh), fresh, 'a real result always wins');
});
