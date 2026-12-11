'use strict';

// Offline checks of V03 part 2's pure parts. No cloud access.
//   node --test tool/managed_rehearsal/test/part2.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { costOf } = require('../part2/cost');
const cloud = require('../part2/cloud');
const world = require('../part2/world');
const pair = require('../rehearsal_pair');
const fr = require('../functions_rehearsal');

const PLAN = path.join(__dirname, '..', 'plans', 'goodlift-e1rm-rehearsal-part2-2026-12.json');
const plan = JSON.parse(fs.readFileSync(PLAN, 'utf8'));

test('the cost bound prices every counter at the quoted NZD prices, ignoring free tiers', () => {
  const now = Date.parse('2026-12-21T00:00:00Z');
  const usage = { reads: 1e6, writes: 2e5, deletes: 1e5, instanceSeconds: 10000, buildMinutes: 300,
    registryBytes: 3 * 2 ** 30, jobs: 4 };
  const c = costOf(usage, plan.pricing, { now, cleanupBy: plan.cleanupBy });
  const expected = 1e6 * 0.000001095 + 2e5 * 0.000003285 + 1e5 * 0.000000365 // 1.095 + 0.657 + 0.0365
    + 10000 * (0.000043802 + 0.5 * 0.000004562) // 0.46083
    + 300 * 0.011 // 3.3
    + 3 * 0.18251 * (10 / 30) // 0.18251
    + 4 * 10 * 0.0058875 // 0.2355
    + 1;
  assert.equal(c.total, Math.ceil(expected * 100) / 100);
  assert.ok(c.total > 6.9 && c.total < 7.1, String(c.total));
  const after = costOf(usage, plan.pricing, { now: Date.parse('2027-01-02T00:00:00Z'), cleanupBy: plan.cleanupBy });
  assert.equal(after.parts.registry, 0, 'nothing is charged past the clean-up date in the bound');
});

test('a full rehearsal at its expected size fits well inside the approved maximum', () => {
  // 6 deploys x 24 builds x 3 minutes; 30k instance seconds; 400k reads, 150k writes.
  const c = costOf({ reads: 4e5, writes: 1.5e5, deletes: 2e4, instanceSeconds: 30000, buildMinutes: 6 * 24 * 3,
    registryBytes: 4 * 2 ** 30, jobs: 4 }, plan.pricing, { now: Date.parse('2026-12-12T00:00:00Z'), cleanupBy: plan.cleanupBy });
  assert.ok(c.total < plan.maxCostNzd * 0.75, `expected ${c.total} well under ${plan.maxCostNzd}`);
});

function approvalsFor(bytes, extra = {}) {
  return { [plan.project]: { planSha256: crypto.createHash('sha256').update(bytes).digest('hex'), maxDeploys: 9, maxCostNzd: 15,
    cleanupBy: '2026-12-31T00:00:00Z', approvalReference: 'x', ...extra } };
}

test('the plan runs only as approved: same bytes, in date, within the approved spend and deploys', () => {
  const bytes = fs.readFileSync(PLAN);
  const now = Date.parse('2026-12-12T00:00:00Z');
  assert.equal(fr.approvedPlan(PLAN, approvalsFor(bytes), now).plan.project, 'goodlift-e1rm-rehearsal');
  assert.throws(() => fr.approvedPlan(PLAN, approvalsFor(Buffer.concat([bytes, Buffer.from(' ')])), now), /not the approved one/);
  assert.throws(() => fr.approvedPlan(PLAN, approvalsFor(bytes), Date.parse('2026-12-31T00:00:01Z')), /expired/);
  assert.throws(() => fr.approvedPlan(PLAN, approvalsFor(bytes, { maxCostNzd: 10 }), now), /spends more/);
  assert.throws(() => fr.approvedPlan(PLAN, approvalsFor(bytes, { maxDeploys: 5 }), now), /More deploys/);
  assert.throws(() => fr.approvedPlan(PLAN, {}, now), /not the approved one/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'part2-'));
  const prod = path.join(dir, 'plan.json');
  fs.writeFileSync(prod, JSON.stringify({ ...plan, project: 'goodlift-us-storage' }));
  assert.throws(() => fr.approvedPlan(prod, approvalsFor(fs.readFileSync(prod)), now), /refused project/);
});

test('the committed approval names exactly this plan', () => {
  const approvals = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'approved-functions.json'), 'utf8'));
  const digest = crypto.createHash('sha256').update(fs.readFileSync(PLAN)).digest('hex');
  assert.equal(approvals[plan.project].planSha256, digest);
  assert.equal(plan.commits.p, require('../guards').P);
  assert.equal(plan.commits.g, require('../guards').G);
});

test('the runner refuses production and missing arguments', () => {
  assert.throws(() => fr.parse(['--plan', 'x', '--part1', 'y']), /--evidence is required/);
  assert.throws(() => fr.parse(['--bogus']), /Unknown option/);
  assert.throws(() => cloud.synthetic('goodlift-us-storage'), /refused/);
  assert.equal(cloud.synthetic('goodlift-e1rm-rehearsal'), 'goodlift-e1rm-rehearsal');
});

test('routed revisions and inventories are read from a manifest as G writes them', () => {
  const m = { rows: [
    { service: 'a', revisions: [{ revision: 'a-2', percent: 100, tag: null, timeoutSeconds: 60 }, { revision: 'a-3', percent: 0, tag: 'oldhold', timeoutSeconds: 1200 }], inventory: ['a-1', 'a-2', 'a-3'] },
    { service: 'b', revisions: [{ revision: 'b-1', percent: 100, tag: null, timeoutSeconds: 300 }], inventory: ['b-1'] },
  ] };
  assert.deepEqual(fr.Run.routed(m), ['a-2', 'a-3', 'b-1']);
  assert.deepEqual(fr.Run.inventoryOf(m), ['a-1', 'a-2', 'a-3', 'b-1']);
});

test('the log filter names every revision and never anything that needs escaping', () => {
  const f = cloud.revisionFilter(['a-00001-x', 'b-00002-y'], '2026-12-11T00:00:00Z', '2026-12-11T01:00:00Z');
  assert.equal(f, 'resource.type="cloud_run_revision" AND timestamp>="2026-12-11T00:00:00Z" AND timestamp<"2026-12-11T01:00:00Z" AND (resource.labels.revision_name="a-00001-x" OR resource.labels.revision_name="b-00002-y")');
  assert.throws(() => cloud.revisionFilter(['a" OR "1'], 'x'), /odd revision/);
  assert.throws(() => cloud.revisionFilter([], 'x'));
});

test('gcloud is only run with plain arguments', () => {
  assert.throws(() => cloud.cli('gcloud', ['logging', 'read', 'a b']), /would need quoting/);
  assert.throws(() => cloud.cli('gcloud', ['--database=(default)']), /would need quoting/);
});

test("P' and G' change exactly the PROJECT line, and C' exactly the correction", () => {
  const original = Buffer.from("x\nconst PROJECT = 'goodlift-us-storage';\ny\n");
  assert.equal(pair.lockedTo(original, 'goodlift-e1rm-rehearsal').toString(), "x\nconst PROJECT = 'goodlift-e1rm-rehearsal';\ny\n");
  assert.throws(() => pair.lockedTo(original, 'goodlift-us-storage'), /synthetic/);
  assert.throws(() => pair.lockedTo(Buffer.from('nothing here'), 'goodlift-e1rm-rehearsal'), /exactly one/);
  assert.throws(() => pair.lockedTo(Buffer.concat([original, original]), 'goodlift-e1rm-rehearsal'), /exactly one/);
  const spec = Buffer.from('// THE GUARD RELEASE (P): exactly the scoring of 1.7.61, with every lifecycle\n// rule (docs/e1rm/LIFECYCLE.md and ROLLOUT.md).\nconst SHOWCASE_FORMULA_VERSION = 1;\n');
  const fix = pair.correction(spec, Buffer.from('const RE_POINTS_FORMULA_VERSION = 5;\n'),
    Buffer.from('const CURVES = Object.freeze({ 1: brzyckiThenEpley, 2: goodlift });\n'));
  assert.match(fix['functions/showcase/e1rm_spec.js'].toString(), /SHOWCASE_FORMULA_VERSION = 3;/);
  assert.match(fix['functions/showcase/re_points.js'].toString(), /RE_POINTS_FORMULA_VERSION = 6;/);
  assert.match(fix['functions/coach/e1rm_versions.js'].toString(), /3: brzyckiThenEpley/);
  assert.deepEqual(pair.changed(new Map([['a', '1'], ['b', '2']]), new Map([['a', '1'], ['b', '3'], ['c', '4']])), ['b', 'c']);
});

test('the synthetic world is synthetic, deterministic, and has a hidden athlete', () => {
  assert.ok(world.ATHLETES.every((a) => a.uid.startsWith('rh2-')));
  assert.equal(world.ATHLETES.filter((a) => a.hidden).length, 1);
  const h = world.ATHLETES.map((a, i) => world.history(a, i));
  assert.deepEqual(h, world.ATHLETES.map((a, i) => world.history(a, i)));
  for (const days of h) {
    assert.deepEqual(days.map(([d]) => d.slice(0, 7)), ['2026-10', '2026-11', '2026-11', '2026-12']);
    for (const [d] of days) assert.match(d, /^2026-1[0-2]-(0[1-9]|1[0-8])$/);
  }
});

test('the steps run in the order ROLLOUT gives, with clean-up last', () => {
  const at = (s) => fr.ORDER.indexOf(s);
  assert.ok(at('beforeP') < at('observedReference') && at('observedReference') < at('deployP'), 'capture and bind before replacing OLD');
  assert.ok(at('deployP') < at('afterP') && at('afterP') < at('retireOld') && at('retireOld') < at('checkP'));
  assert.ok(at('deployG') < at('backToP') && at('backToP') < at('deployG2') && at('deployG2') < at('rebuildG') && at('rebuildG') < at('approveG'));
  assert.ok(at('approveG') < at('correction'));
  assert.equal(fr.ORDER[fr.ORDER.length - 1], 'teardown');
  for (const s of fr.ORDER) assert.equal(typeof fr.STEPS[s], 'function', s);
});

test('deploy_functions: --force only for a baseline strictly before exact P', () => {
  const df = require('../deploy_functions');
  const g = require('../guards');
  const base = ['--worktree', 'w', '--g', 'g', '--project', 'goodlift-e1rm-rehearsal', '--ledger', 'l'];
  const old = 'f37da5d5299dc7b666fc4ec504779c1d4d4ca0a9';
  const plain = df.parse([...base, '--commit', old]);
  assert.deepEqual(df.deployArgs(plain, 'functions:a', true).slice(-2), ['goodlift-e1rm-rehearsal', '--non-interactive']);
  const b = df.parse([...base, '--commit', old, '--baseline']);
  assert.equal(df.deployArgs(b, 'functions:a', true).at(-1), '--force');
  assert.throws(() => df.deployArgs(b, 'functions:a', false), /strict ancestor of exact P/);
  for (const sha of [g.P, g.G]) {
    assert.throws(() => df.deployArgs(df.parse([...base, '--commit', sha, '--baseline']), 'functions:a', true), /never for exact P or G/);
  }
  assert.throws(() => df.parse([...base, '--commit', old, '--force']), /Unknown option/);
});
