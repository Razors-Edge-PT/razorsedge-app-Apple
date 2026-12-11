#!/usr/bin/env node
'use strict';

// ROLLOUT 3e for the approved December transition: deploys EXACT P, only the
// release list, to goodlift-us-storage, after re-checking every pre-P
// safeguard, then verifies what the provider reports. Nothing else.
//
// Refuses unless:
//   * the worktree is a clean, byte-exact checkout of exact P (bb368911…),
//     with no emulator logs, on Node 22, and P's release list equals G's (24);
//   * V03 passed: part 1's run.json and part 2's part2.json both say PASS,
//     and part 2 ran the approved plan;
//   * the 3c manifest is the one named by --confirm-before-sha256, and a fresh
//     inventory taken just now (--recheck) routes exactly the same revisions,
//     tags, timeouts and triggers (nothing has changed in production since);
//   * in that fresh inventory, every existing release service sends 100% of its
//     traffic to its LATEST revision, untagged: a service pinned to a named
//     revision ignores the deploy and keeps serving OLD (found in V03 part 2);
//   * it is not the 1st in New Zealand, nor 02:30-04:30 there (the 3:30 job).
// Dry run unless --apply. Never --force, never anything outside --only.
//
// After deploying it reads (GET only) every function's record and service:
// GEN_2, ACTIVE, updated since the start, 100% of traffic on its new revision;
// and checks the website feed answers anonymous GETs for both periods and views.
//
//   node tool/e1rm_recovery/deploy_release_p.js --worktree <exact P worktree> --g <exact G worktree>
//        --before <3c manifest.json> --confirm-before-sha256 <hex> --recheck <fresh manifest.json>
//        --part1 <run.json> --part2 <part2.json> --evidence <new dir outside the repo> [--apply]
//
// Exit codes: 0 deployed and verified (or a clean dry run)   1 deployed but not verified   2 refused

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');

const PROJECT = 'goodlift-us-storage';
const REGION = 'us-central1';
const P = 'bb3689111bd761ef4480ab5c0a1805ef7129a0cf';
const PART2_PLAN = '11cffac77a0627aeaab2aec86b3f71b71b0ee7da180cd7acf00f7ca8231e6539';
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));

function parse(argv) {
  const a = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === '--worktree') a.worktree = v();
    else if (k === '--g') a.g = v();
    else if (k === '--before') a.before = v();
    else if (k === '--confirm-before-sha256') a.confirm = v();
    else if (k === '--recheck') a.recheck = v();
    else if (k === '--part1') a.part1 = v();
    else if (k === '--part2') a.part2 = v();
    else if (k === '--evidence') a.evidence = v();
    else if (k === '--apply') a.apply = true;
    else throw new Error(`Unknown option: ${k}`);
  }
  for (const k of ['worktree', 'g', 'before', 'confirm', 'recheck', 'part1', 'part2', 'evidence']) {
    assert(a[k], `--${k === 'confirm' ? 'confirm-before-sha256' : k} is required: there is no default`);
  }
  return a;
}

/** What a manifest routes, comparable across two inventories (pure). */
function routing(m) {
  return m.rows.map((row) => ({
    name: row.name, service: row.service,
    revisions: (row.revisions || []).map((x) => [x.revision, x.percent, x.tag, x.timeoutSeconds]).sort(),
    routes: JSON.stringify(row.routes || null),
  })).sort((x, y) => x.name.localeCompare(y.name));
}

/**
 * Release functions whose service would ignore a deploy (pure): its traffic must be
 * exactly one target, the LATEST revision at 100%, with no tag. A function not yet
 * deployed (new in P) has nothing to move.
 */
function trafficProblems(services, functions, names) {
  const byFn = new Map(functions.map((f) => [String(f.name).split('/').pop(), f]));
  const out = [];
  for (const n of names) {
    const f = byFn.get(n);
    if (!f) continue;
    const svc = String((f.serviceConfig && f.serviceConfig.service) || '').split('/').pop();
    const s = services.find((x) => x.metadata && x.metadata.name === svc);
    if (!s) { out.push(`${n}: its service ${svc} is not in the inventory`); continue; }
    const t = (s.spec && s.spec.traffic) || [];
    if (!(t.length === 1 && t[0].latestRevision === true && t[0].percent === 100 && !t[0].tag)) {
      out.push(`${n}: traffic ${JSON.stringify(t)} does not follow its latest revision alone`);
    }
  }
  return out;
}

/** Whether [nowMs] is inside the safe window (pure): never the 1st, nor 02:30-04:30, in New Zealand. */
function windowProblem(nowMs) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', {
    timeZone: 'Pacific/Auckland', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  if (Number(parts.day) === 1) return 'it is the 1st in New Zealand';
  if (minutes >= 150 && minutes < 270) return 'it is within an hour of the 3:30 am New Zealand job';
  return null;
}

function checks(a, nowMs = Date.now()) {
  const problems = [];
  const root = fs.realpathSync(path.resolve(a.worktree));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  if (git('rev-parse', 'HEAD') !== P) problems.push('the worktree is not exact P');
  if (git('status', '--porcelain', '--untracked-files=no')) problems.push('the worktree is not clean');
  try { require('../managed_rehearsal/guards').exactBytes(root, git); } catch (e) { problems.push(`not byte-exact: ${e.message}`); }
  if (fs.readdirSync(path.join(root, 'functions')).some((n) => n.endsWith('.log'))) problems.push('emulator logs are present');
  if (process.versions.node.split('.')[0] !== '22') problems.push('not Node 22');
  require('../managed_rehearsal/guards').accepted(path.resolve(a.g));
  const names = readJson(path.join(root, 'functions', 'release', 'functions.json')).functions.map((f) => f.name);
  const gNames = readJson(path.join(path.resolve(a.g), 'functions', 'release', 'functions.json')).functions.map((f) => f.name);
  if (JSON.stringify(names) !== JSON.stringify(gNames) || names.length !== 24) problems.push("P's release list is not G's 24");
  const part1 = readJson(a.part1);
  if (part1.verdict !== 'PASS') problems.push(`V03 part 1 is ${part1.verdict}`);
  const part2 = readJson(a.part2);
  if (part2.verdict !== 'PASS' || part2.planSha256 !== PART2_PLAN) problems.push(`V03 part 2 is ${part2.verdict}`);
  if (sha256(a.before) !== a.confirm) problems.push('the 3c manifest is not the confirmed one');
  const before = readJson(a.before);
  const recheck = readJson(a.recheck);
  if (before.problems.length || recheck.problems.length) problems.push('a manifest reports problems');
  if (JSON.stringify(routing(before)) !== JSON.stringify(routing(recheck))) problems.push('production has changed since the 3c inventory');
  const dir = path.dirname(path.resolve(a.recheck));
  try {
    problems.push(...trafficProblems(readJson(path.join(dir, 'run-services.json')), readJson(path.join(dir, 'functions-v2.json')), names));
  } catch (e) {
    problems.push(`the fresh inventory beside --recheck is unreadable: ${e.message}`);
  }
  const w = windowProblem(nowMs);
  if (w) problems.push(w);
  return { problems, names, root };
}

async function token() {
  return execFileSync(process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud', ['auth', 'print-access-token'],
    { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
}
async function get(url, tok) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${tok}`, 'x-goog-user-project': PROJECT } });
  assert(res.ok, `GET ${url}: ${res.status}`);
  return res.json();
}

/** Every function moved to a new revision with all its traffic (GET only). */
async function verify(names, sinceIso) {
  const tok = await token();
  const base = `https://cloudfunctions.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/functions`;
  const records = [];
  let pageToken = '';
  do {
    const r = await get(`${base}?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, tok);
    records.push(...(r.functions || []));
    pageToken = r.nextPageToken || '';
  } while (pageToken);
  const byName = new Map(records.map((f) => [f.name.split('/').pop(), f]));
  const problems = [];
  const functions = {};
  for (const name of names) {
    const f = byName.get(name);
    if (!f) { problems.push(`${name}: missing`); continue; }
    const service = String(f.serviceConfig && f.serviceConfig.service || '').split('/').pop();
    const revision = f.serviceConfig && f.serviceConfig.revision;
    functions[name] = { service, revision, updateTime: f.updateTime, uri: f.serviceConfig && f.serviceConfig.uri };
    if (f.environment !== 'GEN_2' || f.state !== 'ACTIVE') problems.push(`${name}: ${f.environment} ${f.state}`);
    if (!(Date.parse(f.updateTime) >= Date.parse(sinceIso))) problems.push(`${name}: not updated by this deploy`);
    const s = await get(`https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/services/${service}`, tok);
    const live = (s.trafficStatuses || []).filter((t) => (t.percent || 0) > 0);
    if (live.length !== 1 || live[0].percent !== 100 || String(live[0].revision).split('/').pop() !== revision) {
      problems.push(`${name}: traffic not 100% on ${revision}`);
    }
    functions[name].tags = (s.trafficStatuses || []).filter((t) => t.tag).map((t) => t.tag);
  }
  return { problems, functions };
}

/** The website feed answers anonymous GETs (PUBLIC_FEED.md). */
async function feed(uri) {
  const out = [];
  for (const q of ['period=current', 'period=all_time', 'period=current&view=age', 'period=all_time&view=age']) {
    const res = await fetch(`${uri}?${q}`);
    const type = res.headers.get('content-type') || '';
    out.push({ query: q, status: res.status, json: type.includes('json'), nosniff: res.headers.get('x-content-type-options') === 'nosniff' });
    await res.arrayBuffer();
  }
  return out;
}

async function main(argv) {
  const a = parse(argv);
  const evidence = path.resolve(a.evidence);
  const repo = path.resolve(__dirname, '..', '..');
  assert(!evidence.startsWith(repo + path.sep), '--evidence must be outside the repository');
  assert(!fs.existsSync(evidence), '--evidence must be a new folder');
  const c = checks(a);
  if (c.problems.length) {
    console.log(`REFUSED:\n- ${c.problems.join('\n- ')}`);
    return 2;
  }
  const only = c.names.map((n) => `functions:${n}`).join(',');
  console.log(`${a.apply ? 'DEPLOYING' : 'Dry run: would deploy'} exact P ${P} to ${PROJECT}: ${c.names.length} functions, --only, no --force.`);
  if (!a.apply) return 0;

  fs.mkdirSync(evidence, { recursive: true });
  const startedAt = new Date(Date.now() - 5000).toISOString();
  const r = spawnSync(process.platform === 'win32' ? 'firebase.cmd' : 'firebase',
    ['deploy', '--only', only, '--project', PROJECT, '--non-interactive'],
    { cwd: c.root, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 1 << 26 });
  const finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(evidence, 'deploy.log'), `${r.stdout || ''}\n${r.stderr || ''}`);
  console.log(`firebase deploy exit ${r.status} (${startedAt} to ${finishedAt})`);
  const v = await verify(c.names, startedAt);
  const uri = v.functions.publicLeaderboard && v.functions.publicLeaderboard.uri;
  const website = uri ? await feed(uri) : [];
  const record = { p: P, project: PROJECT, functions: c.names.length, startedAt, finishedAt, exit: r.status,
    beforeSha256: a.confirm, recheckSha256: sha256(a.recheck), verified: v, website };
  fs.writeFileSync(path.join(evidence, 'deploy-verification.json'), `${JSON.stringify(record, null, 1)}\n`);
  const feedOk = website.length === 4 && website.every((x) => x.status === 200 && x.json && x.nosniff);
  console.log(v.problems.length ? `NOT VERIFIED:\n- ${v.problems.join('\n- ')}` : `Every function is on a new revision with 100% of its traffic.`);
  console.log(`Website feed without signing in: ${website.map((x) => `${x.query} ${x.status}`).join(', ')}`);
  return v.problems.length === 0 && feedOk ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`deploy_release_p: ${err && err.message}`);
    process.exitCode = 2;
  });
}

module.exports = { parse, routing, windowProblem, trafficProblems };
