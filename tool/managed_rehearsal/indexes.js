#!/usr/bin/env node
'use strict';

// Creates exact G's composite indexes (firestore.indexes.json) in the approved
// rehearsal database, so that the harness's queries run as they do in
// production. Nothing else: no rules, no data, no field overrides (G's only
// override is pushOutbox.purgeAt, which no rehearsal step touches).
//
// It refuses goodlift-us-storage and any project not approved in
// approved-plans.json, and it uses the REST Admin API with the project named
// in every URL, so no default project can be picked up. Dry run unless --apply.
//
//   node tool/managed_rehearsal/indexes.js --g <exact G worktree> --project <approved> [--apply] [--evidence <dir>]
//
// Exit codes: 0 every index READY (or dry run)   1 not ready   2 refused

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const guards = require('./guards');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The composite indexes of a firestore.indexes.json, as Admin API bodies. */
function wanted(file) {
  return JSON.parse(file).indexes.map((i) => ({
    collectionGroup: i.collectionGroup,
    body: { queryScope: i.queryScope || 'COLLECTION', fields: i.fields.map((f) => Object.assign({ fieldPath: f.fieldPath },
      f.order ? { order: f.order } : {}, f.arrayConfig ? { arrayConfig: f.arrayConfig } : {})) },
  }));
}

/** One stable key for an index, from either form. */
function key(collectionGroup, body) {
  const fields = body.fields.filter((f) => f.fieldPath !== '__name__')
    .map((f) => `${f.fieldPath}:${f.order || f.arrayConfig}`).join(',');
  return `${collectionGroup}|${body.queryScope}|${fields}`;
}

function parse(argv) {
  const a = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--g') a.g = argv[++i];
    else if (k === '--project') a.project = argv[++i];
    else if (k === '--evidence') a.evidence = argv[++i];
    else if (k === '--apply') a.apply = true;
    else throw new Error(`Unknown option: ${k}`);
  }
  assert(a.g, '--g is required');
  assert(a.project, '--project is required: there is no default');
  return a;
}

async function main(argv) {
  const a = parse(argv);
  const approved = JSON.parse(fs.readFileSync(path.join(__dirname, 'approved-plans.json'), 'utf8'));
  assert(a.project !== 'goodlift-us-storage' && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(a.project), 'Explicit, non-production project required');
  assert(Object.hasOwn(approved, a.project), 'The project must be approved in approved-plans.json first');
  const g = guards.accepted(path.resolve(a.g));
  const file = fs.readFileSync(path.join(path.resolve(a.g), 'firestore.indexes.json'), 'utf8');
  const list = wanted(file);
  const base = `https://firestore.googleapis.com/v1/projects/${a.project}/databases/(default)/collectionGroups`;
  const token = execFileSync(process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud', ['auth', 'print-access-token'],
    { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
  const call = async (method, url, body) => {
    const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}`, 'x-goog-user-project': a.project,
      'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };
  const existing = async () => {
    const out = new Map();
    for (const cg of new Set(list.map((i) => i.collectionGroup))) {
      const r = await call('GET', `${base}/${cg}/indexes`);
      assert(r.status === 200, `Listing ${cg}: HTTP ${r.status} ${JSON.stringify(r.json.error || {})}`);
      for (const ix of r.json.indexes || []) out.set(key(cg, ix), ix.state);
    }
    return out;
  };
  console.log(`G ${guards.G}: ${list.length} composite indexes for ${a.project} (${a.apply ? 'APPLY' : 'dry run'})`);
  let have = await existing();
  for (const ix of list) {
    const k = key(ix.collectionGroup, ix.body);
    if (have.has(k)) { console.log(`  exists ${have.get(k)}  ${k}`); continue; }
    if (!a.apply) { console.log(`  would create  ${k}`); continue; }
    const r = await call('POST', `${base}/${ix.collectionGroup}/indexes`, ix.body);
    assert(r.status === 200 || r.status === 409, `Creating ${k}: HTTP ${r.status} ${JSON.stringify(r.json.error || {})}`);
    console.log(`  created  ${k}`);
  }
  if (!a.apply) return 0;
  for (let i = 0; i < 120; i += 1) {
    have = await existing();
    const notReady = list.filter((ix) => have.get(key(ix.collectionGroup, ix.body)) !== 'READY');
    if (!notReady.length) break;
    if (i % 6 === 0) console.log(`  waiting: ${notReady.length} not READY yet`);
    await sleep(10000);
  }
  const ready = list.filter((ix) => have.get(key(ix.collectionGroup, ix.body)) === 'READY').length;
  if (a.evidence) {
    fs.writeFileSync(path.join(a.evidence, 'indexes.json'), JSON.stringify({ project: a.project, g: guards.G,
      wanted: list.map((ix) => key(ix.collectionGroup, ix.body)), states: Object.fromEntries(have) }, null, 1), { flag: 'wx' });
  }
  console.log(`${ready}/${list.length} READY`);
  return ready === list.length ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; },
    (err) => { console.error(`indexes: ${err && err.message}`); process.exitCode = 2; });
}

module.exports = { wanted, key, parse };
