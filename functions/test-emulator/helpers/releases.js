'use strict';

// Runs one release's functions, each in its own process, as a deployment that
// is only part-way through would:
//   OLD  the real 1.7.61 code, taken from git. It has no guards.
//   P    the guard release (guard_release.js)
//   G    this code: the GoodLift release

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'emulator only');

const FUNCTIONS = path.join(__dirname, '..', '..');
/** 1.7.61, the release in production when GoodLift scoring was written. */
const OLD_COMMIT = 'f37da5d5299dc7b666fc4ec504779c1d4d4ca0a9';
const GUARD_RELEASE = path.join(__dirname, 'guard_release.js');

let oldRoot = null;

/** Extracts 1.7.61 into a temporary folder. removeOldRelease() deletes it. */
function oldRelease() {
  if (oldRoot) return path.join(oldRoot, 'functions');
  const tar = spawnSync('git', ['archive', '--format=tar', OLD_COMMIT, 'functions'],
    { cwd: path.join(FUNCTIONS, '..'), maxBuffer: 1 << 28 });
  assert.equal(tar.status, 0, `needs the full git history: ${tar.stderr}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodlift-1761-'));
  const out = spawnSync('tar', ['-xf', '-'], { cwd: dir, input: tar.stdout });
  assert.equal(out.status, 0, `${out.stderr}`);
  oldRoot = dir;
  return path.join(dir, 'functions');
}

function removeOldRelease() {
  if (oldRoot) fs.rmSync(oldRoot, { recursive: true, force: true });
  oldRoot = null;
}

const RELEASES = {
  OLD: { root: oldRelease, preload: [], formula: 'lb2-agg2-re4-e1rm1' },
  P: { root: () => FUNCTIONS, preload: ['--require', GUARD_RELEASE], formula: 'lb2-agg2-re4-e1rm1' },
  G: { root: () => FUNCTIONS, preload: [], formula: 'lb2-agg2-re5-e1rm2' },
};

/** Does one thing as [name]'s functions (release_act.js). Returns its result. */
function runAs(name, ...args) {
  const release = RELEASES[name];
  const r = spawnSync(
    process.execPath,
    [...release.preload, path.join(__dirname, 'release_act.js'), release.root(), ...args.map(String)],
    {
      // 1.7.61 was extracted without its packages, so it uses this copy's.
      env: { ...process.env, NODE_PATH: path.join(FUNCTIONS, 'node_modules') },
      encoding: 'utf8',
      timeout: 120000,
    },
  );
  assert.equal(r.status, 0, `${name} ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.formula, release.formula, `it really ran as ${name}`);
  return out.result;
}

module.exports = { GUARD_RELEASE, OLD_COMMIT, removeOldRelease, runAs };
