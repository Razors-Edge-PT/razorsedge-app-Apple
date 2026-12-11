'use strict';

// Offline checks of the production P tooling's pure parts.
//   node --test tool/e1rm_recovery/test/production_p.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const d = require('../deploy_release_p');
const q = require('../quiet_logs');

test('the deploy window refuses the 1st and the hour either side of the 3:30 am job, in New Zealand time', () => {
  // NZDT is UTC+13 in December.
  assert.equal(d.windowProblem(Date.parse('2026-12-11T21:00:00Z')), null, '10 am on the 12th');
  assert.match(d.windowProblem(Date.parse('2026-12-11T14:30:00Z')), /3:30/, '3:30 am on the 12th');
  assert.match(d.windowProblem(Date.parse('2026-12-11T13:30:00Z')), /3:30/, '2:30 am');
  assert.equal(d.windowProblem(Date.parse('2026-12-11T13:29:00Z')), null, '2:29 am');
  assert.equal(d.windowProblem(Date.parse('2026-12-11T15:30:00Z')), null, '4:30 am');
  assert.match(d.windowProblem(Date.parse('2026-12-31T23:00:00Z')), /1st/, 'noon on 1 January');
  assert.equal(d.windowProblem(Date.parse('2026-12-31T10:00:00Z')), null, '11 pm on 31 December');
});

test('a fresh inventory matches the 3c one only if every routed revision, tag, timeout and route is the same', () => {
  const m = { rows: [
    { name: 'b', service: 'sb', revisions: [{ revision: 'sb-2', percent: 100, tag: null, timeoutSeconds: 60 }], routes: [{ job: 'j' }] },
    { name: 'a', service: 'sa', revisions: [{ revision: 'sa-1', percent: 100, tag: null, timeoutSeconds: 300 }], routes: [] },
  ] };
  const same = JSON.parse(JSON.stringify(m));
  same.rows.reverse();
  same.adapter = { anything: true };
  assert.deepEqual(d.routing(m), d.routing(same));
  for (const change of [
    (x) => { x.rows[0].revisions[0].revision = 'sb-3'; },
    (x) => { x.rows[0].revisions[0].tag = 'hold'; },
    (x) => { x.rows[1].revisions[0].timeoutSeconds = 540; },
    (x) => { x.rows[0].routes = [{ job: 'k' }]; },
    (x) => { x.rows[1].revisions.push({ revision: 'sa-2', percent: 0, tag: 't', timeoutSeconds: 60 }); },
  ]) {
    const y = JSON.parse(JSON.stringify(m));
    change(y);
    assert.notDeepEqual(d.routing(m), d.routing(y));
  }
});

test('the deploy wrapper has no defaults', () => {
  assert.throws(() => d.parse(['--worktree', 'x']), /is required/);
  assert.throws(() => d.parse(['--force']), /Unknown option/);
});

test('the log check reads routed revisions only, and needs a control window before --since', () => {
  const m = { rows: [{ revisions: [{ revision: 'a-1' }, { revision: 'a-2' }], inventory: ['a-0', 'a-1', 'a-2'] }, { revisions: [{ revision: 'b-1' }] }] };
  assert.deepEqual(q.routed(m), ['a-1', 'a-2', 'b-1']);
  assert.equal(q.filter(['a-1'], '2026-12-11T00:00:00Z'), 'resource.type="cloud_run_revision" AND timestamp>="2026-12-11T00:00:00Z" AND (resource.labels.revision_name="a-1")');
  assert.throws(() => q.filter(['a" OR "x'], 't'), /odd revision/);
  const ok = ['--project', 'p', '--manifest', 'm', '--since', '2026-12-11T02:00:00Z', '--control-from', '2026-12-10T00:00:00Z', '--control-until', '2026-12-11T01:00:00Z'];
  assert.equal(q.parse(ok).since, '2026-12-11T02:00:00Z');
  const late = [...ok];
  late[9] = '2026-12-11T03:00:00Z';
  assert.throws(() => q.parse(late), /control window/);
  const local = [...ok];
  local[5] = '2026-12-11 02:00';
  assert.throws(() => q.parse(local), /UTC ISO/);
});

test('deploy_release_p: refuses services whose traffic does not follow LATEST alone', () => {
  const d = require('../deploy_release_p');
  const fn = (n, svc) => ({ name: `projects/x/locations/us-central1/functions/${n}`, serviceConfig: { service: `projects/x/locations/us-central1/services/${svc}` } });
  const svc = (name, traffic) => ({ metadata: { name }, spec: { traffic } });
  const functions = [fn('a', 'a'), fn('b', 'b'), fn('c', 'c'), fn('d', 'd')];
  const services = [
    svc('a', [{ latestRevision: true, percent: 100 }]),
    svc('b', [{ revisionName: 'b-00001', percent: 100 }, { revisionName: 'b-00002', tag: 'hold' }]),
    svc('c', [{ latestRevision: true, percent: 100, tag: 'x' }]),
  ];
  const p = d.trafficProblems(services, functions, ['a', 'b', 'c', 'd', 'newInP']);
  assert.equal(p.length, 3);
  assert.match(p[0], /^b: traffic/);
  assert.match(p[1], /^c: traffic/);
  assert.match(p[2], /^d: its service d is not in the inventory/);
  assert.deepEqual(d.trafficProblems(services, functions, ['a', 'newInP']), []);
});
