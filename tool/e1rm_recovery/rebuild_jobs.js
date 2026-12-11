#!/usr/bin/env node
'use strict';

// ROLLOUT 3c / 3f.4, read-only: profileRebuildJobs must have no document whose
// status is queued, running or error. Prints counts only, never an id.
//
//   node tool/e1rm_recovery/rebuild_jobs.js --project <p> --g <exact G worktree>
//
// Exit codes: 0 none   1 some   2 could not run

const path = require('path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

async function main(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 1) a[argv[i].replace(/^--/, '')] = argv[++i];
  assert(a.project && a.g, '--project and --g are required');
  assert(!process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST is set');
  require('../managed_rehearsal/guards').accepted(path.resolve(a.g));
  const admin = createRequire(path.join(path.resolve(a.g), 'functions', 'package.json'))('firebase-admin');
  const db = admin.initializeApp({ projectId: a.project }, 'rebuild-jobs').firestore();
  const counts = {};
  for (const status of ['queued', 'running', 'error']) {
    counts[status] = (await db.collection('profileRebuildJobs').where('status', '==', status).count().get()).data().count;
  }
  const total = (await db.collection('profileRebuildJobs').count().get()).data().count;
  console.log(`profileRebuildJobs in ${a.project}: queued ${counts.queued}, running ${counts.running}, error ${counts.error} (of ${total} documents)`);
  return counts.queued + counts.running + counts.error === 0 ? 0 : 1;
}

main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (err) => {
  console.error(`rebuild_jobs: ${err && err.message}`);
  process.exitCode = 2;
});
