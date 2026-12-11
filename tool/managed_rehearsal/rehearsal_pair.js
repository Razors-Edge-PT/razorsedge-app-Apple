#!/usr/bin/env node
'use strict';

// V03 part 2, option A (approved on issue #12): rehearsal-only copies of the
// exact P and G, called P' and G', that differ from them ONLY in the PROJECT
// constant of functions/leaderboard/observed_legacy.js, so that the December
// path (capture, bind, closer, approval) can run in the synthetic project.
// Also C', a rehearsal-only correction release on G' (ROLLOUT "Correction
// release"): the 1.7.61 curve again, as a new formula with versions 3 and 6.
//
// The commits are built with git plumbing (no checkout), kept as local
// branches under rehearsal-only/, never pushed, and never deployed to
// goodlift-us-storage (deploy_functions.js refuses production outright).
//
//   node tool/managed_rehearsal/rehearsal_pair.js --p <P> --g <G> --project <synthetic> [--create] [--out <file>]
//
// Without --create it only verifies the existing branches. Either way it
// prints the evidence as JSON. Exit codes: 0 verified   1 refused or failed

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');

const PRODUCTION = 'goodlift-us-storage';
const LOCK = 'functions/leaderboard/observed_legacy.js';
const SCORING = ['functions/showcase/e1rm_spec.js', 'functions/showcase/re_points.js'];
const COACH_VERSIONS = 'functions/coach/e1rm_versions.js';
const BRANCH = { p: 'rehearsal-only/p-prime', g: 'rehearsal-only/g-prime', c: 'rehearsal-only/c-prime' };
const projectLine = (project) => `const PROJECT = '${project}';\n`;

const REPO = path.resolve(__dirname, '..', '..');
function git(args, { input, env, buffer } = {}) {
  const out = execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd: REPO, input, env: { ...process.env, ...env }, maxBuffer: 1 << 28, encoding: buffer ? 'buffer' : 'utf8',
  });
  return buffer ? out : out.trim();
}

/** Replaces exactly one occurrence of [from] (pure). */
function replaceOnce(buf, from, to, what) {
  const text = buf.toString('utf8');
  const at = text.indexOf(from);
  assert(at >= 0 && text.indexOf(from, at + 1) < 0, `${what}: expected exactly one "${from.trim()}"`);
  const out = Buffer.from(text.slice(0, at) + to + text.slice(at + from.length), 'utf8');
  assert(Buffer.from(out.toString('utf8'), 'utf8').equals(out), `${what}: not round-trip UTF-8`);
  return out;
}

/** P' (and G') observed_legacy.js from exact P's (pure). */
function lockedTo(original, project) {
  assert(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) && project !== PRODUCTION, 'not a synthetic project id');
  return replaceOnce(original, projectLine(PRODUCTION), projectLine(project), LOCK);
}

/** The rehearsal-only correction files, from P's curve and G''s files (pure). */
function correction(pSpec, gPoints, gCoach) {
  let spec = replaceOnce(pSpec,
    '// THE GUARD RELEASE (P): exactly the scoring of 1.7.61, with every lifecycle\n// rule (docs/e1rm/LIFECYCLE.md and ROLLOUT.md).\n',
    "// REHEARSAL-ONLY CORRECTION RELEASE (C', V03 part 2): the 1.7.61 curve again,\n// as a new formula with new versions. Never deploy to goodlift-us-storage.\n",
    'e1rm_spec.js header');
  spec = replaceOnce(spec, 'const SHOWCASE_FORMULA_VERSION = 1;\n', 'const SHOWCASE_FORMULA_VERSION = 3;\n', 'e1rm_spec.js');
  return {
    'functions/showcase/e1rm_spec.js': spec,
    'functions/showcase/re_points.js':
      replaceOnce(gPoints, 'const RE_POINTS_FORMULA_VERSION = 5;\n', 'const RE_POINTS_FORMULA_VERSION = 6;\n', 're_points.js'),
    [COACH_VERSIONS]: replaceOnce(gCoach,
      'const CURVES = Object.freeze({ 1: brzyckiThenEpley, 2: goodlift });\n',
      'const CURVES = Object.freeze({ 1: brzyckiThenEpley, 2: goodlift, 3: brzyckiThenEpley });\n', 'e1rm_versions.js'),
  };
}

const blob = (commit, file) => git(['cat-file', 'blob', `${commit}:${file}`], { buffer: true });
const parentOf = (c) => git(['rev-parse', `${c}^`]);
function tree(commit) {
  const rows = new Map();
  for (const line of git(['ls-tree', '-r', '--full-tree', commit]).split('\n')) {
    const m = /^(\d+) (\w+) ([0-9a-f]{40})\t(.+)$/.exec(line);
    assert(m, `unreadable tree row: ${line}`);
    rows.set(m[4], `${m[1]} ${m[3]}`);
  }
  return rows;
}
/** Paths whose mode or blob differ between two trees (pure). */
function changed(a, b) {
  const out = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) if (a.get(k) !== b.get(k)) out.push(k);
  return out.sort();
}

function commitWith(base, parent, files, message) {
  const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-pair-')), 'index');
  try {
    const env = { GIT_INDEX_FILE: index };
    git(['read-tree', base], { env });
    for (const [file, bytes] of Object.entries(files)) {
      const mode = git(['ls-tree', base, '--', file]).split(' ')[0];
      assert.equal(mode, '100644', `${file} must be an ordinary file`);
      const sha = git(['hash-object', '-w', '--no-filters', '--stdin'], { input: bytes });
      git(['update-index', '--cacheinfo', `${mode},${sha},${file}`], { env });
    }
    const t = git(['write-tree'], { env });
    return git(['commit-tree', t, '-p', parent, '-F', '-'], { input: message });
  } finally {
    fs.rmSync(path.dirname(index), { recursive: true, force: true });
  }
}

const TRAILER = '\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n';
function messages(p, g, project) {
  const never = `Never merge, push, or deploy to ${PRODUCTION}. Approved for the synthetic project ${project} only (issue #12, V03 part 2 option A).`;
  return {
    p: `REHEARSAL ONLY: exact P with the synthetic project\n\nExact P ${p} with one change: ${LOCK} PROJECT = '${project}'.\n${never}${TRAILER}`,
    g: `REHEARSAL ONLY: exact G with the synthetic project\n\nExact G ${g} with the same one change as P'. Its parent is P'.\n${never}${TRAILER}`,
    c: `REHEARSAL ONLY: correction release on G'\n\nThe 1.7.61 curve again as a new formula, lb2-agg2-re6-e1rm3 (ROLLOUT "Correction release").\n${never}${TRAILER}`,
  };
}

function create(p, g, project) {
  const msg = messages(p, g, project);
  const lock = lockedTo(blob(p, LOCK), project);
  const pp = commitWith(p, p, { [LOCK]: lock }, msg.p);
  const gp = commitWith(g, pp, { [LOCK]: lock }, msg.g);
  const cp = commitWith(gp, gp, correction(blob(p, SCORING[0]), blob(gp, SCORING[1]), blob(gp, COACH_VERSIONS)), msg.c);
  for (const [k, sha] of Object.entries({ p: pp, g: gp, c: cp })) {
    // Create only: never move an existing rehearsal branch.
    git(['update-ref', `refs/heads/${BRANCH[k]}`, sha, '0000000000000000000000000000000000000000']);
  }
}

function verify(p, g, project) {
  for (const c of [p, g]) assert(/^[0-9a-f]{40}$/.test(c) && git(['rev-parse', '--verify', `${c}^{commit}`]) === c, `not a full commit: ${c}`);
  const sha = Object.fromEntries(Object.entries(BRANCH).map(([k, b]) => [k, git(['rev-parse', '--verify', `refs/heads/${b}^{commit}`])]));
  const problems = [];
  const expect = (ok, what) => { if (!ok) problems.push(what); };

  expect(parentOf(sha.p) === p, "P' is not a child of exact P");
  expect(parentOf(sha.g) === sha.p, "G''s parent is not P'");
  expect(parentOf(sha.c) === sha.g, "C''s parent is not G'");
  const lock = lockedTo(blob(p, LOCK), project);
  expect(blob(p, LOCK).equals(blob(g, LOCK)), 'exact P and G differ in observed_legacy.js');
  expect(JSON.stringify(changed(tree(p), tree(sha.p))) === JSON.stringify([LOCK]), "P' differs from P outside observed_legacy.js");
  expect(JSON.stringify(changed(tree(g), tree(sha.g))) === JSON.stringify([LOCK]), "G' differs from G outside observed_legacy.js");
  expect(blob(sha.p, LOCK).equals(lock) && blob(sha.g, LOCK).equals(lock), 'observed_legacy.js is not exactly the one substitution');
  expect(JSON.stringify(changed(tree(sha.p), tree(sha.g))) === JSON.stringify(changed(tree(p), tree(g))), "P'->G' does not change exactly what P->G changes");
  for (const f of SCORING) expect(blob(sha.g, f).equals(blob(g, f)) && blob(sha.p, f).equals(blob(p, f)), `${f} is not exactly P's and G's`);
  expect(git(['diff', '--name-only', sha.p, sha.g]) === SCORING.join('\n'), "P'/G' would fail release_checkout.requirePair");
  const fix = correction(blob(p, SCORING[0]), blob(sha.g, SCORING[1]), blob(sha.g, COACH_VERSIONS));
  expect(JSON.stringify(changed(tree(sha.g), tree(sha.c))) === JSON.stringify(Object.keys(fix).sort()), "C' changes more than the correction files");
  for (const [f, bytes] of Object.entries(fix)) expect(blob(sha.c, f).equals(bytes), `C' ${f} is not the expected correction`);
  for (const k of Object.keys(BRANCH)) {
    expect(git(['branch', '-r', '--contains', sha[k]]) === '', `${BRANCH[k]} is on a remote: it must stay local`);
  }
  const diff = git(['diff', '-U0', '--no-color', p, sha.p]).split('\n').filter((l) => /^[-+][^-+]/.test(l));
  expect(JSON.stringify(diff) === JSON.stringify([`-${projectLine(PRODUCTION).trim()}`, `+${projectLine(project).trim()}`]),
    "the P -> P' diff is not the one line");
  return { tool: 'tool/managed_rehearsal/rehearsal_pair.js', project, p, g, pPrime: sha.p, gPrime: sha.g, cPrime: sha.c,
    branches: BRANCH, diff, correctionFiles: Object.keys(fix).sort(), pass: problems.length === 0, problems };
}

function parse(argv) {
  const a = { create: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--p') a.p = argv[++i];
    else if (k === '--g') a.g = argv[++i];
    else if (k === '--project') a.project = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--create') a.create = true;
    else throw new Error(`Unknown option: ${k}`);
  }
  for (const k of ['p', 'g', 'project']) assert(a[k], `--${k} is required: there is no default`);
  assert(a.project !== PRODUCTION, 'Never production');
  return a;
}

function main(argv) {
  const a = parse(argv);
  if (a.create) create(a.p, a.g, a.project);
  const evidence = verify(a.p, a.g, a.project);
  const text = `${JSON.stringify(evidence, null, 1)}\n`;
  if (a.out) fs.writeFileSync(a.out, text);
  process.stdout.write(text);
  return evidence.pass ? 0 : 1;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) {
    console.error(`rehearsal_pair: ${err && err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { lockedTo, correction, replaceOnce, changed, projectLine, BRANCH, LOCK };
