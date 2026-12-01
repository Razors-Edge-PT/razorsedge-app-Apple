'use strict';

// The pure rules of the scoring lifecycle (leaderboard/board_formula.js and
// docs/e1rm/LIFECYCLE.md): who may score, when a month closes, which board
// belongs to whom, and what a replaced release does. Firestore is covered by
// test-emulator/leaderboard_lifecycle.spec.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const guard = require('../leaderboard/board_formula');
const { closedStep, lapsedMonths, unfinishedSteps, recoveryState } = require('../leaderboard/cutover');
const { ageBoards, asOfKey, liveBoards } = require('../leaderboard/age_firestore');
const { LEADERBOARD_FORMULA_VERSION: MINE, scoreDay } = require('../leaderboard/reducer');
const { memoryLeaderboardStore, recomputeDates, recomputeMonth } = require('../leaderboard/store');
const { runReconciliation } = require('../leaderboard/reconcile');
const { runDailyLeaderboardMaintenance } = require('../leaderboard/firestore_store');
const job = require('../showcase/rebuild_job');

const { Phase, Role, phaseOf, settlingMonth, previousMonthKey } = guard;
const THEIRS = 'lb2-agg2-re6-e1rm3';

/** A New Zealand wall-clock time. [offset] is +12 in winter and +13 in summer. */
const nz = (text, offset = '+13:00') => Date.parse(`${text}${offset}`);

// ── Months ──────────────────────────────────────────────────────────────────

test('a month is live, then settles until noon on the 1st, then closes for good', () => {
  for (const [at, december, january] of [
    ['2026-11-15T10:00', Phase.LIVE, Phase.LIVE], // later months count as live
    ['2026-12-31T23:59', Phase.LIVE, Phase.LIVE],
    ['2027-01-01T00:00', Phase.SETTLING, Phase.LIVE],
    ['2027-01-01T11:59', Phase.SETTLING, Phase.LIVE],
    ['2027-01-01T12:00', Phase.CLOSED, Phase.LIVE],
    ['2027-01-31T23:59', Phase.CLOSED, Phase.LIVE],
    // The second month end changes January, and never December.
    ['2027-02-01T00:00', Phase.CLOSED, Phase.SETTLING],
    ['2027-02-01T12:00', Phase.CLOSED, Phase.CLOSED],
    ['2027-03-01T00:00', Phase.CLOSED, Phase.CLOSED],
    ['2040-01-01T00:00', Phase.CLOSED, Phase.CLOSED],
  ]) {
    assert.equal(phaseOf('2026-12', nz(at)), december, at);
    assert.equal(phaseOf('2027-01', nz(at)), january, at);
    assert.equal(phaseOf('all_time', nz(at)), Phase.LIVE, 'all time never closes');
  }
});

test('New Zealand decides, in winter, and when daylight saving ends on the 1st', () => {
  assert.equal(phaseOf('2026-06', nz('2026-06-30T23:59', '+12:00')), Phase.LIVE);
  assert.equal(phaseOf('2026-06', nz('2026-07-01T11:59', '+12:00')), Phase.SETTLING);
  assert.equal(phaseOf('2026-06', nz('2026-07-01T12:00', '+12:00')), Phase.CLOSED);
  // 1 April 2029 is a Sunday: the clocks go back at 3 am, so 12 hours after
  // midnight is 11 am.
  assert.equal(phaseOf('2029-03', nz('2029-03-31T23:59')), Phase.LIVE);
  assert.equal(phaseOf('2029-03', nz('2029-04-01T00:00')), Phase.SETTLING);
  assert.equal(phaseOf('2029-03', nz('2029-04-01T10:59', '+12:00')), Phase.SETTLING);
  assert.equal(phaseOf('2029-03', nz('2029-04-01T11:00', '+12:00')), Phase.CLOSED);
});

test('only the month that has just ended can settle', () => {
  assert.equal(previousMonthKey('2027-01'), '2026-12');
  assert.equal(previousMonthKey('2026-12'), '2026-11');
  assert.equal(settlingMonth(nz('2026-12-31T23:59')), null);
  assert.equal(settlingMonth(nz('2027-01-01T00:00')), '2026-12');
  assert.equal(settlingMonth(nz('2027-01-01T11:59')), '2026-12');
  assert.equal(settlingMonth(nz('2027-01-01T12:00')), null);
});

test('age scores follow a settling month, on its last day, and it is never published', () => {
  const settling = nz('2027-03-01T08:00');
  assert.deepEqual(liveBoards(settling), ['2027-03', 'all_time']);
  assert.deepEqual(ageBoards(settling), ['2027-02', '2027-03', 'all_time']);
  assert.deepEqual(ageBoards(nz('2027-03-01T12:00')), ['2027-03', 'all_time']);
  // A 60th birthday on 1 March must not give silver for February.
  assert.equal(asOfKey('2027-02', settling), '2027-02-28');
  assert.equal(asOfKey('2027-03', settling), '2027-03-01');
  assert.equal(asOfKey('all_time', settling), '2027-03-01');
});

// ── Authority ───────────────────────────────────────────────────────────────

test('no authority means the base formula, and a damaged one means nothing', () => {
  assert.deepEqual(guard.authorityFrom(null), { generation: 0, formulaVersion: guard.BASE_FORMULA });
  assert.deepEqual(guard.authorityFrom({ generation: 3, formulaVersion: THEIRS, extra: 1 }),
    { generation: 3, formulaVersion: THEIRS });
  for (const bad of [
    {},
    { generation: 1 },
    { formulaVersion: MINE },
    { generation: 0, formulaVersion: MINE },
    { generation: -1, formulaVersion: MINE },
    { generation: 1.5, formulaVersion: MINE },
    { generation: '1', formulaVersion: MINE },
    { generation: 1, formulaVersion: '' },
    { generation: 1, formulaVersion: 5 },
    // The base formula can never be approved again.
    { generation: 1, formulaVersion: guard.BASE_FORMULA },
  ]) {
    assert.equal(guard.authorityFrom(bad), null, JSON.stringify(bad));
  }
});

test('only an agreeing authority and approval make a release active', () => {
  const base = guard.authorityFrom(null);
  const mine = (generation) => ({ generation, formulaVersion: MINE });
  const theirs = { generation: 2, formulaVersion: THEIRS };
  for (const [authority, approval, approved, role] of [
    [base, null, false, Role.CANDIDATE],
    [mine(1), { generation: 1 }, true, Role.ACTIVE],
    [mine(1), null, false, Role.UNKNOWN], // not approved
    [mine(1), null, true, Role.UNKNOWN], // a damaged approval
    [mine(2), { generation: 1 }, true, Role.UNKNOWN], // the generations differ
    [base, { generation: 1 }, true, Role.UNKNOWN], // the authority was lost
    [theirs, { generation: 1 }, true, Role.SUPERSEDED],
    [theirs, null, true, Role.SUPERSEDED], // even if its own approval is damaged
    [theirs, null, false, Role.CANDIDATE], // the next release, not approved yet
    [null, { generation: 1 }, true, Role.UNKNOWN],
    [null, null, false, Role.UNKNOWN],
  ]) {
    const got = guard.roleFrom(authority, approval, approved);
    assert.equal(got, role, JSON.stringify([authority, approval, approved]));
    assert.equal(guard.whyNotScoring({ role: got, authority }) === null, role === Role.ACTIVE);
  }
});

test('a board belongs to an authority only when its formula and generation both match', () => {
  const authority = { generation: 2, formulaVersion: MINE };
  const marked = guard.markerFields(authority);
  assert.equal(guard.belongsTo(marked, authority), true);
  for (const board of [
    null, {},
    { entryFormulaVersion: MINE },
    { entryGeneration: 2 },
    { ...marked, entryGeneration: 1 },
    { ...marked, entryGeneration: 3 },
    { ...marked, entryFormulaVersion: THEIRS },
  ]) {
    assert.equal(guard.belongsTo(board, authority), false, JSON.stringify(board));
  }
  // Generation 0 never marked its boards, so any mark belongs to someone else.
  const base = guard.authorityFrom(null);
  assert.deepEqual(guard.markerFields(base), {});
  assert.equal(guard.belongsTo(null, base), true);
  assert.equal(guard.belongsTo({ formulaVersion: guard.BASE_FORMULA }, base), true);
  assert.equal(guard.belongsTo(marked, base), false);
  assert.equal(guard.belongsTo({ entryGeneration: 1 }, base), false);
});

// ── A switch that was interrupted ───────────────────────────────────────────

const approval = (phases) => ({
  generation: 1, formulaVersion: MINE, firstMonth: '2026-12',
  periods: ['2026-12', '2027-01', 'all_time'], phases,
});

test('a closed month can be switched once, and only in the next month', () => {
  for (const [at, december, january] of [
    ['2026-12-20T10:00', null, null],
    ['2027-01-01T11:59', null, null], // still settling: an ordinary switch
    ['2027-01-01T12:00', 'interrupted', null],
    ['2027-01-31T23:59', 'interrupted', null],
    ['2027-02-01T00:00', 'lapsed', null],
    ['2027-02-01T12:00', 'lapsed', 'interrupted'],
    ['2027-03-01T00:00', 'lapsed', 'lapsed'],
  ]) {
    assert.equal(closedStep('2026-12', approval(), nz(at)), december, at);
    assert.equal(closedStep('2027-01', approval(), nz(at)), january, at);
    assert.equal(closedStep('all_time', approval(), nz(at)), null);
  }
  const done = approval({ settled: { '2026-12': 1 } });
  for (const at of ['2027-01-01T12:00', '2027-02-01T00:00', '2030-01-01T00:00']) {
    assert.equal(closedStep('2026-12', done, nz(at)), 'done', at);
  }
});

test('a lapsed month never holds up the other boards, and is reported', () => {
  const at = nz('2027-02-10T10:00');
  const inv = (marked, phases) => {
    const a = approval(phases);
    return {
      current: '2027-02',
      authority: { generation: 1, formulaVersion: MINE },
      approval: a,
      approvalExists: true,
      role: Role.ACTIVE,
      boards: a.periods.map((periodKey) => {
        const on = marked.includes(periodKey) ? MINE : guard.BASE_FORMULA;
        return {
          periodKey, kind: 'x', entries: { [on]: 2 }, ages: {}, medals: on,
          marker: on === MINE ? MINE : null, generation: on === MINE ? 1 : null,
        };
      }),
      closedSteps: Object.fromEntries(a.periods.map((p) => [p, closedStep(p, a, at)])),
    };
  };
  const stopped = inv([]);
  assert.deepEqual(lapsedMonths(stopped), ['2026-12']);
  assert.deepEqual(unfinishedSteps(stopped), [
    'switch 2027-01', 'switch all_time', 'settle 2027-01', 'settle all_time', 'publish',
  ]);
  const finished = recoveryState(inv(
    ['2027-01', 'all_time'], { settled: { '2027-01': 1, all_time: 1 }, published: 1 }));
  assert.deepEqual([finished.state, finished.lapsed, finished.waiting], ['switched', ['2026-12'], []]);
  // A month that switched before it closed has nothing left to do.
  const switched = inv(['2026-12', '2027-01', 'all_time'], { settled: { all_time: 1 }, published: 1 });
  assert.deepEqual(lapsedMonths(switched), []);
  assert.deepEqual(unfinishedSteps(switched), ['settle 2027-01']);
});

// ── One formula per total ───────────────────────────────────────────────────

test('a total is never made from day scores on different formulas', async () => {
  const P = '2026-12';
  const scored = (d) => ({
    ...scoreDay(d, [], null, 'M'), formulaVersion: MINE, dateKey: d, periodKey: P,
    totalPointsUnits: 100, categories: {},
  });
  for (const formulaVersion of [guard.BASE_FORMULA, undefined]) {
    const store = memoryLeaderboardStore('amy', { v2Days: [], publicProfile: { username: 'amy' } });
    await store.setRePointDay(`${P}-01`, scored(`${P}-01`));
    await store.setRePointDay(`${P}-02`, { ...scored(`${P}-02`), formulaVersion });
    await assert.rejects(() => recomputeMonth(store, P), (err) => err.staleDays === true);
    await assert.rejects(() => recomputeDates(store, [`${P}-03`]), (err) => err.staleDays === true);
    assert.equal(store._entries.size, 0, 'nothing was published');
  }
});

// ── A release that has been replaced ────────────────────────────────────────

test('its worker stops and leaves the job for the current release', async () => {
  const superseded = Object.assign(new Error('replaced'), { superseded: true });
  const saved = job.newJob(null, { mode: 'full' }, 1);
  let units = 0;
  const io = {
    now: () => 2,
    getJob: async () => saved,
    v2: {},
    unit: async () => {
      units += 1;
      throw superseded;
    },
  };
  // An unknown phase reaches unit() without needing a store.
  await assert.rejects(() => job.rebuildStep({ ...io, getJob: async () => ({ ...saved, phase: 'x' }) }),
    (err) => err.superseded === true);
  assert.equal(units, 1, 'no failed attempt is recorded on the job');
});

test('a job that finds another formula starts again from the workouts', async () => {
  const running = { ...job.newJob(null, { mode: 'leaderboard' }, 1), phase: 'x' };
  const patches = [];
  const io = {
    now: () => 2,
    getJob: async () => running,
    v2: {},
    unit: async (expect, fn) => {
      const patch = await fn({ job: running });
      if (!patches.length) {
        patches.push(null);
        throw Object.assign(new Error('mixed'), { staleDays: true });
      }
      patches.push(patch);
      return true;
    },
  };
  const result = await job.rebuildStep(io);
  assert.deepEqual([result.done, result.error], [false, undefined]);
  const again = patches[1];
  assert.deepEqual([again.mode, again.generation, again.attempts], ['full', running.generation + 1, 0]);
  assert.equal(again.phase, job.newJob(null, { mode: 'full' }, 1).phase);
});

// ── The nightly job ─────────────────────────────────────────────────────────

test('the nightly job settles last month, and closes only closed months', async () => {
  const closed = [];
  const refreshed = [];
  const deps = {
    currentPeriodKey: () => '2027-01',
    listOpenPeriods: async () => ['2026-11', '2026-12', '2027-01', 'all_time'],
    isClosed: (p) => p === '2026-11',
    settlingMonth: () => '2026-12',
    closePeriod: async (p) => closed.push(p),
    listStaleUids: async () => [],
    listQueue: async () => [],
    listDirtyMedalBoards: async () => [],
    refreshMedals: async (p) => refreshed.push(p),
  };
  await runReconciliation(deps);
  assert.deepEqual(closed, ['2026-11']);
  assert.deepEqual(refreshed, ['2026-12', '2027-01', 'all_time']);
  refreshed.length = 0;
  await runReconciliation({ ...deps, settlingMonth: () => null });
  assert.deepEqual(refreshed, ['2027-01', 'all_time']);
});

test('work still waiting on a settling month is reported, and never stops the job', async () => {
  const quiet = { raw: async () => ({ counts: {}, failures: [] }), age: async () => ({}) };
  const waiting = { periodKey: '2026-12', queued: 1, jobs: 2 };
  const out = await runDailyLeaderboardMaintenance(1, { ...quiet, settling: async () => waiting });
  assert.deepEqual([out.unsettled, out.errors], [waiting, []]);
  const failed = await runDailyLeaderboardMaintenance(1, {
    ...quiet, settling: async () => { throw new Error('unavailable'); },
  });
  assert.deepEqual(failed.errors, []);
});
