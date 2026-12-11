#!/usr/bin/env node
'use strict';

// V03 part 2: deploys one release's functions to the SYNTHETIC rehearsal
// project only, the way ROLLOUT 3e deploys to production: from a clean,
// byte-exact checkout of the named commit, scoped with --only to exactly the
// functions in G's functions/release/functions.json (minus any --without the
// commit does not export, such as the closer before P), never --force.
//
// One exception, --baseline: the first deploy of the pre-P code into the EMPTY
// synthetic project, recreating what production already runs. There every
// retried trigger is new, and the CLI refuses new failure policies in
// non-interactive mode without --force. Production has them already, so P
// needs no --force there. --baseline is refused for any commit that is not a
// strict ancestor of exact P, so P, G and every rehearsal copy deploy exactly
// as ROLLOUT 3e does.
//
// Refuses goodlift-us-storage always: production deploys follow ROLLOUT by
// hand, with their own approval. Refuses a project without a part 2 approval
// in approved-functions.json, and stops at that approval's deploy ceiling,
// counted in <ledger>/deploys.json across invocations.
//
//   node tool/managed_rehearsal/deploy_functions.js --worktree <dir> --commit <sha> --g <exact G worktree>
//        --project <synthetic> --ledger <dir outside the repo> [--without leaderboardMonthCloser] [--baseline] [--apply]
//
// Exit codes: 0 deployed (or dry run)   1 the deploy failed   2 refused

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const guards = require('./guards');

function parse(argv) {
  const a = { apply: false, without: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--worktree') a.worktree = argv[++i];
    else if (k === '--commit') a.commit = argv[++i];
    else if (k === '--g') a.g = argv[++i];
    else if (k === '--project') a.project = argv[++i];
    else if (k === '--ledger') a.ledger = argv[++i];
    else if (k === '--without') a.without.push(argv[++i]);
    else if (k === '--apply') a.apply = true;
    else if (k === '--baseline') a.baseline = true;
    else throw new Error(`Unknown option: ${k}`);
  }
  for (const k of ['worktree', 'commit', 'g', 'project', 'ledger']) assert(a[k], `--${k} is required: there is no default`);
  assert(/^[0-9a-f]{40}$/.test(a.commit), '--commit must be a full SHA');
  assert(a.project !== 'goodlift-us-storage', 'Never production: follow ROLLOUT 3e by hand, with approval');
  assert(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(a.project), 'Not a project id');
  return a;
}

/** The --only list (pure): the release list minus named, known exclusions. */
function onlyList(releaseFunctions, without) {
  const names = releaseFunctions.map((f) => f.name);
  for (const w of without) assert(names.includes(w), `--without ${w} is not in the release list`);
  const list = names.filter((n) => !without.includes(n));
  assert(list.length > 0);
  return list.map((n) => `functions:${n}`).join(',');
}

/** The firebase arguments (pure). --force only for a baseline strictly before exact P. */
function deployArgs(a, only, strictlyBeforeP) {
  if (a.baseline) {
    assert(a.commit !== guards.P && a.commit !== guards.G, '--baseline is never for exact P or G');
    assert.equal(strictlyBeforeP, true, '--baseline is only for pre-P code: the commit must be a strict ancestor of exact P');
  }
  return ['deploy', '--only', only, '--project', a.project, '--non-interactive', ...(a.baseline ? ['--force'] : [])];
}

function main(argv) {
  const a = parse(argv);
  const repo = path.resolve(__dirname, '..', '..');
  const ledgerDir = path.resolve(a.ledger);
  assert(!ledgerDir.startsWith(repo + path.sep), '--ledger must be outside the repository');
  const approvals = JSON.parse(fs.readFileSync(path.join(__dirname, 'approved-functions.json'), 'utf8'));
  const approval = approvals[a.project];
  assert(approval && Number.isSafeInteger(approval.maxDeploys) && approval.maxDeploys > 0 && approval.approvalReference,
    'The project needs an approved part 2 entry in approved-functions.json');
  assert(Date.parse(approval.cleanupBy) > Date.now(), 'The part 2 approval has expired');

  guards.accepted(path.resolve(a.g)); // the release list comes from exact G
  const root = fs.realpathSync(path.resolve(a.worktree));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), a.commit, 'The worktree is not at --commit');
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'The worktree is not clean');
  guards.exactBytes(root, git);
  assert(!fs.readdirSync(path.join(root, 'functions')).some((n) => n.endsWith('.log')), 'Remove the emulator logs first');

  const release = JSON.parse(fs.readFileSync(path.join(path.resolve(a.g), 'functions', 'release', 'functions.json'), 'utf8')).functions;
  const only = onlyList(release, a.without);
  const strictlyBeforeP = a.commit !== guards.P &&
    spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', a.commit, guards.P]).status === 0;
  const args = deployArgs(a, only, strictlyBeforeP);
  fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
  const ledgerFile = path.join(ledgerDir, 'deploys.json');
  const ledger = fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) : [];
  assert(ledger.length < approval.maxDeploys, `Deploy ceiling reached (${approval.maxDeploys})`);
  console.log(`${a.apply ? 'DEPLOY' : 'Dry run'}: ${a.commit} to ${a.project}, ${only.split(',').length} functions` +
    `${a.baseline ? ', baseline with --force' : ''} (deploy ${ledger.length + 1} of at most ${approval.maxDeploys})`);
  if (!a.apply) return 0;

  const entry = { commit: a.commit, project: a.project, functions: only.split(',').length, force: !!a.baseline, startedAt: new Date().toISOString() };
  ledger.push(entry);
  fs.writeFileSync(ledgerFile, JSON.stringify(ledger, null, 1));
  const r = spawnSync(process.platform === 'win32' ? 'firebase.cmd' : 'firebase', args,
    { cwd: root, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 1 << 26 });
  entry.finishedAt = new Date().toISOString();
  entry.exit = r.status;
  const log = path.join(ledgerDir, `deploy-${ledger.length}-${a.commit.slice(0, 8)}.log`);
  fs.writeFileSync(log, `${r.stdout || ''}\n${r.stderr || ''}`);
  fs.writeFileSync(ledgerFile, JSON.stringify(ledger, null, 1));
  console.log(`exit ${r.status}; log ${log}`);
  return r.status === 0 ? 0 : 1;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) {
    console.error(`deploy_functions: ${err && err.message}`);
    process.exitCode = 2;
  }
}

module.exports = { parse, onlyList, deployArgs };
