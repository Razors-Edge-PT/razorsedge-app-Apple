'use strict';

// R6 (CR04.b/drain): one list of the functions a scoring release deploys, and
// a drain manifest made only from evidence. Recorded gcloud-shaped fixtures,
// written by hand: two revisions of one service with different timeouts (the
// older one only tagged), and a route that is missing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { manifestFrom, releaseFunctions, GRACE_SECONDS } = require('../scripts/release_drain_manifest');

test('the release list names exactly the deployed functions that load a scoring module, with their triggers', () => {
  const index = require('../index');
  const listed = releaseFunctions();
  assert.equal(listed.length, 24);
  assert.equal(new Set(listed.map((f) => f.name)).size, 24, 'no name twice');
  for (const f of listed) assert.ok(index[f.name], `${f.name} is an export`);
  const scoring = [
    require('../showcase/firestore_store'),
    require('../leaderboard/firestore_store'),
    require('../leaderboard/medals_firestore'),
    require('../leaderboard/age_firestore'),
    require('../leaderboard/closer'),
    require('../coach'),
  ];
  const fromScoring = Object.keys(index)
    .filter((k) => scoring.some((m) => Object.values(m).includes(index[k]))).sort();
  assert.deepEqual(fromScoring, listed.map((f) => f.name).sort(),
    'every export of a scoring module is listed, and nothing else');
  const kind = (e) => (e.eventTrigger ? 'firestore' : e.scheduleTrigger ? 'schedule'
    : e.httpsTrigger ? 'https' : e.callableTrigger ? 'callable' : '?');
  for (const f of listed) assert.equal(f.trigger, kind(index[f.name].__endpoint), f.name);
  for (const fn of listed) {
    const e = index[fn.name].__endpoint;
    if (e.eventTrigger) {
      assert.equal(fn.eventType, e.eventTrigger.eventType);
      assert.equal(fn.document, e.eventTrigger.eventFilterPathPatterns.document);
    }
    if (e.scheduleTrigger) {
      assert.equal(fn.schedule, e.scheduleTrigger.schedule);
      assert.equal(fn.timeZone, e.scheduleTrigger.timeZone || 'UTC');
    }
  }
  assert.ok(listed.some((f) => f.name === 'leaderboardMonthCloser' && f.trigger === 'schedule'));
});

test('the rollout documents use this list, never a fixed count', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'e1rm', 'ROLLOUT.md'), 'utf8');
  assert.match(doc, /release\/functions\.json/);
  assert.doesNotMatch(doc, /\ball 13\b|\b23 functions\b|Expected 23|Count -ne 23/);
});

// ── The drain manifest ───────────────────────────────────────────────────────

const fn = (name) => releaseFunctions().find((f) => f.name === name);
const PROJECT = 'goodlift-us-storage';
const number = '123456789';
const region = 'us-central1';
const labels = { 'cloud.googleapis.com/location': region };
const service = (name, traffic, latest) => ({
  metadata: { name, namespace: number, labels }, status: { traffic, latestReadyRevisionName: latest || null },
});
const revision = (name, timeoutSeconds) => ({ metadata: { name, namespace: number, labels: { ...labels, 'serving.knative.dev/service': name.split('-')[0] } }, spec: { timeoutSeconds, serviceAccountName: 'old@example.iam.gserviceaccount.com' } });
const trigger = (name, svc, region) => ({
  name: 'projects/' + PROJECT + '/locations/' + region + '/triggers/' + name,
  destination: { cloudRun: { service: svc, region: 'us-central1', path: '/' } },
  eventFilters: [{ attribute: 'type', value: 'google.cloud.firestore.document.v1.written' },
    { attribute: 'database', value: '(default)' }, { attribute: 'namespace', value: '(default)' },
    { attribute: 'document', operator: 'match-path-pattern', value: 'users/{uid}/workouts/{workoutId}' }],
});
const evidence = () => ({
  project: { projectId: PROJECT, projectNumber: number }, database: { name: 'projects/' + PROJECT + '/databases/(default)', locationId: 'nam5' },
  functions: [fn('showcaseOnWorkoutWrite', 'firestore'), fn('leaderboardReconcileDaily', 'schedule'),
    fn('publicLeaderboard', 'https')],
  services: [
    // The new revision has all the traffic. The older one is still TAGGED,
    // so it can still be called, and it has the longer timeout.
    service('showcaseonworkoutwrite', [
      { revisionName: 'showcaseonworkoutwrite-00002-new', percent: 100 },
      { revisionName: 'showcaseonworkoutwrite-00001-old', percent: 0, tag: 'canary' },
    ]),
    service('leaderboardreconciledaily', [{ latestRevision: true, percent: 100 }], 'leaderboardreconciledaily-00007-x'),
    service('publicleaderboard', [{ revisionName: 'publicleaderboard-00003-y', percent: 100 }]),
  ],
  revisions: [
    revision('showcaseonworkoutwrite-00002-new', 60),
    revision('showcaseonworkoutwrite-00001-old', 540),
    revision('leaderboardreconciledaily-00007-x', 300),
    revision('publicleaderboard-00003-y', 5),
  ],
  triggers: [trigger('showcaseonworkoutwrite-123', 'showcaseonworkoutwrite', 'nam5')],
  jobs: [{ name: 'projects/goodlift-us-storage/locations/us-central1/jobs/firebase-schedule-leaderboardReconcileDaily-us-central1',
    state: 'ENABLED', httpTarget: { httpMethod: 'POST', uri: 'https://us-central1-goodlift-us-storage.cloudfunctions.net/leaderboardReconcileDaily' }, schedule: 'every day 03:30', timeZone: 'Pacific/Auckland' }],
});

test('every routed revision counts, with its own timeout: the wait is the longest one plus five minutes', () => {
  const m = manifestFrom(evidence());
  assert.deepEqual(m.problems, []);
  assert.equal(m.waitSeconds, 540 + GRACE_SECONDS, 'the tagged older revision, not the template or the new one');
  const workout = m.rows.find((r) => r.name === 'showcaseOnWorkoutWrite');
  assert.deepEqual(workout.revisions.map((r) => [r.revision, r.timeoutSeconds, r.tag]), [
    ['showcaseonworkoutwrite-00002-new', 60, null],
    ['showcaseonworkoutwrite-00001-old', 540, 'canary'],
  ]);
  assert.deepEqual(workout.routes[0].region, 'nam5');
  assert.equal(workout.routes[0].filters.length, 4);
  assert.equal(m.rows.find((r) => r.name === 'leaderboardReconcileDaily').revisions[0].revision,
    'leaderboardreconciledaily-00007-x', 'latestRevision is resolved to the revision it names');
});

test('missing evidence stops it: a route, a revision record, a timeout, a service or a job', () => {
  const cases = [
    [(e) => { e.triggers = []; }, /no Eventarc trigger routes to showcaseonworkoutwrite/],
    [(e) => { e.revisions = e.revisions.filter((r) => !r.metadata.name.endsWith('-old')); }, /00001-old is routed, but its own record is missing/],
    [(e) => { e.revisions[1].spec = {}; }, /00001-old has no timeoutSeconds/],
    [(e) => { e.services = e.services.slice(1); }, /no Cloud Run service showcaseonworkoutwrite/],
    [(e) => { e.jobs = []; }, /leaderboardReconcileDaily: no Cloud Scheduler job/],
    [(e) => { e.services[2].status.traffic = []; }, /publicLeaderboard: no revision has traffic or a tag/],
  ];
  for (const [change, why] of cases) {
    const e = evidence();
    change(e);
    const m = manifestFrom(e);
    assert.ok(m.problems.some((p) => why.test(p)), `${why}: ${m.problems.join('; ')}`);
  }
});

test('AV7: reject a disabled/wrongly routed schedule or Firestore trigger and misplaced revision', () => {
  for (const corrupt of [
    e => { e.jobs[0].state = 'PAUSED'; },
    e => { e.jobs[0].httpTarget.uri += '/another'; },
    e => { delete e.jobs[0].timeZone; },
    e => { e.jobs[0].schedule = '0 1 * * *'; },
    e => { e.triggers[0].eventFilters[3].value = 'other/{id}'; },
    e => { e.triggers[0].destination.cloudRun.region = 'us-west1'; },
    e => { e.triggers[0].name = e.triggers[0].name.replace('nam5','eur3'); },
    e => { e.services[0].metadata.namespace = '999'; },
    e => { e.revisions[1].metadata.labels['serving.knative.dev/service'] = 'other'; },
  ]) {
    const e = evidence();
    corrupt(e);
    assert.ok(manifestFrom(e).problems.length, String(corrupt));
  }
});

test('AV7: BOM-prefixed PowerShell JSON loads and quiet time alone cannot retire OLD', () => {
  const { readAll, retirementProblems } = require('../scripts/release_drain_manifest');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'av7-'));
  try {
    fs.writeFileSync(path.join(dir, 'project.json'), '\uFEFF{"projectId":"p"}');
    assert.deepEqual(readAll(dir, /^project\.json$/), [{ projectId: 'p' }]);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
  const old = manifestFrom(evidence());
  const after = JSON.parse(JSON.stringify(old));
  const logs = [];
  for (const row of after.rows) {
    for (const rev of row.inventory) logs.push({
      operation: { last: true }, protoPayload: { serviceName: 'run.googleapis.com',
        methodName: 'google.cloud.run.v2.Revisions.DeleteRevision',
        resourceName: 'projects/' + PROJECT + '/locations/us-central1/services/' + row.service + '/revisions/' + rev },
    });
    row.inventory = [row.service + '-new'];
    row.revisions = [{ revision: row.inventory[0], percent: 100 }];
  }
  assert.ok(retirementProblems(old, after, []).length);
  assert.deepEqual(retirementProblems(old, after, logs), []);
  logs[0].operation.last = false;
  assert.ok(retirementProblems(old, after, logs).length);
});
