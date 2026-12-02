'use strict';

// CR01.a: scoring needs positive authority (docs/e1rm/LIFECYCLE.md, rule 1).
// The real readScoring, boardStateOf and private-write guard are given a
// synthetic, read-only Firestore. A missing, damaged or disagreeing authority
// is indeterminate: no board opens, no private score or rebuild step is
// written, and no hand-over is attempted. Only a bootstrapped generation 0, or
// an authority confirmed by its own approval, lets anything happen.
//
// This is the failing-before / passing-after fixture from the correction
// register. On 66ebe0d0 the private guard let three of these states through.

const test = require('node:test');
const assert = require('node:assert/strict');

const guard = require('../leaderboard/board_formula');
const { LEADERBOARD_FORMULA_VERSION: MINE } = require('../leaderboard/reducer');

const { BASE_FORMULA, BoardState, Role } = guard;
/** The private-data guard every V1/V2 transaction and the worker call. */
const assertPrivate = guard.assertMayWritePrivate || guard.assertNotSuperseded;

const THEIRS = 'lb2-agg2-re6-e1rm3';
const NOW = Date.parse('2027-03-10T10:00:00+13:00');
const LIVE = '2027-03';
const NEXT = '2027-04';

/** A read-only Firestore holding [docs] (path → data), as a transaction reader. */
function world(docs) {
  const snap = (path) => ({
    exists: Object.prototype.hasOwnProperty.call(docs, path),
    data: () => docs[path],
    get: (f) => docs[path][f],
  });
  return {
    async get(target) {
      if (target.path) return snap(target.path);
      // A query: only `entries` of a board is ever queried here.
      const parent = target._queryOptions.parentPath.relativeName;
      const prefix = `${parent}/entries/`;
      const hits = Object.keys(docs).filter((p) => p.startsWith(prefix));
      return { empty: hits.length === 0, size: hits.length, docs: hits.map(snap) };
    },
  };
}

const AUTHORITY = 'leaderboardActivation/authority';
const approvalOf = (formula) => `leaderboardActivation/${formula}`;
const approval = (generation, extra) => Object.assign({
  generation, formulaVersion: MINE, firstMonth: LIVE, periods: [LIVE, 'all_time'], approvedOn: `${LIVE}-01`,
}, extra || {});

if (!require('firebase-admin').apps.length) {
  require('firebase-admin').initializeApp({ projectId: 'authority-unit-test' });
}

async function outcome(docs) {
  const reader = world(docs);
  const scoring = await guard.readScoring(reader);
  const board = await guard.boardStateOf(NEXT, reader, NOW);
  let privateWrite = 'allowed';
  try {
    await assertPrivate(reader);
  } catch (err) {
    privateWrite = err.superseded ? 'hand-over' : 'refused';
  }
  return { role: scoring.role, board: board.state, privateWrite };
}

test('a bootstrapped legacy authority is the only generation 0', async () => {
  const base = { generation: 0, formulaVersion: BASE_FORMULA, bootstrap: true };
  // This code is the candidate under generation 0 (or active, for the guard
  // release, whose formula is the base one).
  const got = await outcome({ [AUTHORITY]: base });
  const expectedRole = MINE === BASE_FORMULA ? Role.ACTIVE : Role.CANDIDATE;
  assert.equal(got.role, expectedRole);
  assert.equal(got.privateWrite, 'allowed', 'a candidate prepares private data');
});

test('lost or invalid authority is indeterminate: nothing opens and nothing private is written', async () => {
  for (const [name, docs] of [
    ['no authority, no approval (never bootstrapped, or lost)', {}],
    ['G approval survives, authority removed', { [approvalOf(MINE)]: approval(1) }],
    ['negative generation', { [AUTHORITY]: { generation: -1, formulaVersion: MINE } }],
    ['fractional generation', { [AUTHORITY]: { generation: 1.5, formulaVersion: MINE } }],
    ['generation 0 that names another formula', { [AUTHORITY]: { generation: 0, formulaVersion: MINE } }],
    ['authority names an approval that does not exist',
      { [AUTHORITY]: { generation: 2, formulaVersion: THEIRS } }],
    ['authority and its approval disagree on the generation',
      { [AUTHORITY]: { generation: 2, formulaVersion: THEIRS },
        [approvalOf(THEIRS)]: approval(1, { formulaVersion: THEIRS }) }],
    ['authority confirmed, but generation 0 with an approval present',
      { [AUTHORITY]: { generation: 0, formulaVersion: BASE_FORMULA, bootstrap: true },
        [approvalOf(MINE)]: approval(1) }],
  ]) {
    const got = await outcome(docs);
    assert.equal(got.role, Role.UNKNOWN, name);
    assert.equal(got.board, BoardState.HELD, `${name}: no board opens`);
    assert.equal(got.privateWrite, 'refused', `${name}: no private score, job step or hand-over`);
  }
});

test('an unmarked new month never opens without positive authority', async () => {
  // The register's interleaving: G approved, authority lost, next month
  // created unmarked. Neither an open board nor its first score may appear.
  const docs = {
    [approvalOf(MINE)]: approval(1),
    [`leaderboards/${NEXT}`]: { periodKey: NEXT, kind: 'month' },
  };
  const state = await guard.boardStateOf(NEXT, world(docs), NOW);
  assert.equal(state.state, BoardState.HELD);
  assert.equal(state.open, null);
});

test('a valid authority still works for its active release and fences the others', async () => {
  const valid = {
    [AUTHORITY]: { generation: 1, formulaVersion: MINE },
    [approvalOf(MINE)]: approval(1),
  };
  assert.deepEqual(await outcome(valid), { role: Role.ACTIVE, board: BoardState.OPEN, privateWrite: 'allowed' });

  const replaced = {
    [AUTHORITY]: { generation: 2, formulaVersion: THEIRS },
    [approvalOf(THEIRS)]: approval(2, { formulaVersion: THEIRS }),
    [approvalOf(MINE)]: approval(1),
  };
  assert.deepEqual(await outcome(replaced),
    { role: Role.SUPERSEDED, board: BoardState.HELD, privateWrite: 'hand-over' });

  // A newer, confirmed authority with no approval of this code: it can never
  // be approved, so it hands over.
  const passedOver = {
    [AUTHORITY]: { generation: 2, formulaVersion: THEIRS },
    [approvalOf(THEIRS)]: approval(2, { formulaVersion: THEIRS }),
  };
  assert.equal((await outcome(passedOver)).privateWrite, 'hand-over');
});
