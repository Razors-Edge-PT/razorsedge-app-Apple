'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire, Module } = require('node:module');

const P = 'bb3689111bd761ef4480ab5c0a1805ef7129a0cf';
const G = '8e8e928217917cb30580f2823dcde2f88a86fa6c';
const LOCK = '6cb2f6f8ba58f3aebc54d52496fdf3962a921505f0057d764c036bab706fc8e2';
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const dimensions = ['reads', 'indexBatches', 'writes', 'deletes', 'rpcs', 'seconds'];

function estimate(plan) {
  for (const k of dimensions) assert(Number.isSafeInteger(plan.limits[k]) && plan.limits[k] > 0, 'Invalid limit: ' + k);
  assert(Number.isSafeInteger(plan.iterationsPerModePerBoard) && plan.iterationsPerModePerBoard >= 10000);
  assert(Number.isSafeInteger(plan.pagingAccounts) && plan.pagingAccounts >= 2000 && plan.pagingAccounts <= 10000);
  const q = plan.pricing;
  for (const key of ['readsPer100k', 'writesPer100k', 'deletesPer100k', 'otherCostAllowance']) {
    assert(Number.isFinite(q[key]) && (key === 'otherCostAllowance' ? q[key] >= 0 : q[key] > 0), 'Invalid rate: ' + key);
  }
  assert(/^[A-Z]{3}$/.test(q.currency));
  const l = plan.limits;
  const documentAndIndexCost = ((l.reads + l.indexBatches) * q.readsPer100k +
    l.writes * q.writesPer100k + l.deletes * q.deletesPer100k) / 100000;
  return { sourceIterations: 4 * plan.iterationsPerModePerBoard, currency: q.currency,
    documentAndIndexCost, otherCostAllowance: q.otherCostAllowance,
    estimateAtLimits: Math.ceil((documentAndIndexCost + q.otherCostAllowance) * 100) / 100 };
}

function approve(project, bytes, approved, env = process.env, now = new Date()) {
  const plan = JSON.parse(bytes);
  assert(project && project === plan.project && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) &&
    project !== 'goodlift-us-storage', 'Explicit, non-production project required');
  assert(Object.hasOwn(approved, project) && approved[project] === digest(bytes), 'Project and exact plan must be approved in approved-plans.json');
  for (const k of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_CONFIG', 'GOOGLE_API_USE_MTLS_ENDPOINT',
    'CLOUDSDK_API_ENDPOINT_OVERRIDES_FIRESTORE']) assert(!(k in env), 'Unexpected environment override: ' + k);
  assert(/^[a-z][a-z0-9-]+$/.test(plan.location) && plan.operator && plan.approvalReference);
  assert(/^\d{4}-\d{2}-\d{2}T.*Z$/.test(plan.cleanupBy) && Date.parse(plan.cleanupBy) > +now + plan.limits.seconds * 1000, 'Approval expires before maximum runtime');
  const estimateAtLimits = estimate(plan).estimateAtLimits;
  assert(plan.pricing.quotedOn && Date.parse(plan.pricing.quotedOn) <= +now && /^https:\/\//.test(plan.pricing.source));
  assert(plan.pricing.otherCostAllowance > 0 && Number.isFinite(plan.approvedMaximum) &&
    estimateAtLimits <= plan.approvedMaximum, 'Approved amount must cover operation caps and other costs');
  return plan;
}

/**
 * Every tracked file under functions/ must be byte-identical to its committed
 * blob. `git status` alone is not enough: with core.autocrlf=true (the Windows
 * Git default) a CRLF checkout reports clean, yet its bytes are not the commit's.
 * Create the worktree with `git -c core.autocrlf=false worktree add --detach`.
 */
function exactBytes(root, git) {
  const tracked = git('ls-files', '-s', '--', 'functions').split('\n').filter(Boolean).map(line => {
    const [meta, file] = line.split('\t');
    return { blob: meta.split(' ')[1], file };
  });
  assert(tracked.length > 0, 'No tracked functions files');
  const hashed = execFileSync('git', ['-C', root, 'hash-object', '--no-filters', '--stdin-paths'],
    { input: tracked.map(t => t.file).join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 24 }).trim().split('\n');
  const differing = tracked.filter((t, i) => hashed[i] !== t.blob).map(t => t.file);
  assert.deepEqual(differing.slice(0, 5), [], differing.length + ' functions file(s) differ from the commit ' +
    'byte for byte (line endings?). Use an LF-exact worktree: git -c core.autocrlf=false worktree add --detach');
  return tracked.length;
}

function accepted(root) {
  assert.equal(process.versions.node.split('.')[0], '22', 'Use Node 22');
  root = fs.realpathSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), G);
  assert.equal(git('rev-parse', G + '^'), P);
  assert.deepEqual(git('diff', '--name-only', P, G).split('\n'), ['functions/showcase/e1rm_spec.js', 'functions/showcase/re_points.js']);
  assert.equal(git('status', '--porcelain', '--', 'functions'), '', 'Use a clean accepted G worktree');
  exactBytes(root, git);
  const file = path.join(root, 'functions/package.json');
  assert.equal(digest(fs.readFileSync(path.join(root, 'functions/package-lock.json'))), LOCK);
  const fromG = createRequire(file);
  const sdk = fromG('@google-cloud/firestore/package.json').version;
  assert.equal(sdk, '7.11.6');
  // Expose private read functions to this process only. Their source, dependencies,
  // query ordering and bodies come directly from the clean accepted checkout.
  function expose(relative, names) {
    const filename = fromG.resolve(relative);
    const m = new Module(filename, module);
    m.filename = filename;
    m.paths = Module._nodeModulePaths(path.dirname(filename));
    m._compile(fs.readFileSync(filename, 'utf8') + '\nObject.assign(module.exports, {' + names.join(',') + '});', filename);
    return m.exports;
  }
  return { fromG, expose, sdk };
}

// [prior] is what earlier invocations of the same approved plan already used,
// { reserved, seconds }: the caps hold for the whole plan, not per invocation.
function meter(db, project, limits, report, prior = null) {
  const base = 'projects/' + project + '/databases/(default)';
  const docs = base + '/documents';
  const known = new Set();
  const usage = report.reserved = { reads: 0, indexBatches: 0, writes: 0, deletes: 0, rpcs: 0 };
  let spentSeconds = 0;
  if (prior) {
    for (const k of Object.keys(usage)) {
      assert(Number.isSafeInteger(prior.reserved[k]) && prior.reserved[k] >= 0, 'Earlier usage is unreadable: ' + k);
      usage[k] = prior.reserved[k];
    }
    assert(Number.isFinite(prior.seconds) && prior.seconds >= 0, 'Earlier runtime is unreadable');
    spentSeconds = prior.seconds;
  }
  const end = performance.now() + (limits.seconds - spentSeconds) * 1000;
  let stopped = false;
  function reserve(cost) {
    if (stopped || performance.now() >= end || Object.entries(cost).some(([key, n]) =>
      !Number.isSafeInteger(n) || n < 0 || usage[key] + n > limits[key])) {
      stopped = true;
      throw new Error('Rehearsal resource limit reached');
    }
    for (const [key, n] of Object.entries(cost)) usage[key] += n;
  }
  function relative(full) {
    assert(typeof full === 'string' && full.startsWith(docs + '/'), 'Unexpected target document');
    return full.slice(docs.length + 1);
  }
  // Wrap the two transport funnels of the pinned SDK. Reserve before sending,
  // including failed attempts. SDK-level retries re-enter this guard. Disable
  // internal streaming retries and GAX retries, which otherwise bypass it.
  function charge(method, req) {
    const cost = { rpcs: 1 }, added = [];
    if (req.database) assert.equal(req.database, base);
    if (req.parent) assert(req.parent === docs || req.parent.startsWith(docs + '/'), 'Unexpected query parent');
    switch (method) {
      case 'batchGetDocuments':
        req.documents.forEach(relative);
        cost.reads = req.documents.length;
        break;
      case 'runQuery': {
        const q = req.structuredQuery;
        assert.equal(q.from.length, 1);
        assert(!q.findNearest && !q.offset, 'Unexpected query shape');
        const col = q.from[0];
        const parent = req.parent.slice(docs.length + 1);
        const prefix = parent ? parent + '/' + col.collectionId : col.collectionId;
        let n = 0;
        for (const p of known) {
          const collection = p.slice(0, p.lastIndexOf('/'));
          if (collection === prefix || (col.allDescendants && collection.endsWith('/' + col.collectionId))) n++;
        }
        const limit = q.limit?.value ?? q.limit ?? n;
        cost.reads = Math.max(1, Math.min(limit, n));
        // Synthetic indexed query fields are scalar. One entry per document
        // per index; include even queries exempt from index-entry charging.
        cost.indexBatches = Math.max(1, Math.ceil(n / 1000));
        break;
      }
      case 'commit':
        cost.writes = 0;
        cost.deletes = 0;
        for (const w of req.writes || []) {
          if (w.delete) { relative(w.delete); cost.deletes++; }
          else { added.push(relative(w.update?.name)); cost.writes++; }
        }
        break;
      case 'listCollectionIds':
        if (req.parent !== docs) relative(req.parent);
        cost.reads = 1;
        break;
      case 'beginTransaction': case 'rollback': break;
      default: throw new Error('Unmetered Firestore method: ' + method);
    }
    reserve(cost);
    added.forEach(p => known.add(p)); // retain deleted paths for historical reads
  }
  const unary = db.request.bind(db), stream = db.requestStream.bind(db);
  db.request = (method, req, ...args) => { charge(method, req); return unary(method, req, ...args); };
  db.requestStream = (method, bidi, req, ...args) => {
    assert(!bidi, 'No streaming writes/listeners');
    charge(method, req);
    return stream(method, bidi, req, ...args);
  };
  const options = db.createCallOptions.bind(db);
  db.createCallOptions = method => ({ ...options(method, []), timeout: Math.max(1, Math.min(60000, end - performance.now())) });
  db._retry = (_method, _tag, once) => once();
  return { reserve, usage, known };
}

module.exports = { P, G, LOCK, digest, estimate, approve, accepted, exactBytes, meter };
