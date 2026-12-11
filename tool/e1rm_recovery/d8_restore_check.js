#!/usr/bin/env node
'use strict';

// D8 restore proof (docs/e1rm/ROLLOUT.md step 2, V03 recovery evidence).
//
// Compares the standings in a temporary clone of the live database with the
// live database read at the clone's snapshot time. Both are read in one
// read-only transaction at a fixed read time. Nothing is written: any write
// RPC throws before it is sent. Only counts and digests are printed. The
// per-document digests, whose paths name athletes, go to the private --out
// file, which must be outside the repository.
//
//   node tool/e1rm_recovery/d8_restore_check.js --g <clean exact G worktree>
//     --project goodlift-us-storage --clone <database id>
//     --snapshot <the clone's snapshot time, a whole UTC minute> --out <private file>
//
// The SDK comes from the exact G checkout, so it is the pinned 7.11.6.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const G = '8e8e928217917cb30580f2823dcde2f88a86fa6c';
const ROOTS = ['leaderboards', 'leaderboardsAge', 'leaderboardMedals', 'leaderboardPublic', 'leaderboardPublication'];
const BOARD_HOMES = ['leaderboards', 'leaderboardsAge'];
const PAGE = 1000;
const READ_ONLY_METHODS = new Set(['batchGetDocuments', 'runQuery', 'beginTransaction', 'rollback']);

function parse(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]];
    assert(/^--(g|project|clone|snapshot|out)$/.test(k) && v !== undefined, `Unexpected argument: ${k}`);
    out[k.slice(2)] = v;
  }
  for (const k of ['g', 'project', 'clone', 'snapshot', 'out']) assert(out[k], `--${k} is required`);
  assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(\.0+)?Z$/.test(out.snapshot), '--snapshot must be a whole UTC minute');
  assert(/^[a-z][a-z0-9-]{2,61}[a-z0-9]$/.test(out.clone) && out.clone !== '(default)', 'Invalid --clone database id');
  assert(!('FIRESTORE_EMULATOR_HOST' in process.env), 'The emulator proves nothing here');
  return out;
}

/** The pinned SDK from a clean exact G worktree. */
function sdkFrom(root) {
  const { execFileSync } = require('node:child_process');
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), G, 'Use the exact accepted G worktree');
  assert.equal(git('status', '--porcelain', '--', 'functions'), '', 'The G worktree is not clean');
  const req = createRequire(path.join(fs.realpathSync(root), 'functions', 'package.json'));
  const version = req('@google-cloud/firestore/package.json').version;
  assert.equal(version, '7.11.6');
  return { Firestore: req('@google-cloud/firestore'), version };
}

/** Refuses every RPC that could write, before it is sent. */
function readOnly(db) {
  const guard = (method, req) => {
    if (!READ_ONLY_METHODS.has(method)) throw new Error(`Refused a non-read RPC: ${method}`);
    if (method === 'beginTransaction') {
      assert(req && req.options && req.options.readOnly, 'Refused a read-write transaction');
    }
  };
  const unary = db.request.bind(db);
  const stream = db.requestStream.bind(db);
  db.request = (method, req, ...rest) => { guard(method, req); return unary(method, req, ...rest); };
  db.requestStream = (method, bidi, req, ...rest) => {
    assert(!bidi, 'Refused a streaming write or listener');
    guard(method, req);
    return stream(method, bidi, req, ...rest);
  };
  return db;
}

/** Deterministic JSON for any Firestore value. */
function canonical(value, sdk) {
  const { Timestamp, GeoPoint, DocumentReference, FieldValue } = sdk;
  const walk = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (v instanceof Timestamp) return { $ts: `${v.seconds}.${String(v.nanoseconds).padStart(9, '0')}` };
    if (v instanceof GeoPoint) return { $geo: [v.latitude, v.longitude] };
    if (v instanceof DocumentReference) return { $ref: v.path };
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { $bytes: Buffer.from(v).toString('base64') };
    assert(!(FieldValue && v instanceof FieldValue), 'Unexpected sentinel in stored data');
    if (Array.isArray(v)) return v.map(walk);
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, walk(v[k])]));
  };
  return JSON.stringify(walk(value));
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Every standings document at one read time: path -> digest of its data. */
async function standingsAt(db, sdk, readTime) {
  return db.runTransaction(async (tx) => {
    const out = new Map();
    for (const name of ROOTS) {
      for (const d of (await tx.get(db.collection(name))).docs) out.set(d.ref.path, sha(canonical(d.data(), sdk)));
    }
    let last = null;
    for (;;) {
      let q = db.collectionGroup('entries').orderBy(sdk.FieldPath.documentId()).limit(PAGE);
      if (last) q = q.startAfter(last);
      const page = await tx.get(q);
      for (const d of page.docs) {
        const board = d.ref.parent.parent;
        if (board && board.parent && !board.parent.parent && BOARD_HOMES.includes(board.parent.id)) {
          out.set(d.ref.path, sha(canonical(d.data(), sdk)));
        }
      }
      if (page.size < PAGE) break;
      last = page.docs[page.docs.length - 1];
    }
    return out;
  }, readTime ? { readOnly: true, readTime } : { readOnly: true });
}

function summary(map) {
  const lines = [...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, h]) => `${p}\t${h}`);
  const counts = {};
  for (const [p] of map) {
    const parts = p.split('/');
    const key = parts.length === 2 ? parts[0] : `${parts[0]}/*/entries`;
    counts[key] = (counts[key] || 0) + 1;
  }
  return { documents: map.size, counts, digest: sha(lines.join('\n')) };
}

async function main() {
  const a = parse(process.argv.slice(2));
  const outFile = path.resolve(a.out);
  const repo = path.resolve(__dirname, '..', '..');
  assert(!outFile.startsWith(repo + path.sep), '--out must be outside the repository');
  assert(!fs.existsSync(outFile), '--out already exists: keep the original evidence');
  const sdk = sdkFrom(a.g);
  const { Firestore } = sdk.Firestore;
  const live = readOnly(new Firestore({ projectId: a.project, databaseId: '(default)' }));
  const clone = readOnly(new Firestore({ projectId: a.project, databaseId: a.clone }));
  const T = sdk.Firestore.Timestamp.fromDate(new Date(a.snapshot));

  const started = Date.now();
  const before = await standingsAt(live, sdk.Firestore, T);
  // The clone is never written; read it in one read-only transaction at its
  // latest state. No read time from this machine's clock, which may run ahead.
  const cloneAt = new Date().toISOString();
  const restored = await standingsAt(clone, sdk.Firestore, undefined);
  const missing = [...before.keys()].filter((p) => !restored.has(p));
  const extra = [...restored.keys()].filter((p) => !before.has(p));
  const different = [...before.keys()].filter((p) => restored.has(p) && restored.get(p) !== before.get(p));

  fs.writeFileSync(outFile, JSON.stringify({
    project: a.project, clone: a.clone, snapshot: a.snapshot, cloneReadStartedLocal: cloneAt,
    live: Object.fromEntries(before), restored: Object.fromEntries(restored), missing, extra, different,
  }, null, 1), { mode: 0o600, flag: 'wx' });

  const result = {
    sdk: sdk.version, node: process.version, snapshot: a.snapshot,
    live: summary(before), restored: summary(restored),
    missing: missing.length, extra: extra.length, different: different.length,
    seconds: Math.round((Date.now() - started) / 1000),
    evidenceSha256: sha(fs.readFileSync(outFile)),
  };
  console.log(JSON.stringify(result, null, 2));
  const same = !missing.length && !extra.length && !different.length && result.live.digest === result.restored.digest;
  console.log(same ? 'D8 RESTORE: IDENTICAL' : 'D8 RESTORE: DIFFERENT');
  await Promise.all([live.terminate(), clone.terminate()]);
  process.exitCode = same ? 0 : 1;
}

if (require.main === module) {
  main().catch((err) => { console.error(`D8 RESTORE: FAILED: ${err && err.message}`); process.exitCode = 2; });
}

module.exports = { canonical, summary, parse, readOnly };
