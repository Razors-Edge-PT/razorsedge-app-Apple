'use strict';

// CR01.a: scoring needs a POSITIVE activation history (docs/e1rm/LIFECYCLE.md,
// rule 1). The real verifyHistory, readScoring, boardStateOf, the private-write
// guard and restorePlan are given a synthetic, read-only Firestore. The
// expected roles are written out by hand from the rule, never computed with
// the code under test: an authority counts only when it agrees with the WHOLE
// chain of approvals, read by one query.
//
// T1.3 is the register's probe: a genuine-shaped generation 0 next to G's
// generation-1 approval. On 997aad22 the guard release (P) called itself
// active there and scored.

const test = require('node:test');
const assert = require('node:assert/strict');

const guard = require('../leaderboard/board_formula');
const { restorePlan } = require('../leaderboard/cutover');
const { LEADERBOARD_FORMULA_VERSION: MINE } = require('../leaderboard/reducer');

const { BASE_FORMULA, BoardState, Role } = guard;

// The three releases of the rollout, by their formulas.
const P = 'lb2-agg2-re4-e1rm1'; // the guard release: 1.7.61's formula, the base
const G = 'lb2-agg2-re5-e1rm2'; // GoodLift
const X = 'lb2-agg2-re6-e1rm3'; // a later release
const NOW = Date.parse('2027-03-10T10:00:00+13:00');
const LIVE = '2027-03';
const NEXT = '2027-04';

assert.equal(BASE_FORMULA, P);
assert.ok(MINE === P || MINE === G, 'this checkout is P or G');

if (!require('firebase-admin').apps.length) {
  require('firebase-admin').initializeApp({ projectId: 'authority-unit-test' });
}

/** A read-only Firestore holding [docs] (path → data), as a transaction reader. */
function world(docs) {
  const snap = (path) => ({
    id: path.split('/').pop(),
    exists: Object.prototype.hasOwnProperty.call(docs, path),
    data: () => docs[path],
    get: (f) => docs[path][f],
  });
  return {
    async get(target) {
      if (target.path) return snap(target.path);
      const o = target._queryOptions;
      const parent = o.parentPath.relativeName;
      const prefix = parent ? `${parent}/${o.collectionId}/` : `${o.collectionId}/`;
      let hits = Object.keys(docs).filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'));
      if (o.limit) hits = hits.slice(0, o.limit);
      return { empty: hits.length === 0, size: hits.length, docs: hits.map(snap) };
    },
  };
}

const AUTHORITY = 'leaderboardActivation/authority';
const at = (formula) => `leaderboardActivation/${formula}`;
const approval = (formula, generation, previousFormula, extra) => Object.assign({
  generation, formulaVersion: formula, previousFormula, firstMonth: LIVE, periods: [LIVE, 'all_time'],
  approvedOn: `${LIVE}-05`,
}, extra || {});
const authority = (formula, generation, previousFormula) => ({ generation, formulaVersion: formula, previousFormula });
const BOOTSTRAP = { generation: 0, formulaVersion: P, bootstrap: true };

/** The role release [mine] would have in [docs]. */
function roleOf(docs, mine) {
  const list = Object.entries(docs).filter(([p]) => p.startsWith('leaderboardActivation/'))
    .map(([p, data]) => ({ id: p.split('/')[1], data }));
  return guard.roleFrom(guard.verifyHistory(list), mine);
}

async function outcome(docs) {
  const reader = world(docs);
  const scoring = await guard.readScoring(reader);
  const board = await guard.boardStateOf(NEXT, reader, NOW);
  let privateWrite = 'allowed';
  try {
    await guard.assertMayWritePrivate(reader);
  } catch (err) {
    privateWrite = err.superseded ? 'hand-over' : 'refused';
  }
  return { role: scoring.role, board: board.state, privateWrite };
}

// ── The truth table (RAP-v1, T1.1–T1.7) ─────────────────────────────────────

const STATES = {
  'T1.1 bootstrap only': [{ [AUTHORITY]: BOOTSTRAP }, Role.ACTIVE, Role.CANDIDATE],
  'T1.2 G approved, generation 1': [{
    [AUTHORITY]: authority(G, 1, P), [at(G)]: approval(G, 1, P),
  }, Role.SUPERSEDED, Role.ACTIVE],
  'T1.3 the probe: generation 0 beside G\'s approval': [{
    [AUTHORITY]: BOOTSTRAP, [at(G)]: approval(G, 1, P),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'T1.4 authority deleted, G approved': [{ [at(G)]: approval(G, 1, P) }, Role.UNKNOWN, Role.UNKNOWN],
  'T1.5 authority rolled back from generation 2 to 1': [{
    [AUTHORITY]: authority(G, 1, P), [at(G)]: approval(G, 1, P), [at(X)]: approval(X, 2, G),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'T1.6 the first approval deleted': [{
    [AUTHORITY]: authority(X, 2, G), [at(X)]: approval(X, 2, G),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'T1.7 a generation saved as text': [{
    [AUTHORITY]: authority(G, 1, P), [at(G)]: approval(G, '1', P),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'X approved after G': [{
    [AUTHORITY]: authority(X, 2, G), [at(G)]: approval(G, 1, P), [at(X)]: approval(X, 2, G),
  }, Role.SUPERSEDED, Role.SUPERSEDED],
  'X approved straight after the base (G passed over)': [{
    [AUTHORITY]: authority(X, 1, P), [at(X)]: approval(X, 1, P),
  }, Role.SUPERSEDED, Role.SUPERSEDED],
  'no document at all': [{}, Role.UNKNOWN, Role.UNKNOWN],
  'an approval that does not name the formula it replaced (made before the correction)': [{
    [AUTHORITY]: authority(G, 1, P), [at(G)]: approval(G, 1, undefined),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'a chain that skips a formula': [{
    [AUTHORITY]: authority(X, 2, P), [at(G)]: approval(G, 1, P), [at(X)]: approval(X, 2, P),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'two approvals with the same generation': [{
    [AUTHORITY]: authority(X, 1, P), [at(G)]: approval(G, 1, P), [at(X)]: approval(X, 1, P),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'an older formula approved after a newer one': [{
    [AUTHORITY]: authority(G, 2, X), [at(X)]: approval(X, 1, P), [at(G)]: approval(G, 2, X),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'the authority disagrees with its approval about what it replaced': [{
    [AUTHORITY]: authority(G, 1, X), [at(G)]: approval(G, 1, P),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'an approval saved under another formula\'s id': [{
    [AUTHORITY]: authority(G, 1, P), [at(X)]: approval(G, 1, P),
  }, Role.UNKNOWN, Role.UNKNOWN],
  'a generation-0 authority that was not bootstrapped': [{
    [AUTHORITY]: { generation: 0, formulaVersion: P },
  }, Role.UNKNOWN, Role.UNKNOWN],
  'an approval of the base formula': [{
    [AUTHORITY]: authority(P, 1, P), [at(P)]: approval(P, 1, P),
  }, Role.UNKNOWN, Role.UNKNOWN],
};

test('the role of P and of G in every activation state (literal truth table)', () => {
  for (const [name, [docs, p, g]] of Object.entries(STATES)) {
    assert.equal(roleOf(docs, P), p, `${name}: P`);
    assert.equal(roleOf(docs, G), g, `${name}: G`);
  }
});

test('this release, through the real readers: no board, private score, job step or hand-over without positive history', async () => {
  for (const [name, [docs, p, g]] of Object.entries(STATES)) {
    const role = MINE === P ? p : g;
    const got = await outcome(docs);
    assert.equal(got.role, role, name);
    const expected = {
      [Role.ACTIVE]: { board: BoardState.OPEN, privateWrite: 'allowed' },
      [Role.CANDIDATE]: { board: BoardState.HELD, privateWrite: 'allowed' },
      [Role.SUPERSEDED]: { board: BoardState.HELD, privateWrite: 'hand-over' },
      [Role.UNKNOWN]: { board: BoardState.HELD, privateWrite: 'refused' },
    }[role];
    assert.deepEqual({ board: got.board, privateWrite: got.privateWrite }, expected, name);
  }
});

test('the whole history is one bounded query, and a history that could be cut short is never trusted', async () => {
  const docs = { [AUTHORITY]: authority(G, 1, P), [at(G)]: approval(G, 1, P) };
  for (let i = 0; i < guard.HISTORY_LIMIT; i += 1) docs[`leaderboardActivation/zz${i}`] = { junk: true };
  const list = Object.entries(docs).map(([p, data]) => ({ id: p.split('/')[1], data }));
  const h = guard.verifyHistory(list);
  assert.equal(h.positive, false);
  assert.match(h.why, /too many to verify/);
  assert.equal((await guard.readScoring(world(docs))).role, Role.UNKNOWN);
  // The limit leaves room: approve() stops two generations short of it.
  assert.equal(guard.MAX_GENERATION, guard.HISTORY_LIMIT - 3);
});

test('T1.8: a board marked by a generation the history never approved is held and reported', async () => {
  if (MINE !== G) return;
  const docs = {
    [AUTHORITY]: authority(G, 1, P), [at(G)]: approval(G, 1, P),
    [`leaderboards/${NEXT}`]: { periodKey: NEXT, entryFormulaVersion: G, entryGeneration: 2 },
    [`leaderboards/${LIVE}`]: { periodKey: LIVE, entryFormulaVersion: X, entryGeneration: 1 },
    'leaderboards/all_time': { periodKey: 'all_time', entryFormulaVersion: G, entryGeneration: 1 },
  };
  const next = await guard.boardStateOf(NEXT, world(docs), NOW);
  assert.equal(next.state, BoardState.HELD);
  assert.match(next.reason, /generation 2, which was never approved/);
  const live = await guard.boardStateOf(LIVE, world(docs), NOW);
  assert.equal(live.state, BoardState.HELD);
  assert.match(live.reason, /does not match the approval of generation 1/);
  // Others are unaffected.
  assert.equal((await guard.boardStateOf('all_time', world(docs), NOW)).state, BoardState.OPEN);
});

test('an unmarked new month never opens without positive authority', async () => {
  const docs = {
    [AUTHORITY]: BOOTSTRAP,
    [at(G)]: approval(G, 1, P),
    [`leaderboards/${NEXT}`]: { periodKey: NEXT, kind: 'month' },
  };
  const state = await guard.boardStateOf(NEXT, world(docs), NOW);
  assert.equal(state.state, BoardState.HELD);
  assert.equal(state.open, null);
});

test('why a release may not score names the cause', async () => {
  const probe = await guard.readScoring(world(STATES['T1.3 the probe: generation 0 beside G\'s approval'][0]));
  assert.match(guard.whyNotScoring(probe), /does not name the latest approval/);
  const lost = await guard.readScoring(world({ [at(G)]: approval(G, 1, P) }));
  assert.match(guard.whyNotScoring(lost), /authority is missing/);
});

// ── --restore-authority: positive evidence AND the operator's approval ──────

const docsOf = (docs) => Object.entries(docs).map(([p, data]) => ({ id: p.split('/')[1], data }));

test('T1.4/T1.5: the authority is restored only from a verified chain, to exactly what the operator approves', () => {
  const deleted = docsOf(STATES['T1.4 authority deleted, G approved'][0]);
  assert.deepEqual(restorePlan(deleted, [], `${G}@1`).authority,
    { generation: 1, formulaVersion: G, previousFormula: P, approvedOn: `${LIVE}-05` });
  assert.match(restorePlan(deleted, [], `${G}@2`).refused, new RegExp(`must be ${G}@1`));
  assert.match(restorePlan(deleted, [], undefined).refused, /--expect/);

  const rolledBack = docsOf(STATES['T1.5 authority rolled back from generation 2 to 1'][0]);
  assert.equal(restorePlan(rolledBack, [], `${X}@2`).authority.formulaVersion, X);
  const probe = docsOf(STATES['T1.3 the probe: generation 0 beside G\'s approval'][0]);
  assert.equal(restorePlan(probe, [], `${G}@1`).authority.generation, 1);
});

test('the authority is never restored from a broken chain, nor bootstrapped, nor past a marked board', () => {
  assert.match(restorePlan(docsOf({}), [], `${G}@1`).refused, /never restored/);
  assert.match(restorePlan(docsOf({ [AUTHORITY]: BOOTSTRAP }), [], `${G}@1`).refused, /never restored/);
  assert.match(restorePlan(docsOf(STATES['T1.6 the first approval deleted'][0]), [], `${X}@2`).refused,
    /not one verified chain/);
  assert.match(restorePlan(docsOf(STATES['T1.7 a generation saved as text'][0]), [], `${G}@1`).refused, /damaged/);
  assert.match(restorePlan(docsOf(STATES['T1.2 G approved, generation 1'][0]), [], `${G}@1`).refused,
    /already positive/);
  assert.match(restorePlan(docsOf(STATES['T1.4 authority deleted, G approved'][0]),
    [{ id: '2027-04', generation: 2 }], `${G}@1`).refused, /beyond the latest approval/);
});
