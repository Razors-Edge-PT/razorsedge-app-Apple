'use strict';

// V03 part 2: synthetic athletes and their training, written as the app
// writes them (the documents the emulator specs use, functions/test-emulator/
// helpers/world.js), so the DEPLOYED triggers do all the scoring. Synthetic
// only: every uid starts with "rh2-", and no production data is ever read.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';
const SQUAT = 'heeBViVINHO6tUScSd6y';
const PREFIX = 'rh2-';

/** The athletes (pure). One is hidden from the start and must never appear. */
const ATHLETES = [
  { uid: 'rh2-ana', sex: 'F', dob: '1990-03-01', kg: 60, bench: 55 },
  { uid: 'rh2-ben', sex: 'M', dob: '1984-07-12', kg: 88, bench: 110 },
  { uid: 'rh2-cai', sex: 'M', dob: '1961-02-20', kg: 80, bench: 95 },
  { uid: 'rh2-dee', sex: 'F', dob: '1975-11-30', kg: 70, bench: 62.5 },
  { uid: 'rh2-eli', sex: 'M', dob: '1999-05-05', kg: 95, bench: 130 },
  { uid: 'rh2-fay', sex: 'F', dob: '2001-09-09', kg: 57, bench: 47.5 },
  { uid: 'rh2-gus', sex: 'M', dob: '1958-01-15', kg: 84, bench: 90 },
  { uid: 'rh2-hid', sex: 'M', dob: '1980-04-04', kg: 90, bench: 100, hidden: true },
];
for (const a of ATHLETES) assert(a.uid.startsWith(PREFIX));

const workout = (...rows) => ({
  exercises: rows.map(([exerciseId, weight, reps]) => ({ exerciseId, name: 'x', sets: [{ weight, reps }] })),
});

/**
 * Each athlete's history before P (pure): two closed months and the live one.
 * Higher-rep sets on purpose, so GoodLift and the 1.7.61 curve differ.
 */
function history(a, i) {
  const b = a.bench;
  return [
    [`2026-10-0${2 + (i % 6)}`, workout([BENCH, b, 5], [SQUAT, b + 40, 8])],
    [`2026-11-0${3 + (i % 6)}`, workout([BENCH, b + 2.5, 3], [SQUAT, b + 45, 12])],
    [`2026-11-1${i % 9}`, workout([BENCH, b - 10, 15])],
    [`2026-12-0${1 + (i % 8)}`, workout([BENCH, b, 8], [SQUAT, b + 40, 20])],
  ];
}

function firestoreFrom(worktree, project) {
  const req = createRequire(path.join(worktree, 'functions', 'package.json'));
  const admin = req('firebase-admin');
  const name = `rehearsal-${project}`;
  const app = admin.apps.find((x) => x && x.name === name) || admin.initializeApp({ projectId: project }, name);
  return { admin, db: app.firestore(), Timestamp: admin.firestore.Timestamp };
}

async function seed(db, Timestamp) {
  for (const a of ATHLETES) {
    await db.doc(`users/${a.uid}`).set({ sex: a.sex, dob: a.dob, ...(a.hidden ? { leaderboardVisible: false } : {}) });
    await db.doc(`users_public/${a.uid}`).set({ username: a.uid.replace('-', '_') });
    await db.doc(`users/${a.uid}/weights/rh2-start`).set({
      weight: a.kg, unit: 'kg', tod: 'am', timestamp: Timestamp.fromMillis(Date.parse('2024-01-01T00:00:00Z')),
    });
  }
  // Weigh-ins first: a set with no earlier weigh-in scores nothing.
  await new Promise((r) => setTimeout(r, 20000));
  let n = 0;
  for (const [i, a] of ATHLETES.entries()) {
    for (const [dateKey, data] of history(a, i)) {
      await db.doc(`users/${a.uid}/workouts/${dateKey}`).set(data);
      n += 1;
    }
  }
  return { athletes: ATHLETES.length, workouts: n };
}

async function entry(db, period, uid) {
  const s = await db.doc(`leaderboards/${period}/entries/${uid}`).get();
  return s.exists ? s.data() : null;
}

/** A digest of everything on the boards, for "has it settled?" (no contents leave the run). */
async function boardsDigest(db) {
  const h = crypto.createHash('sha256');
  let docs = 0;
  for (const col of ['leaderboards', 'leaderboardsAge', 'leaderboardMedals', 'leaderboardPublic']) {
    for (const ref of await db.collection(col).listDocuments()) {
      const s = await ref.get();
      h.update(`${ref.path}:${s.exists ? s.updateTime.toMillis() : '-'}`);
      docs += 1;
      if (col === 'leaderboards' || col === 'leaderboardsAge') {
        const q = await ref.collection('entries').get();
        for (const d of q.docs) { h.update(`${d.ref.path}:${d.updateTime.toMillis()}`); docs += 1; }
      }
    }
  }
  return { digest: h.digest('hex'), docs };
}

async function activeJobs(db) {
  const q = await db.collection('profileRebuildJobs').get();
  return q.docs.filter((d) => ['queued', 'running'].includes(d.get('status'))).map((d) => d.id);
}

/** Waits until no rebuild job is active and the boards stop changing. */
async function settle(db, { quietMs = 45000, maxMs = 15 * 60e3 } = {}) {
  const end = Date.now() + maxMs;
  let last = null;
  for (;;) {
    const jobs = await activeJobs(db);
    const now = await boardsDigest(db);
    if (!jobs.length && last && last.digest === now.digest) return { settled: true, docs: now.docs };
    if (Date.now() > end) return { settled: false, jobs, docs: now.docs };
    last = jobs.length ? null : now;
    await new Promise((r) => setTimeout(r, quietMs));
  }
}

/** Everything that still names [uid] on any board or snapshot. */
async function traces(db, uid) {
  const out = [];
  const names = (text) => text.includes(uid) || text.includes(uid.replace('-', '_'));
  for (const col of ['leaderboards', 'leaderboardsAge']) {
    for (const ref of await db.collection(col).listDocuments()) {
      if ((await ref.collection('entries').doc(uid).get()).exists) out.push(`${col}/${ref.id}/entries`);
      const b = await ref.get();
      if (b.exists && names(JSON.stringify(b.data()))) out.push(`${col}/${ref.id}`);
    }
  }
  for (const col of ['leaderboardMedals', 'leaderboardPublic']) {
    const q = await db.collection(col).get();
    for (const d of q.docs) if (names(JSON.stringify(d.data()))) out.push(`${col}/${d.id}`);
  }
  return out.sort();
}

/** Every top-level collection's documents, deleted (synthetic project only). */
async function wipe(db, project) {
  assert(project !== 'goodlift-us-storage');
  const names = [];
  for (const col of await db.listCollections()) {
    names.push(col.id);
    await db.recursiveDelete(col);
  }
  return names.sort();
}

module.exports = { BENCH, SQUAT, PREFIX, ATHLETES, workout, history, firestoreFrom, seed, entry, boardsDigest, activeJobs, settle, traces, wipe };
