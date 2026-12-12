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

const fsx = require('node:fs');
const os = require('node:os');
const { reader } = require('../release_routes');
const { planRetirement } = require('../retire_revisions');

// Evidence in the shape Cloud Run and Logging returned in V03 part 2 (2026-12-11).
function retirementWorld(project) {
  const res = `projects/${project}/locations/us-central1/services/svc/revisions/svc-00001-old`;
  const deleteTime = '2026-12-11T21:59:45.498551Z';
  const operations = { project, mode: 'apply', beforeSha256: 'ab'.repeat(32), operations: [{
    service: 'svc', revision: 'svc-00001-old', httpStatus: 200, operation: `projects/${project}/locations/us-central1/operations/9950c8aa-20d3`,
    final: { httpStatus: 200, done: true, error: null, responseType: 'type.googleapis.com/google.cloud.run.v2.Revision', responseName: res, deleteTime },
    absent: { httpStatus: 404 } }] };
  const audit = [{ protoPayload: { status: {}, serviceName: 'run.googleapis.com', methodName: 'google.cloud.run.v2.Revisions.DeleteRevision',
    resourceName: res, request: { name: res } },
  resource: { type: 'cloud_run_revision', labels: { revision_name: 'svc-00001-old', project_id: project, service_name: 'svc' } },
  timestamp: '2026-12-11T21:59:45.465899Z', severity: 'NOTICE', logName: `projects/${project}/logs/cloudaudit.googleapis.com%2Factivity` },
  { protoPayload: { status: { message: 'Ready condition status changed' }, serviceName: 'run.googleapis.com', methodName: '/Revisions.DeleteRevision',
    resourceName: `namespaces/${project}/revisions/svc-00001-old` }, timestamp: '2026-12-11T21:59:45.542480Z', severity: 'INFO',
  logName: `projects/${project}/logs/cloudaudit.googleapis.com%2Fsystem_event` }];
  const quiet = { project, checkedAt: '2026-12-11T22:05:00.000Z', control: { entries: 1 },
    revisions: [{ service: 'svc', revision: 'svc-00001-old', since: deleteTime, entries: 0 }] };
  const before = { problems: [], rows: [{ name: 'f', service: 'svc', inventory: ['svc-00001-old'] }] };
  const after = { problems: [], rows: [{ name: 'f', service: 'svc', inventory: ['svc-00002-new'],
    revisions: [{ revision: 'svc-00002-new', percent: 100 }] }] };
  return { operations, audit, quiet, before, after };
}

test('retirement: the four-part rule proves a real deletion, and nothing less', () => {
  const { retirementProblems } = require('../release_routes');
  const sha = 'ab'.repeat(32);
  const ok = retirementWorld(P);
  assert.deepEqual(retirementProblems(ok.before, ok.after, sha, ok), []);
  const broken = {
    'another before-P manifest': (w) => { w.operations.beforeSha256 = 'cd'.repeat(32); },
    'a dry-run record': (w) => { w.operations.mode = 'dry-run'; },
    'no operations file': (w) => { w.operations = null; },
    'the operation could not be read back': (w) => { w.operations.operations[0].final = { httpStatus: 500, done: false, error: null }; },
    'an empty operation response': (w) => { w.operations.operations[0].final = { httpStatus: 200, done: false, error: null }; },
    'an operation with an error': (w) => { w.operations.operations[0].final.error = { code: 9 }; },
    'an operation for another revision': (w) => { w.operations.operations[0].final.responseName = w.operations.operations[0].final.responseName.replace('old', 'new'); },
    'an operation in another project': (w) => { w.operations.operations[0].operation = 'projects/elsewhere-1/locations/us-central1/operations/1'; },
    'two records for the revision': (w) => { w.operations.operations.push({ ...w.operations.operations[0] }); },
    'an operation outside the inventory': (w) => { w.operations.operations.push({ ...w.operations.operations[0], revision: 'svc-00009-new' }); },
    'no audit entry': (w) => { w.audit = w.audit.slice(1); },
    'two audit entries': (w) => { w.audit.push(w.audit[0]); },
    'a failed audit entry': (w) => { w.audit[0] = { ...w.audit[0], protoPayload: { ...w.audit[0].protoPayload, status: { code: 7 } } }; },
    'a system-event entry only': (w) => { w.audit[0] = { ...w.audit[0], logName: w.audit[1].logName }; },
    'an audit entry from another project': (w) => { w.audit[0] = { ...w.audit[0], resource: { type: 'cloud_run_revision', labels: { ...w.audit[0].resource.labels, project_id: 'elsewhere-1' } } }; },
    'an audit entry far from the deletion': (w) => { w.audit[0] = { ...w.audit[0], timestamp: '2026-12-11T21:40:00Z' }; },
    'a 403 instead of 404': (w) => { w.operations.operations[0].absent = { httpStatus: 403 }; },
    'no absence check': (w) => { delete w.operations.operations[0].absent; },
    'still in the fresh inventory': (w) => { w.after.rows[0].inventory.push('svc-00001-old'); },
    'logs after the deletion': (w) => { w.quiet.revisions[0].entries = 2; },
    'no quiet file': (w) => { w.quiet = null; },
    'no positive control': (w) => { w.quiet.control.entries = 0; },
    'logs read too soon': (w) => { w.quiet.checkedAt = '2026-12-11T22:01:00.000Z'; },
    'quiet from another time': (w) => { w.quiet.revisions[0].since = '2026-12-11T22:30:00Z'; },
    'two successor routes': (w) => { w.after.rows[0].revisions.push({ revision: 'svc-00003', percent: 0 }); },
  };
  for (const [name, change] of Object.entries(broken)) {
    const w = retirementWorld(P);
    change(w);
    assert.ok(retirementProblems(w.before, w.after, sha, w).length > 0, `${name} must not prove retirement`);
  }
  // A request refused by the write quota (production, 2026-12-12) is recorded with its own failed
  // entry and does not count; the accepted retry then proves the revision.
  const retried = (w) => {
    w.operations.operations.unshift({ service: 'svc', revision: 'svc-00001-old', attempt: 1, httpStatus: 429, operation: null, error: { code: 429 } });
    w.audit.push({ ...w.audit[0], timestamp: '2026-12-11T21:58:40Z', severity: 'ERROR',
      protoPayload: { ...w.audit[0].protoPayload, status: { code: 8, message: 'Quota exceeded' } } });
    return w;
  };
  const r = retried(retirementWorld(P));
  assert.deepEqual(retirementProblems(r.before, r.after, sha, r), [], 'a refused request and its failed entry do not block the accepted retry');
  const unrecorded = retried(retirementWorld(P));
  unrecorded.operations.operations.shift();
  assert.ok(retirementProblems(unrecorded.before, unrecorded.after, sha, unrecorded).length > 0, 'a failed entry needs a recorded refusal');
  const refusedOnly = retried(retirementWorld(P));
  refusedOnly.operations.operations.pop();
  refusedOnly.audit.splice(0, 1);
  assert.ok(retirementProblems(refusedOnly.before, refusedOnly.after, sha, refusedOnly).length > 0, 'a refusal alone proves nothing');
  const twoAccepted = retirementWorld(P);
  twoAccepted.operations.operations.push({ ...twoAccepted.operations.operations[0], httpStatus: 500 });
  assert.ok(retirementProblems(twoAccepted.before, twoAccepted.after, sha, twoAccepted).length > 0, 'a failed request that named an operation is not a refusal');
});

test('rehearsal mapping: synthetic evidence is judged as production evidence only when mapped', { skip: !process.env.GOODLIFT_G_WORKTREE }, () => {
  const G = require(path.join(process.env.GOODLIFT_G_WORKTREE, 'functions', 'scripts', 'release_drain_manifest.js'));
  const { retirementProblems } = require('../release_routes');
  const R = 'goodlift-e1rm-rehearsal';
  const w = retirementWorld(R);
  const dir = fsx.mkdtempSync(path.join(os.tmpdir(), 'routes-'));
  fsx.writeFileSync(path.join(dir, 'retirement-audit.json'), '\uFEFF' + JSON.stringify(w.audit));
  fsx.writeFileSync(path.join(dir, 'retirement-operations.json'), JSON.stringify(w.operations));
  fsx.writeFileSync(path.join(dir, 'retirement-quiet.json'), JSON.stringify(w.quiet));
  fsx.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ projectId: R, projectNumber: '42' }));
  const sha = 'ab'.repeat(32);
  const load = (rd) => ({ operations: rd.all(dir, /^retirement-operations\.json$/)[0], quiet: rd.all(dir, /^retirement-quiet\.json$/)[0],
    audit: rd.all(dir, /^retirement-audit.*\.json$/) });
  const mapped = reader(G, R);
  assert.equal(mapped.all(dir, /^project\.json$/)[0].projectId, 'goodlift-us-storage');
  assert.deepEqual(retirementProblems(w.before, w.after, sha, load(mapped)), [], 'mapped evidence proves retirement');
  assert.ok(retirementProblems(w.before, w.after, sha, load(reader(G, undefined))).length > 0,
    'unmapped synthetic evidence never counts for production');
  fsx.rmSync(dir, { recursive: true, force: true });
});

test('retirement plan: only listed revisions, never while routed, and only with one 100% successor', () => {
  const before = { rows: [{ service: 'svc', inventory: ['svc-1', 'svc-2'] }, { service: 'none', inventory: [] }] };
  const ok = { svc: { traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }], latestReadyRevision: 'x/revisions/svc-3' } };
  const r = planRetirement(before, ok, { svc: ['svc-1', 'svc-2', 'svc-3'] });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.deletions, [{ service: 'svc', revision: 'svc-1' }, { service: 'svc', revision: 'svc-2' }]);
  assert.deepEqual(planRetirement(before, ok, { svc: ['svc-2', 'svc-3'] }).deletions, [{ service: 'svc', revision: 'svc-2' }], 'already gone is skipped');
  const tagged = { svc: { traffic: [{ revision: 'x/revisions/svc-3', percent: 100 }, { revision: 'x/revisions/svc-1', percent: 0, tag: 'old' }] } };
  assert.ok(planRetirement(before, tagged, { svc: ['svc-1', 'svc-3'] }).problems.some((p) => p.includes('svc-1 still has traffic or a tag')));
  const split = { svc: { traffic: [{ revision: 'x/revisions/svc-3', percent: 50 }, { revision: 'x/revisions/svc-2', percent: 50 }] } };
  assert.ok(planRetirement(before, split, { svc: ['svc-2', 'svc-3'] }).problems.length >= 2);
  const stillOld = { svc: { traffic: [{ revision: 'x/revisions/svc-2', percent: 100 }] } };
  assert.ok(planRetirement(before, stillOld, { svc: ['svc-2'] }).problems.some((p) => p.includes('no single 100% successor')));
  assert.ok(planRetirement(before, {}, {}).problems.some((p) => p.includes('service not found')));
});
