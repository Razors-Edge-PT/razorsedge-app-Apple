'use strict';

// R3 (CR05.b/raw): one rule for who may be shown, used by every writer of a
// public score or identity. A missing account is never shown; an existing
// account without the choice field is. The static check below fails if a
// writer goes back to reading the choice from snapshot data without checking
// that the account exists.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { shownNow, EXCLUDED_LEADERBOARD_UIDS } = require('../leaderboard/eligibility');

const snap = (data) => ({ exists: data !== null, data: () => data });

test('shown now: an eligible uid, an account that exists, and no opt-out', () => {
  assert.equal(shownNow('amy', snap({})), true, 'an account without the field is visible');
  assert.equal(shownNow('amy', snap({ leaderboardVisible: true })), true);
  assert.equal(shownNow('amy', snap({ leaderboardVisible: false })), false);
  assert.equal(shownNow('amy', snap(null)), false, 'a missing account is never shown');
  assert.equal(shownNow('amy', null), false, 'nor one that was not read');
  assert.equal(shownNow(EXCLUDED_LEADERBOARD_UIDS[0], snap({})), false);
  assert.equal(shownNow('', snap({})), false);
});

// Every remaining call of the bare choice test, and why it is safe there.
const ALLOWED = {
  'leaderboard/eligibility.js': 'the definition',
  'leaderboard/firestore_store.js': 'before/after comparison of a visibility event, and after checking the account exists',
  'leaderboard/age_firestore.js': 'the publisher, after checking the account exists',
  'leaderboard/archive.js': 'a privacy removal, and a return that first checks the account exists',
  'leaderboard/archive_baseline.js': 'choiceOf, after checking the account exists',
  'leaderboard/cutover.js': 'readAthlete, beside hasAccount',
  'showcase/replay_check.js': 'beside hasAccount',
};

test('no writer reads the choice from snapshot data without the account check', () => {
  const root = path.join(__dirname, '..');
  const files = [];
  for (const dir of ['leaderboard', 'showcase', 'coach', 'scripts']) {
    for (const f of fs.readdirSync(path.join(root, dir))) if (f.endsWith('.js')) files.push(`${dir}/${f}`);
  }
  const offenders = files.filter((f) => /isLeaderboardVisible\(/.test(fs.readFileSync(path.join(root, f), 'utf8')) &&
    !ALLOWED[f]);
  assert.deepEqual(offenders, []);
});
