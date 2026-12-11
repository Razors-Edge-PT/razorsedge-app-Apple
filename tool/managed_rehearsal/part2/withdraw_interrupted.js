#!/usr/bin/env node
'use strict';

// V03 part 2: an opt-out that stops right after its removal transaction, on
// managed Firestore, with the LIVE release's own code (the emulator spec's
// "if the process stops right after the removal" case). It runs only
// archive.removeFromBoards, exactly as withdrawUser calls it, then exits, so
// its clean-up is left for a retry, the hourly job or the nightly job.
// Synthetic project and rh2- athletes only.
//
//   node withdraw_interrupted.js --worktree <release worktree> --project <synthetic> --uid rh2-<name>

const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

async function main(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 1) a[argv[i].replace(/^--/, '')] = argv[++i];
  assert(a.worktree && a.project && a.uid, '--worktree, --project and --uid are required');
  assert(a.project !== 'goodlift-us-storage' && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(a.project), 'synthetic projects only');
  assert(/^rh2-[a-z]+$/.test(a.uid), 'synthetic athletes only');
  assert(!process.env.FIRESTORE_EMULATOR_HOST, 'not against the emulator');
  process.env.GCLOUD_PROJECT = a.project;
  process.env.GOOGLE_CLOUD_PROJECT = a.project;
  process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: a.project });
  const req = createRequire(path.join(path.resolve(a.worktree), 'functions', 'package.json'));
  const admin = req('firebase-admin');
  admin.initializeApp({ projectId: a.project });
  const archive = req('./leaderboard/archive');
  const lb = req('./leaderboard/firestore_store');
  const removed = await archive.removeFromBoards(a.uid, { nowMs: Date.now(), deleted: false, alsoDelete: [lb.queueRef(a.uid)] });
  process.stdout.write(`${JSON.stringify({ removed: removed && {
    entries: removed.entries.length, ageEntries: removed.ageEntries.length, silver: removed.silver.length } })}\n`);
}

main(process.argv.slice(2)).then(() => process.exit(0), (err) => {
  console.error(`withdraw_interrupted: ${err && err.message}`);
  process.exit(1);
});
