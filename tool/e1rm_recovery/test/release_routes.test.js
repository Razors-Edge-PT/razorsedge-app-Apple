'use strict';

// node --test tool/e1rm_recovery/test/
// Synthetic records in the shape gcloud returned for goodlift-us-storage on
// 2026-12-11 (Eventarc destination.cloudFunction, Cloud Functions GEN_2).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { resolveRoutes, parse } = require('../release_routes');

const P = 'goodlift-us-storage';
const TYPE = 'google.cloud.firestore.document.v1.written';

function trigger(name = 'fnA', svc = name.toLowerCase()) {
  return {
    name: `projects/${P}/locations/nam5/triggers/${svc}-123456`,
    destination: { cloudFunction: `projects/${P}/locations/us-central1/functions/${name}` },
    eventFilters: [
      { attribute: 'document', operator: 'match-path-pattern', value: 'things/{id}' },
      { attribute: 'type', value: TYPE },
      { attribute: 'database', value: '(default)' },
      { attribute: 'namespace', value: '(default)' },
    ],
    labels: { 'goog-managed-by': 'cloudfunctions' },
  };
}

function record(name = 'fnA', svc = name.toLowerCase()) {
  return {
    name: `projects/${P}/locations/us-central1/functions/${name}`,
    environment: 'GEN_2', state: 'ACTIVE',
    serviceConfig: { service: `projects/${P}/locations/us-central1/services/${svc}`, revision: `${svc}-00001-abc` },
    eventTrigger: { trigger: `projects/${P}/locations/nam5/triggers/${svc}-123456`, triggerRegion: 'nam5', eventType: TYPE, retryPolicy: 'RETRY_POLICY_RETRY' },
  };
}

test('a mutually bound cloudFunction route resolves to its Cloud Run service', () => {
  const r = resolveRoutes([trigger()], [record()]);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.triggers[0].destination, { cloudRun: { service: 'fna', region: 'us-central1' } });
  assert.deepEqual(r.triggers[0].eventFilters, trigger().eventFilters, 'filters reach G unchanged');
  assert.equal(r.triggers[0].name, trigger().name);
  assert.deepEqual(r.resolved, [{ trigger: trigger().name, cloudFunction: record().name, service: 'fna', retryPolicy: 'RETRY_POLICY_RETRY' }]);
});

test('cloudRun and unknown destinations pass through untouched', () => {
  const run = { name: 'x', destination: { cloudRun: { service: 's', region: 'us-central1' } } };
  const odd = { name: 'y', destination: { workflow: 'w' } };
  const r = resolveRoutes([run, odd], []);
  assert.equal(r.triggers[0], run);
  assert.equal(r.triggers[1], odd);
  assert.deepEqual(r.problems, []);
});

test('every broken binding stays unresolved and is named', () => {
  const cases = {
    'no record': [[trigger()], []],
    'GEN_1': [[trigger()], [Object.assign(record(), { environment: 'GEN_1' })]],
    'not active': [[trigger()], [Object.assign(record(), { state: 'DEPLOYING' })]],
    'names another trigger': [[trigger()], [Object.assign(record(), { eventTrigger: Object.assign(record().eventTrigger, { trigger: 'projects/x/locations/nam5/triggers/other' }) })]],
    'other event type': [[trigger()], [Object.assign(record(), { eventTrigger: Object.assign(record().eventTrigger, { eventType: 'google.cloud.firestore.document.v1.created' }) })]],
    'service in another project': [[trigger()], [Object.assign(record(), { serviceConfig: { service: 'projects/other/locations/us-central1/services/fna' } })]],
    'service in another region': [[trigger()], [Object.assign(record(), { serviceConfig: { service: `projects/${P}/locations/us-east1/services/fna` } })]],
    'no service': [[trigger()], [Object.assign(record(), { serviceConfig: {} })]],
    'function in another project': [[Object.assign(trigger(), { destination: { cloudFunction: 'projects/other/locations/us-central1/functions/fnA' } })], [record()]],
    'two targets': [[Object.assign(trigger(), { destination: { cloudFunction: record().name, cloudRun: undefined, http: 'x' } })], [record()]],
    'duplicate records': [[trigger()], [record(), record()]],
  };
  for (const [why, [triggers, records]] of Object.entries(cases)) {
    const r = resolveRoutes(triggers, records);
    assert.ok(r.problems.length > 0, why);
    assert.ok(r.triggers[0].destination.cloudFunction, `${why}: must stay unresolved for G to report`);
    assert.equal(r.resolved.length, 0, why);
  }
});

test('two triggers may not both claim one function', () => {
  const second = Object.assign(trigger(), { name: `projects/${P}/locations/nam5/triggers/fna-999999` });
  const rec = record();
  const r = resolveRoutes([trigger(), second], [rec]);
  // Only the trigger the function names can resolve.
  assert.equal(r.resolved.length, 1);
  assert.ok(r.problems.some((p) => p.includes('names a different trigger')));
});

test('the CLI demands the exact G worktree and refuses mixed modes', () => {
  assert.throws(() => parse(['--dir', 'x']), /--g/);
  assert.throws(() => parse(['--g', 'x']), /--dir/);
  assert.throws(() => parse(['--g', 'x', '--dir', 'y', '--before-observed', '--retirement-from', 'z']), /post-deployment/);
  assert.throws(() => parse(['--g', 'x', '--dir', 'y', '--force']), /Unknown option/);
});

test('with G: resolved routes pass G\'s own checks, and G still refuses bad filters', { skip: !process.env.GOODLIFT_G_WORKTREE }, () => {
  const G = require(path.join(process.env.GOODLIFT_G_WORKTREE, 'functions', 'scripts', 'release_drain_manifest.js'));
  const fn = G.releaseFunctions().find((f) => f.trigger === 'firestore');
  const svc = fn.name.toLowerCase();
  const tr = trigger(fn.name);
  tr.eventFilters = [
    { attribute: 'document', operator: 'match-path-pattern', value: fn.document },
    { attribute: 'type', value: fn.eventType },
    { attribute: 'database', value: '(default)' },
    { attribute: 'namespace', value: '(default)' },
  ];
  const rec = record(fn.name);
  rec.eventTrigger.eventType = fn.eventType;
  const base = {
    functions: [fn],
    project: { projectId: P, projectNumber: '123' },
    database: { name: `projects/${P}/databases/(default)`, locationId: 'nam5' },
    services: [{ metadata: { name: svc, namespace: '123', labels: { 'cloud.googleapis.com/location': 'us-central1' } },
      status: { traffic: [{ revisionName: `${svc}-00002-new`, percent: 100 }] } }],
    revisions: [{ metadata: { name: `${svc}-00002-new`, namespace: '123', labels: { 'cloud.googleapis.com/location': 'us-central1', 'serving.knative.dev/service': svc } },
      spec: { timeoutSeconds: 60 } }],
    jobs: [],
  };
  assert.ok(G.manifestFrom(Object.assign({}, base, { triggers: [tr] })).problems.length > 0, 'G alone refuses cloudFunction');
  const ok = G.manifestFrom(Object.assign({}, base, { triggers: resolveRoutes([tr], [rec]).triggers }));
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.waitSeconds, 360);
  const bad = JSON.parse(JSON.stringify(tr));
  bad.eventFilters[0].value = 'other/{id}';
  const refused = G.manifestFrom(Object.assign({}, base, { triggers: resolveRoutes([bad], [rec]).triggers }));
  assert.ok(refused.problems.some((p) => p.includes('invalid Eventarc')), 'G\'s filter check still applies');
});
