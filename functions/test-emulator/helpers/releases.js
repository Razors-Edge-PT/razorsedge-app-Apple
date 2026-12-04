'use strict';

// Runs one release's functions, each in its own process, as a deployment that
// is only part-way through would:
//   OLD  the real 1.7.61 code, taken from git. It has no guards.
//   P    the guard release: every guard, with 1.7.61's exact scoring
//   G    the GoodLift release
//
// Exact artifacts (Batch C): with GOODLIFT_P_REF and GOODLIFT_G_REF set to
// commits, P and G are taken from git exactly as 1.7.61 is, each into its own
// folder, and run from there. Every release must commit the same
// package-lock.json as this checkout, so this checkout's installed packages
// are each one's intended dependencies. Without them, P is this checkout with
// guard_release.js loaded first, and G is this checkout: a development stand-in
// that can never qualify P (exactArtifacts() says which ran).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'emulator only');

const FUNCTIONS = path.join(__dirname, '..', '..');
const REPO = path.join(FUNCTIONS, '..');
/** 1.7.61, the release in production when GoodLift scoring was written. */
const OLD_COMMIT = 'f37da5d5299dc7b666fc4ec504779c1d4d4ca0a9';
const GUARD_RELEASE = path.join(__dirname, 'guard_release.js');

const git = (args, input) => spawnSync('git', args, { cwd: REPO, maxBuffer: 1 << 28, input });

/** The full commit [ref] names. */
function commitOf(ref) {
  const r = git(['rev-parse', '--verify', `${ref}^{commit}`]);
  assert.equal(r.status, 0, `not a commit: ${ref}. Needs the full git history.`);
  return String(r.stdout).trim();
}

const REFS = {
  OLD: OLD_COMMIT,
  P: process.env.GOODLIFT_P_REF ? commitOf(process.env.GOODLIFT_P_REF) : null,
  G: process.env.GOODLIFT_G_REF ? commitOf(process.env.GOODLIFT_G_REF) : null,
};

/** Whether P and G ran from their own commits, not the development stand-in. */
const exactArtifacts = () => !!(REFS.P && REFS.G);

const roots = new Map();

/** Extracts [commit]'s functions into a temporary folder. removeReleases() deletes them. */
function extract(commit) {
  if (roots.has(commit)) return path.join(roots.get(commit), 'functions');
  // The same packages as this checkout: its committed lockfile is identical.
  const lock = (ref) => git(['show', `${ref}:functions/package-lock.json`]).stdout;
  assert.ok(Buffer.compare(lock(commit), lock('HEAD')) === 0,
    `${commit} has another package-lock.json: install its own packages first`);
  const tar = git(['archive', '--format=tar', commit, 'functions']);
  assert.equal(tar.status, 0, `needs the full git history: ${tar.stderr}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `goodlift-${commit.slice(0, 8)}-`));
  const out = spawnSync('tar', ['-xf', '-'], { cwd: dir, input: tar.stdout });
  assert.equal(out.status, 0, `${out.stderr}`);
  roots.set(commit, dir);
  return path.join(dir, 'functions');
}

function removeReleases() {
  for (const dir of roots.values()) fs.rmSync(dir, { recursive: true, force: true });
  roots.clear();
}

const RELEASES = {
  OLD: { root: () => extract(REFS.OLD), preload: () => [], formula: 'lb2-agg2-re4-e1rm1' },
  P: {
    root: () => (REFS.P ? extract(REFS.P) : FUNCTIONS),
    preload: () => (REFS.P ? [] : ['--require', GUARD_RELEASE]),
    formula: 'lb2-agg2-re4-e1rm1',
  },
  G: { root: () => (REFS.G ? extract(REFS.G) : FUNCTIONS), preload: () => [], formula: 'lb2-agg2-re5-e1rm2' },
};

/** The folder [name]'s functions run from. */
const rootOf = (name) => RELEASES[name].root();

/** Does one thing as [name]'s functions (release_act.js). Returns its result. */
function runAs(name, ...args) {
  const release = RELEASES[name];
  const r = spawnSync(
    process.execPath,
    [...release.preload(), path.join(__dirname, 'release_act.js'), release.root(), ...args.map(String)],
    {
      // Extracted releases have no packages of their own: they use this
      // checkout's, which their identical lockfile names (see extract).
      env: { ...process.env, NODE_PATH: path.join(FUNCTIONS, 'node_modules') },
      encoding: 'utf8',
      timeout: 180000,
    },
  );
  assert.equal(r.status, 0, `${name} ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.formula, release.formula, `it really ran as ${name}`);
  return out.result;
}

/**
 * Starts one thing as [name]'s functions, without waiting (for an action that
 * pauses: release_act.js pauseAt). Returns { done }, its result.
 */
function startAs(name, ...args) {
  const release = RELEASES[name];
  const child = spawn(
    process.execPath,
    [...release.preload(), path.join(__dirname, 'release_act.js'), release.root(), ...args.map(String)],
    { env: { ...process.env, NODE_PATH: path.join(FUNCTIONS, 'node_modules') } },
  );
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const done = new Promise((resolve, reject) => {
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`${name} ${args.join(' ')}: ${out}`));
      const r = JSON.parse(out.trim().split(String.fromCharCode(10)).pop());
      assert.equal(r.formula, release.formula, `it really ran as ${name}`);
      return resolve(r.result);
    });
  });
  return { done };
}

/** Waits until [file] exists (a paused action has reached its pause). */
async function waitForFile(file) {
  for (let i = 0; i < 1200; i += 1) {
    if (fs.existsSync(file)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`never reached: ${file}`);
}

/** Runs one of [name]'s scripts against this emulator. */
function scriptAs(name, script, args) {
  const release = RELEASES[name];
  const r = spawnSync(
    process.execPath,
    [...release.preload(), path.join(release.root(), 'scripts', script),
      '--project', process.env.GCLOUD_PROJECT || 'rules-test', ...args],
    {
      env: { ...process.env, NODE_PATH: path.join(FUNCTIONS, 'node_modules') },
      encoding: 'utf8',
      timeout: 180000,
    },
  );
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Kept for the specs that only ever extracted 1.7.61. */
const removeOldRelease = removeReleases;

module.exports = {
  GUARD_RELEASE, OLD_COMMIT, REFS, exactArtifacts, removeOldRelease, removeReleases, rootOf, runAs, scriptAs,
  startAs, waitForFile,
};
