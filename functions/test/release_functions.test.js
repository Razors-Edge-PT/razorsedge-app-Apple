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
  assert.ok(listed.some((f) => f.name === 'leaderboardMonthCloser' && f.trigger === 'schedule'));
});

test('the rollout documents use this list, never a fixed count', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'e1rm', 'ROLLOUT.md'), 'utf8');
  assert.match(doc, /release\/functions\.json/);
  assert.doesNotMatch(doc, /\ball 13\b|\b23 functions\b|Expected 23|Count -ne 23/);
});

// ── The drain manifest ───────────────────────────────────────────────────────

const fn = (name, trigger) => ({ name, trigger });
const service = (name, traffic, latest) => ({
  metadata: { name }, status: { traffic, latestReadyRevisionName: latest || null },
});
const revision = (name, timeoutSeconds) => ({ metadata: { name }, spec: { timeoutSeconds } });
const trigger = (name, svc, region) => ({
  name,
  destination: { cloudRun: { service: svc, region, path: '/' } },
  eventFilters: [{ attribute: 'type', value: 'google.cloud.firestore.document.v1.written' },
    { attribute: 'document', operator: 'match-path-pattern', value: 'users/{uid}/workouts/{workoutId}' }],
});
const evidence = () => ({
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
  jobs: [{ name: 'projects/p/locations/us-central1/jobs/firebase-schedule-leaderboardReconcileDaily-us-central1',
    schedule: '30 3 * * *', timeZone: 'Pacific/Auckland' }],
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
  assert.equal(workout.routes[0].filters.length, 2);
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
