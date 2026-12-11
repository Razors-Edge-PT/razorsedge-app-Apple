#!/usr/bin/env node
'use strict';

// V03: "the closer's E and C captures and timings on real data", read-only.
//
// It runs exact G's own page readers, readEndPage (E: who is hidden, at the
// month end) and readClosePage (C: every athlete's records for a month, at
// the close), unchanged, over every page of goodlift-us-storage at ONE recent
// read time, exactly as the closer pages: same queries, same page size,
// same read-only transaction per page. The closer is byte-identical in P and G.
//
// It writes nothing. Every RPC is checked before it is sent: only reads,
// read-only transactions and rollbacks pass. The read time comes from the
// server (a query's read time, minus one microsecond, as the closer reads),
// never from this machine's clock. Output is counts and timings, never who.
//
//   node tool/e1rm_recovery/closer_timing.js --g <exact G worktree> --project goodlift-us-storage --month 2026-11 --out <file outside the repo>
//
// Exit codes: 0 both captures complete within the read-time window   1 not   2 could not run

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { readOnly } = require('./d8_restore_check');

function parse(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]];
    assert(/^--(g|project|month|out)$/.test(k) && v !== undefined, `Unexpected argument: ${k}`);
    out[k.slice(2)] = v;
  }
  for (const k of ['g', 'project', 'month', 'out']) assert(out[k], `--${k} is required`);
  assert(/^\d{4}-(0[1-9]|1[0-2])$/.test(out.month), '--month must be YYYY-MM');
  assert(!('FIRESTORE_EMULATOR_HOST' in process.env), 'The emulator proves nothing here');
  return out;
}

async function pages(read, makeDoc, readTime) {
  const out = { pages: 0, scanned: 0, ms: [], items: 0 };
  let cursor = null;
  for (;;) {
    const started = process.hrtime.bigint();
    const page = await read(makeDoc(cursor, readTime));
    out.ms.push(Number(process.hrtime.bigint() - started) / 1e6);
    out.pages += 1;
    out.scanned += page.scanned.length;
    out.items += (page.hidden || page.records || []).length;
    if (!page.full) break;
    cursor = page.last;
  }
  const total = out.ms.reduce((a, b) => a + b, 0);
  return { pages: out.pages, accountsScanned: out.scanned, items: out.items,
    totalSeconds: +(total / 1000).toFixed(3), slowestPageSeconds: +(Math.max(...out.ms) / 1000).toFixed(3) };
}

async function main() {
  const a = parse(process.argv.slice(2));
  const outFile = path.resolve(a.out);
  const repo = path.resolve(__dirname, '..', '..');
  assert(!outFile.startsWith(repo + path.sep), '--out must be outside the repository');
  assert(!fs.existsSync(outFile), '--out already exists: keep the original evidence');
  const g = require('../managed_rehearsal/guards').accepted(path.resolve(a.g));
  process.env.GCLOUD_PROJECT = a.project;
  const admin = g.fromG('firebase-admin');
  admin.initializeApp({ projectId: a.project });
  const db = readOnly(admin.firestore());
  const closerX = g.expose('./leaderboard/closer', ['readEndPage', 'readClosePage']);
  const { BASE_FORMULA } = g.fromG('./leaderboard/board_formula');
  const closer = g.fromG('./leaderboard/closer');

  // One read time from the server, one microsecond back, as the closer reads.
  const probe = await db.collection('leaderboardActivation').limit(1).get();
  const t = probe.readTime;
  const readTime = t.nanoseconds >= 1000 ? new admin.firestore.Timestamp(t.seconds, t.nanoseconds - 1000)
    : new admin.firestore.Timestamp(t.seconds - 1, 1e9 - 1000 + t.nanoseconds);
  const startedAt = process.hrtime.bigint();

  const end = await pages(closerX.readEndPage, (cursor, rt) => ({ end: { readTime: rt, cursor } }), readTime);
  const close = await pages(closerX.readClosePage, (cursor, rt) => ({
    periodKey: a.month, generation: 0, formulaVersion: BASE_FORMULA, close: { readTime: rt, cursor },
  }), readTime);

  const wholeSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
  const windowSeconds = closer.READ_WINDOW_MS / 1000;
  const result = {
    g: require('../managed_rehearsal/guards').G, sdk: g.sdk, node: process.version, project: a.project, month: a.month,
    readTime: `${readTime.seconds}.${String(readTime.nanoseconds).padStart(9, '0')}`,
    readTimeUtc: readTime.toDate().toISOString(), pageSize: closer.PAGE_SIZE,
    E: { ...end, hiddenAccounts: end.items }, C: { ...close, athleteRecords: close.items },
    bothCapturesSeconds: +wholeSeconds.toFixed(3), readWindowSeconds: windowSeconds,
    withinWindow: wholeSeconds < windowSeconds,
  };
  delete result.E.items;
  delete result.C.items;
  fs.writeFileSync(outFile, JSON.stringify(result, null, 1), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
  await db.terminate();
  process.exitCode = result.withinWindow ? 0 : 1;
}

if (require.main === module) {
  main().catch((err) => { console.error(`closer timing: FAILED: ${err && err.message}`); process.exitCode = 2; });
}

module.exports = { parse };
