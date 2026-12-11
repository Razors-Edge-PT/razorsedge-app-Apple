'use strict';

// Offline qualification of the rehearsal guards, meter, worlds and runner.
// No network, no emulator, no project:
//   node --test tool/managed_rehearsal/test/

const test = require('node:test');
const assert = require('node:assert/strict');
const guards = require('../guards');
const worlds = require('../worlds');
const run = require('../run');

const plan = () => JSON.parse(require('node:fs').readFileSync(require.resolve('../plan.example.json'), 'utf8'));
const NOW = new Date('2026-12-12T00:00:00Z');

function approvedPlan(overrides = {}) {
  const p = Object.assign(plan(), {
    project: 'goodlift-e1rm-rehearsal', location: 'nam5', operator: 'Claude on the owner desktop',
    cleanupBy: '2026-12-31T00:00:00Z', approvalReference: 'issue-12-comment',
    approvedMaximum: 20,
  }, overrides);
  p.pricing = Object.assign(p.pricing, { quotedOn: '2026-12-11', source: 'https://cloudbilling.googleapis.com/v1/services/EE2C-7FAC-5E08/skus', otherCostAllowance: 5 }, overrides.pricing || {});
  return Buffer.from(JSON.stringify(p));
}

test('the estimate at the caps uses the plan rates exactly', () => {
  const e = guards.estimate(plan());
  // 28.5 x 0.1095 (2.4M reads + 0.45M index batches) = 3.12075
  // + 18 x 0.3285 (1.8M writes) = 5.913, + 0.2 x 0.0365 (20k deletes) = 0.0073: 9.04105
  assert.equal(e.currency, 'NZD');
  assert.ok(Math.abs(e.documentAndIndexCost - 9.04105) < 1e-9);
  assert.equal(e.estimateAtLimits, 9.05, 'rounded up to the cent');
  assert.equal(e.sourceIterations, 40000);
});

test('approval: exact plan bytes for an allowlisted, non-production project only', () => {
  const bytes = approvedPlan();
  const approved = { 'goodlift-e1rm-rehearsal': guards.digest(bytes) };
  const env = {};
  assert.equal(guards.approve('goodlift-e1rm-rehearsal', bytes, approved, env, NOW).project, 'goodlift-e1rm-rehearsal');
  const refuse = (project, b, a, e, re) => assert.throws(() => guards.approve(project, b, a, e, NOW), re);
  refuse('goodlift-us-storage', approvedPlan({ project: 'goodlift-us-storage' }), { 'goodlift-us-storage': 'x' }, env, /non-production/);
  refuse(undefined, bytes, approved, env, /non-production/);
  refuse('goodlift-e1rm-rehearsal', approvedPlan({ approvedMaximum: 21 }), approved, env, /must be approved/);
  refuse('goodlift-e1rm-rehearsal', bytes, {}, env, /must be approved/);
  for (const k of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_CONFIG']) {
    refuse('goodlift-e1rm-rehearsal', bytes, approved, { [k]: 'x' }, /Unexpected environment override/);
  }
  const late = approvedPlan({ cleanupBy: '2026-12-12T01:00:00Z' });
  refuse('goodlift-e1rm-rehearsal', late, { 'goodlift-e1rm-rehearsal': guards.digest(late) }, env, /expires before/);
  const cheap = approvedPlan({ approvedMaximum: 10 });
  refuse('goodlift-e1rm-rehearsal', cheap, { 'goodlift-e1rm-rehearsal': guards.digest(cheap) }, env, /must cover/);
});

/** A fake client with the SDK's two transport funnels. */
function fakeDb(project) {
  const sent = [];
  return {
    sent,
    request: async (method, req) => { sent.push(method); return {}; },
    requestStream: (method, bidi, req) => { sent.push(method); return {}; },
    createCallOptions: () => ({}),
    _retry: null,
  };
}

test('the meter reserves before sending, refuses foreign targets and stops at a cap', async () => {
  const project = 'goodlift-e1rm-rehearsal';
  const docs = `projects/${project}/databases/(default)/documents`;
  const db = fakeDb(project);
  const report = {};
  const limits = { reads: 10, indexBatches: 5, writes: 3, deletes: 1, rpcs: 100, seconds: 60 };
  const m = guards.meter(db, project, limits, report);
  await db.request('commit', { database: `projects/${project}/databases/(default)`,
    writes: [{ update: { name: `${docs}/a/1` } }, { update: { name: `${docs}/a/2` } }, { delete: `${docs}/a/3` }] });
  assert.deepEqual(report.reserved, { reads: 0, indexBatches: 0, writes: 2, deletes: 1, rpcs: 1 });
  db.requestStream('runQuery', false, { parent: docs, structuredQuery: { from: [{ collectionId: 'a' }], limit: { value: 1 } } });
  assert.equal(report.reserved.reads, 1);
  db.requestStream('runQuery', false, { parent: docs, structuredQuery: { from: [{ collectionId: 'a' }] } });
  assert.equal(report.reserved.reads, 3, 'two known documents');
  await db.request('listCollectionIds', { parent: docs });
  assert.equal(report.reserved.reads, 4);
  assert.throws(() => db.requestStream('batchGetDocuments', false, { database: `projects/${project}/databases/(default)`,
    documents: [`projects/goodlift-us-storage/databases/(default)/documents/users/x`] }), /Unexpected target/);
  assert.throws(() => db.request('commit', { database: `projects/goodlift-us-storage/databases/(default)`, writes: [] }));
  assert.throws(() => db.request('batchWrite', {}), /Unmetered/);
  assert.throws(() => db.requestStream('listen', true, {}), /No streaming/);
  await assert.rejects(async () => db.request('commit', { writes: [{ update: { name: `${docs}/a/4` } }, { update: { name: `${docs}/a/5` } }] }), /resource limit/);
  assert.throws(() => db.request('rollback', {}), /resource limit/, 'stays stopped');
  assert.equal(m.known.has('a/1'), true);
  assert.equal(db.sent.includes('batchWrite'), false, 'nothing refused was sent');
});

test('a resumed run starts from the usage and runtime already spent', async () => {
  const project = 'goodlift-e1rm-rehearsal';
  const docs = `projects/${project}/databases/(default)/documents`;
  const db = fakeDb(project);
  const report = {};
  const limits = { reads: 10, indexBatches: 5, writes: 3, deletes: 1, rpcs: 100, seconds: 60 };
  guards.meter(db, project, limits, report, { reserved: { reads: 0, indexBatches: 0, writes: 2, deletes: 0, rpcs: 7 }, seconds: 10 });
  assert.deepEqual(report.reserved, { reads: 0, indexBatches: 0, writes: 2, deletes: 0, rpcs: 7 });
  await assert.rejects(async () => db.request('commit', { writes: [{ update: { name: `${docs}/a/1` } }, { update: { name: `${docs}/a/2` } }] }), /resource limit/,
    'two more writes would pass the plan cap of three');
  const late = fakeDb(project);
  guards.meter(late, project, limits, {}, { reserved: { reads: 0, indexBatches: 0, writes: 0, deletes: 0, rpcs: 0 }, seconds: 60 });
  assert.throws(() => late.request('rollback', {}), /resource limit/, 'no runtime left');
  assert.throws(() => guards.meter(fakeDb(project), project, limits, {}, { reserved: { reads: -1 }, seconds: 0 }), /unreadable/);
});

test('each state fits one commit, and A and B differ in every input', () => {
  for (const p of ['2026-12', 'all_time']) {
    const a = worlds.inputs('A', p);
    const b = worlds.inputs('B', p);
    assert.deepEqual([...a.keys()].sort(), [...b.keys()].sort());
    assert.ok(a.size < 450);
    for (const [path, data] of a) {
      assert.notDeepEqual(data, b.get(path), `${p}: ${path} must differ between A and B`);
    }
  }
  const both = new Map([...worlds.inputs('A', '2026-12'), ...worlds.inputs('A', 'all_time')]);
  assert.ok(both.size < 450);
});

test('hand-checked: state A, month board, every view', () => {
  // Worked by hand from the A definition, not from worlds.oracle:
  // raw order abcdef with base 100: a 160, b 150, c 140 (d, e, f hidden).
  // age order bade + 500: b 640, a 630 (d, e hidden); c is shown but incomplete.
  // Men a, c; women b. Silver: a. Medal (horizontal press, 1st): b.
  const o = worlds.oracle('A', '2026-12').outputs;
  const hp = [{ categoryKey: 'horizontalPress', place: 1 }];
  assert.deepEqual(o['leaderboardPublic/2026-12'], { schemaVersion: 1, periodKey: '2026-12', entries: [
    { rank: 1, username: 'A-public-a', totalPointsUnits: 160, silverEligible: true, medals: [] },
    { rank: 2, username: 'A-public-b', totalPointsUnits: 150, silverEligible: false, medals: hp },
    { rank: 3, username: 'A-public-c', totalPointsUnits: 140, silverEligible: false, medals: [] },
  ] });
  assert.deepEqual(o['leaderboardPublic/2026-12_age'], { schemaVersion: 2, periodKey: '2026-12', view: 'age',
    ageModelVersion: worlds.AGE, rankedCount: 2, incompleteCount: 1, entries: [
      { rank: 1, username: 'A-public-b', adjustedTotalUnits: 640, medals: hp },
      { rank: 2, username: 'A-public-a', adjustedTotalUnits: 630, medals: [] },
    ] });
  assert.deepEqual(o['leaderboardPublic/2026-12_male'].entries.map((e) => [e.username, e.totalPointsUnits]),
    [['A-public-a', 160], ['A-public-c', 140]]);
  assert.deepEqual(o['leaderboardPublic/2026-12_age_male'], { schemaVersion: 2, periodKey: '2026-12', view: 'age',
    sexFilter: 'male', ageModelVersion: worlds.AGE, rankedCount: 1, incompleteCount: 1,
    entries: [{ rank: 1, username: 'A-public-a', adjustedTotalUnits: 630, medals: [] }] });
  assert.deepEqual(o['leaderboardPublic/2026-12_female'].entries.map((e) => e.username), ['A-public-b']);
  assert.deepEqual(o['leaderboards/2026-12_female'].entries, [
    { uid: 'syn-b', username: 'A-app-b', tieBreakDateKey: '2026-12-02', totalPointsUnits: 150 }]);
  assert.deepEqual(o['leaderboardsAge/2026-12_male'].entries.map((e) => [e.uid, e.adjustedTotalUnits, e.rawTotalPointsUnits]),
    [['syn-a', 630, 160]]);
  assert.deepEqual(worlds.oracle('A', '2026-12').counts, { rankedCount: 2, incompleteCount: 1 });
  assert.equal(Object.keys(o).length, 10);
});

test('a source built from both states is never accepted', () => {
  const a = worlds.oracle('A', 'all_time').source;
  const b = worlds.oracle('B', 'all_time').source;
  const asRead = (s) => ({ ...s, profiles: new Map(Object.entries(s.profiles)), sexes: new Map(Object.entries(s.sexes)) });
  assert.equal(worlds.matchSource(asRead(a), 'all_time'), 'A');
  assert.equal(worlds.matchSource(asRead(b), 'all_time'), 'B');
  for (const key of ['raws', 'adjusted', 'profiles', 'sexes', 'counts', 'state']) {
    assert.throws(() => worlds.matchSource(asRead({ ...a, [key]: b[key] }), 'all_time'), /Mixed/, key);
  }
});

test('the runner has no defaults and keeps scaling to offline qualification', () => {
  assert.throws(() => run.parse(['--g', 'x', '--plan', 'y', '--evidence', 'z']), /--project is required/);
  assert.throws(() => run.parse(['--g', 'x', '--project', 'p', '--plan', 'y', '--evidence', 'z', '--scale-iterations', '5']), /offline qualification only/);
  assert.throws(() => run.parse(['--g', 'x', '--project', 'p', '--plan', 'y', '--evidence', 'z', '--steps', 'deploy']), /Unknown step/);
  const saved = process.env.FIRESTORE_EMULATOR_HOST;
  try {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8181';
    const a = run.parse(['--offline-qualification', '--g', 'x', '--project', 'goodlift-e1rm-rehearsal', '--plan', 'y', '--evidence', 'z']);
    assert.throws(() => run.planFor(a, approvedPlan()), /demo- project only/);
    process.env.FIRESTORE_EMULATOR_HOST = 'firestore.googleapis.com:443';
    const b = run.parse(['--offline-qualification', '--g', 'x', '--project', 'demo-q', '--plan', 'y', '--evidence', 'z']);
    assert.throws(() => run.planFor(b, approvedPlan()), /local FIRESTORE_EMULATOR_HOST/);
    // A managed run reads approved-plans.json, which approves nothing yet.
    const c = run.parse(['--g', 'x', '--project', 'goodlift-e1rm-rehearsal', '--plan', 'y', '--evidence', 'z']);
    delete process.env.FIRESTORE_EMULATOR_HOST;
    assert.throws(() => run.planFor(c, approvedPlan()), /must be approved/);
  } finally {
    if (saved === undefined) delete process.env.FIRESTORE_EMULATOR_HOST; else process.env.FIRESTORE_EMULATOR_HOST = saved;
  }
});

test('the accepted G worktree check demands exact committed bytes', { skip: !process.env.GOODLIFT_G_WORKTREE }, () => {
  const g = guards.accepted(process.env.GOODLIFT_G_WORKTREE);
  assert.equal(g.sdk, '7.11.6');
});
