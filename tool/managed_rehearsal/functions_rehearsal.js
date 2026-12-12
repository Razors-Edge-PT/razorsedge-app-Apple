#!/usr/bin/env node
'use strict';

// V03 part 2: the functions rehearsal, in the SYNTHETIC project only.
// OLD -> P' with affirmative retirement, P' -> G', back to P', G' again,
// rebuilds, the December approval with the observed November reference, and a
// correction release C', with training, opt-outs and an interrupted opt-out
// throughout. P' and G' are exact P and G with one changed line
// (rehearsal_pair.js); production is refused everywhere.
//
//   node tool/managed_rehearsal/functions_rehearsal.js --plan <part 2 plan> --part1 <part 1 run.json>
//        --evidence <dir outside the repo> [--resume] [--no-checkpoints]
//
// Each step's result is saved in <evidence>/part2.json as soon as it ends.
// --resume skips the steps that passed and repeats the one that stopped.
// Spending is checked against the plan before every step and every deploy;
// time against the plan across all invocations.
//
// Exit codes: 0 PASS   1 a step failed or a limit was reached   2 could not start

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');

const guards = require('./guards');
const cloud = require('./part2/cloud');
const costs = require('./part2/cost');
const world = require('./part2/world');

const REPO = path.resolve(__dirname, '..', '..');
const BASE = 'lb2-agg2-re4-e1rm1';
const GOODLIFT = 'lb2-agg2-re5-e1rm2';
const CORRECTED = 'lb2-agg2-re6-e1rm3';
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
// The scripts' own verdict lines. "NOT CLEAN" and "NOT READY" contain the
// words too, so each match is anchored to the whole verdict.
const VERIFIED = /^\s*Verification: CLEAN\s*$/m;
const COMPARED = /^\s*Comparison: UNCHANGED\s*$/m;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (ms = Date.now()) => new Date(ms).toISOString();

function parse(argv) {
  const a = { resume: false, checkpoints: true };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--plan') a.plan = argv[++i];
    else if (k === '--part1') a.part1 = argv[++i];
    else if (k === '--evidence') a.evidence = argv[++i];
    else if (k === '--resume') a.resume = true;
    else if (k === '--no-checkpoints') a.checkpoints = false;
    else throw new Error(`Unknown option: ${k}`);
  }
  for (const k of ['plan', 'part1', 'evidence']) assert(a[k], `--${k} is required: there is no default`);
  return a;
}

/** The plan, checked against its approval (pure apart from reading files). */
function approvedPlan(planFile, approvals, now = Date.now()) {
  const bytes = fs.readFileSync(planFile);
  const plan = JSON.parse(bytes.toString('utf8'));
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  cloud.synthetic(plan.project);
  const approval = approvals[plan.project];
  assert(approval && approval.planSha256 === digest, 'The part 2 plan is not the approved one');
  assert(Date.parse(approval.cleanupBy) > now && Date.parse(plan.cleanupBy) > now, 'The part 2 approval has expired');
  assert(plan.maxCostNzd > 0 && plan.maxCostNzd <= approval.maxCostNzd, 'The plan spends more than was approved');
  assert(Number.isSafeInteger(plan.maxDeploys) && plan.maxDeploys <= approval.maxDeploys, 'More deploys than were approved');
  for (const k of ['old', 'p', 'g', 'pPrime', 'gPrime', 'cPrime']) assert(/^[0-9a-f]{40}$/.test(plan.commits[k]), `commits.${k}`);
  assert.equal(plan.commits.p, guards.P);
  assert.equal(plan.commits.g, guards.G);
  return { plan, digest };
}

class Run {
  constructor(a, plan, digest) {
    this.a = a;
    this.plan = plan;
    this.project = plan.project;
    this.dir = path.resolve(a.evidence);
    assert(!this.dir.startsWith(REPO + path.sep), '--evidence must be outside the repository');
    fs.mkdirSync(path.join(this.dir, 'logs'), { recursive: true });
    this.file = path.join(this.dir, 'part2.json');
    const prior = a.resume && fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : null;
    if (!a.resume) assert(!fs.existsSync(this.file), 'Evidence already exists: use --resume');
    if (prior) {
      assert.equal(prior.planSha256, digest, 'Resume with the same plan');
      assert.equal(prior.project, plan.project);
    }
    this.r = prior || { kind: 'goodlift-v03-part2', planSha256: digest, project: plan.project, commits: plan.commits,
      approvalReference: plan.approvalReference, startedAt: iso(), elapsedSeconds: 0, steps: {}, facts: {}, invocations: [],
      verdict: null };
    this.r.invocations.push({ startedAt: iso(), resume: a.resume });
    this.t0 = Date.now();
    this.priorSeconds = this.r.elapsedSeconds || 0;
    this.save();
  }
  get facts() { return this.r.facts; }
  save() {
    this.r.elapsedSeconds = Math.round(this.priorSeconds + (Date.now() - this.t0) / 1000);
    fs.writeFileSync(this.file, `${JSON.stringify(this.r, null, 1)}\n`);
  }
  log(line) {
    const text = `${iso()} ${line}`;
    console.log(text);
    fs.appendFileSync(path.join(this.dir, 'part2.log'), `${text}\n`);
  }
  wt(k) { return path.resolve(this.plan.worktrees[k]); }

  /** A script of a release, run from that release's clean worktree. */
  node(k, script, args, { name, allowFail = false, timeoutMs = 3 * 3600e3 } = {}) {
    const cwd = path.join(this.wt(k), 'functions');
    const env = { ...process.env };
    for (const v of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'FIREBASE_CONFIG']) delete env[v];
    const started = Date.now();
    const r = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8', maxBuffer: 1 << 28, timeout: timeoutMs });
    const out = `${r.stdout || ''}${r.stderr ? `\n[stderr]\n${r.stderr}` : ''}`;
    const logName = `${String(Object.keys(this.r.steps).length).padStart(2, '0')}-${name || path.basename(script)}-${Date.now()}.txt`;
    fs.writeFileSync(path.join(this.dir, 'logs', logName),
      `# ${k} ${this.plan.commits[k]}\n# node ${script} ${args.join(' ')}\n# exit ${r.status} in ${(Date.now() - started) / 1000}s\n${out}`);
    this.log(`${name || script}: exit ${r.status} (${k}, ${Math.round((Date.now() - started) / 1000)}s) -> logs/${logName}`);
    if (!allowFail && r.status !== 0) throw new Error(`${name || script} exited ${r.status}: ${out.slice(-1500)}`);
    return { code: r.status, out, log: logName };
  }
  tool(script, args, opts = {}) {
    return this.nodeAt(REPO, script, args, opts);
  }
  nodeAt(cwd, script, args, { name, allowFail = false } = {}) {
    const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 3 * 3600e3 });
    const out = `${r.stdout || ''}${r.stderr ? `\n[stderr]\n${r.stderr}` : ''}`;
    const logName = `${String(Object.keys(this.r.steps).length).padStart(2, '0')}-${name || path.basename(script)}-${Date.now()}.txt`;
    fs.writeFileSync(path.join(this.dir, 'logs', logName), `# node ${script} ${args.join(' ')}\n# exit ${r.status}\n${out}`);
    this.log(`${name || script}: exit ${r.status} -> logs/${logName}`);
    if (!allowFail && r.status !== 0) throw new Error(`${name || script} exited ${r.status}: ${out.slice(-1500)}`);
    return { code: r.status, out, stdout: r.stdout || '', log: logName };
  }

  async spend() {
    const usage = await costs.usageSince(this.project, this.r.startedAt);
    const c = costs.costOf(usage, this.plan.pricing, { cleanupBy: this.plan.cleanupBy });
    this.r.cost = { usage, ...c, maxNzd: this.plan.maxCostNzd };
    this.save();
    return c.total;
  }
  async budget(extra = 0, what = 'the next step') {
    const total = await this.spend();
    this.log(`spending so far (upper bound): NZ$${total.toFixed(2)} of NZ$${this.plan.maxCostNzd}`);
    if (total + extra > this.plan.maxCostNzd) {
      throw new Error(`STOP: NZ$${total.toFixed(2)} + NZ$${extra} for ${what} would pass the approved NZ$${this.plan.maxCostNzd}`);
    }
    if (this.r.elapsedSeconds > this.plan.maxSeconds) throw new Error(`STOP: past the plan's ${this.plan.maxSeconds}s`);
  }

  db() {
    if (!this._db) this._db = world.firestoreFrom(this.wt('g'), this.project);
    return this._db;
  }

  releaseNames() {
    return JSON.parse(fs.readFileSync(path.join(this.wt('g'), 'functions', 'release', 'functions.json'), 'utf8')).functions.map((f) => f.name);
  }

  /** Deploys release [k] with deploy_functions.js, then proves every function moved. */
  async deploy(k, label, without = [], { baseline = false } = {}) {
    await this.budget(this.plan.deployEstimateNzd, `deploying ${label}`);
    const names = this.releaseNames().filter((n) => !without.includes(n));
    const pins = await cloud.pinned(this.project, names);
    assert.deepEqual(pins, [], `deploy ${label} refused before deploying: these services would ignore it`);
    const start = iso(Date.now() - 5000);
    // Only the OLD baseline is --baseline (deploy_functions.js refuses it for P and later).
    const extra = baseline ? ['--baseline'] : [];
    const r = this.tool('tool/managed_rehearsal/deploy_functions.js', [
      '--worktree', this.wt(k), '--commit', this.plan.commits[k], '--g', this.wt('g'), '--project', this.project,
      '--ledger', path.join(this.dir, 'deploys'), ...without.flatMap((w) => ['--without', w]), ...extra, '--apply'],
    { name: `deploy-${label}`, allowFail: true });
    let check = await cloud.deployed(this.project, names, start);
    // A failed deploy is retried once from the same commit (ROLLOUT 3e).
    if (!check.ok) {
      // A first gen 2 deploy can fail while new service-agent permissions
      // propagate: wait a few minutes before the one retry.
      this.log(`deploy ${label}: ${check.problems.join('; ')}: deploying again from the same commit in 3 minutes`);
      await sleep(180000);
      await this.budget(this.plan.deployEstimateNzd, `deploying ${label} again`);
      this.tool('tool/managed_rehearsal/deploy_functions.js', [
        '--worktree', this.wt(k), '--commit', this.plan.commits[k], '--g', this.wt('g'), '--project', this.project,
        '--ledger', path.join(this.dir, 'deploys'), ...without.flatMap((w) => ['--without', w]), ...extra, '--apply'],
      { name: `deploy-${label}-again`, allowFail: true });
      check = await cloud.deployed(this.project, names, start);
    }
    assert(check.ok, `deploy ${label} incomplete: ${check.problems.join('; ')}`);
    const switchedAt = iso(Math.max(...Object.values(check.functions).map((f) => Date.parse(f.updateTime))));
    return { exit: r.code, functions: names.length, switchedAt, revisions: Object.fromEntries(Object.entries(check.functions).map(([n, f]) => [n, f.revision])) };
  }

  /** The 3c inventory and manifest (release_routes, mapped) in a new folder. */
  manifest(name, { beforeObserved = false, retirementFrom = null, allowFail = false, audit = null, retirement = null } = {}) {
    const dir = path.join(this.dir, name);
    cloud.inventory(this.project, dir);
    if (audit) fs.copyFileSync(audit, path.join(dir, 'retirement-audit.json'));
    for (const f of retirement ? ['retirement-operations.json', 'retirement-audit.json', 'retirement-quiet.json'] : []) {
      fs.copyFileSync(path.join(retirement, f), path.join(dir, f));
    }
    const args = ['--g', this.wt('g'), '--dir', dir, '--out', path.join(dir, 'manifest.json'), '--rehearsal-project', this.project];
    if (beforeObserved) args.push('--before-observed');
    if (retirementFrom) args.push('--retirement-from', retirementFrom);
    const r = this.tool('tool/e1rm_recovery/release_routes.js', args, { name: `manifest-${name}`, allowFail: true });
    if (!allowFail) assert.equal(r.code, 0, `manifest ${name} is incomplete: ${r.out.slice(-1500)}`);
    const file = path.join(dir, 'manifest.json');
    const m = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return { dir, code: r.code, out: r.out, manifest: m, sha256: m ? sha256(file) : null };
  }

  /** Routed (traffic or tag) revisions in a manifest, and its whole inventory (pure). */
  static routed(m) { return [...new Set(m.rows.flatMap((row) => (row.revisions || []).map((x) => x.revision)))].sort(); }
  static inventoryOf(m) { return [...new Set(m.rows.flatMap((row) => [...(row.inventory || []), ...(row.revisions || []).map((x) => x.revision)]))].sort(); }

  /** ROLLOUT 3f.1-3: nothing of [before] routed after; the wait; then quiet logs. */
  async provedOn(label, before, deployed, controlFrom) {
    const after = this.manifest(`after-${label}`);
    const stillRouted = Run.routed(after.manifest).filter((r) => Run.routed(before.manifest).includes(r) || Run.inventoryOf(before.manifest).includes(r));
    const waitEnd = Date.parse(deployed.switchedAt) + before.manifest.waitSeconds * 1000;
    this.log(`${label}: waiting the manifest's ${before.manifest.waitSeconds}s, until ${iso(waitEnd)}`);
    while (Date.now() < waitEnd) await sleep(Math.min(60000, waitEnd - Date.now()));
    const routedBefore = Run.routed(before.manifest);
    const quiet = await cloud.quietSince(this.project, routedBefore, iso(waitEnd), controlFrom, deployed.startedAt || deployed.switchedAt);
    return { afterManifestSha256: after.sha256, stillRouted, waitSeconds: before.manifest.waitSeconds, waitEnd: iso(waitEnd), quiet };
  }

  async checkpoint(title, lines) {
    if (!this.a.checkpoints) return;
    const body = [`### V03 part 2 (functions rehearsal, synthetic project): ${title}`, '', ...lines, '',
      `Runner: \`tool/managed_rehearsal/functions_rehearsal.js\`, plan SHA-256 \`${this.r.planSha256}\`. Only totals, hashes and verdicts here; synthetic contents stay with the run.`,
      '', '*Posted automatically by the unattended rehearsal runner (Claude Code).*'].join('\n');
    const file = path.join(this.dir, `checkpoint-${Date.now()}.md`);
    fs.writeFileSync(file, body);
    const r = spawnSync('gh', ['issue', 'comment', '12', '--repo', 'Razors-Edge-PT/razorsedge-app-Apple', '--body-file', file], { encoding: 'utf8' });
    this.log(`checkpoint "${title}": gh exit ${r.status} ${(r.stdout || '').trim()}`);
  }
}

// ── Polling helpers ─────────────────────────────────────────────────────────

async function until(what, fn, { everyMs = 15000, maxMs = 15 * 60e3 } = {}) {
  const end = Date.now() + maxMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}
const pointsOf = async (db, period, uid) => {
  const e = await world.entry(db, period, uid);
  return e ? { total: e.totalPointsUnits, formula: e.formulaVersion } : null;
};
async function formulasOn(db, period) {
  const q = await db.collection('leaderboards').doc(period).collection('entries').get();
  return [...new Set(q.docs.map((d) => d.get('formulaVersion')))].sort();
}
async function serverErrors(run, revision, since) {
  const filter = `resource.type="cloud_run_revision" AND resource.labels.revision_name="${revision}" AND timestamp>="${since}" AND httpRequest.status>=500`;
  return (await cloud.logEntries(run.project, filter, { pageSize: 10 })).length;
}
async function requestsAfter(run, revision, since) {
  const filter = `resource.type="cloud_run_revision" AND resource.labels.revision_name="${revision}" AND timestamp>="${since}" AND httpRequest.status>=200 AND httpRequest.status<300`;
  return (await cloud.logEntries(run.project, filter, { pageSize: 10 })).length;
}
async function throttle(run, service) {
  let rev = await cloud.updateService(run.project, service, run.plan.scenario.throttle);
  const s = await cloud.getService(run.project, service);
  const live = (s.trafficStatuses || []).filter((t) => t.percent > 0);
  if (!(live.length === 1 && cloud.shortName(live[0].revision) === rev)) {
    // Never --to-revisions: a pinned service ignores every later function deploy.
    // The throttled revision is the newest, so LATEST is it.
    cloud.cli('gcloud', ['run', 'services', 'update-traffic', service, `--region=${cloud.REGION}`, `--project=${run.project}`, '--to-latest', '--quiet']);
    const again = (await cloud.getService(run.project, service)).trafficStatuses || [];
    const now = again.filter((t) => t.percent > 0);
    assert(now.length === 1 && cloud.shortName(now[0].revision) === rev, `${service}: the throttled revision is not serving`);
  }
  return rev;
}
const expectOut = (r, re, what) => assert(re.test(r.out), `${what}: expected ${re}, got: ${r.out.slice(-1200)}`);

// ── The steps ───────────────────────────────────────────────────────────────

const STEPS = {
  async preflight(run) {
    assert(!process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST is set: that run would prove nothing');
    assert.equal(process.versions.node.split('.')[0], '22', 'Use Node 22');
    const part1 = JSON.parse(fs.readFileSync(path.resolve(run.a.part1), 'utf8'));
    assert.equal(part1.verdict, 'PASS', `part 1 has not passed (verdict ${part1.verdict})`);
    const pair = run.tool('tool/managed_rehearsal/rehearsal_pair.js',
      ['--p', run.plan.commits.p, '--g', run.plan.commits.g, '--project', run.project, '--out', path.join(run.dir, 'rehearsal-pair.json')],
      { name: 'rehearsal-pair' });
    const ev = JSON.parse(pair.out);
    assert(ev.pass && ev.pPrime === run.plan.commits.pPrime && ev.gPrime === run.plan.commits.gPrime && ev.cPrime === run.plan.commits.cPrime,
      'the rehearsal-only commits are not the verified ones');
    guards.accepted(run.wt('g'));
    for (const k of ['old', 'pPrime', 'gPrime', 'cPrime']) {
      const root = fs.realpathSync(run.wt(k));
      const git = (...args) => require('child_process').execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
      assert.equal(git('rev-parse', 'HEAD'), run.plan.commits[k], `${k} worktree is not at its commit`);
      assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', `${k} worktree is not clean`);
      guards.exactBytes(root, git);
      assert(fs.existsSync(path.join(root, 'functions', 'node_modules', 'firebase-admin')), `${k}: npm ci first`);
    }
    return { part1: { verdict: part1.verdict, label: part1.label }, pair: { pPrime: ev.pPrime, gPrime: ev.gPrime, cPrime: ev.cPrime, diff: ev.diff },
      node: process.versions.node };
  },

  async setup(run) {
    const p = run.project;
    cloud.cli('gcloud', ['services', 'enable', 'cloudfunctions.googleapis.com', 'run.googleapis.com', 'eventarc.googleapis.com',
      'pubsub.googleapis.com', 'cloudbuild.googleapis.com', 'artifactregistry.googleapis.com', 'cloudscheduler.googleapis.com',
      'logging.googleapis.com', 'monitoring.googleapis.com', 'storage.googleapis.com', 'firebase.googleapis.com', `--project=${p}`]);
    const list = cloud.cli('firebase', ['projects:list', '--json']).stdout;
    let added = false;
    if (!JSON.parse(list.slice(list.indexOf('{'))).result.some((x) => x.projectId === p)) {
      cloud.cli('firebase', ['projects:addfirebase', p]);
      added = true;
    }
    const { db } = run.db();
    const wiped = await world.wipe(db, p);
    return { servicesEnabled: true, firebaseAdded: added, wipedCollections: wiped.length };
  },

  async deployOld(run) {
    // The empty project has none of production's retried triggers yet: --baseline.
    const d = await run.deploy('old', 'OLD', ['leaderboardMonthCloser'], { baseline: true });
    run.facts.old = d;
    return d;
  },

  async seedOld(run) {
    const { db, Timestamp } = run.db();
    run.facts.seededAt = iso();
    const seeded = await world.seed(db, Timestamp);
    const settled = await world.settle(db, { maxMs: 20 * 60e3 });
    assert(settled.settled, 'the OLD triggers did not settle');
    for (const a of world.ATHLETES) {
      for (const period of ['2026-10', '2026-11', '2026-12', 'all_time']) {
        const e = await world.entry(db, period, a.uid);
        if (a.hidden) assert.equal(e, null, `${a.uid} is hidden but on ${period}`);
        else assert(e && e.totalPointsUnits > 0 && e.formulaVersion === BASE, `${a.uid} has no ${BASE} entry on ${period}`);
      }
    }
    assert.deepEqual(await world.traces(db, 'rh2-hid'), [], 'the hidden athlete appears somewhere');
    return { ...seeded, boardsDocs: settled.docs };
  },

  async oldRevisions(run) {
    const f = run.facts.old.revisions;
    const fns = (await cloud.deployed(run.project, ['showcaseRebuildWorker', 'showcaseOnWorkoutWrite'], null)).functions;
    const worker = fns.showcaseRebuildWorker.service;
    const originalTimeout = (await cloud.getRevision(run.project, worker, fns.showcaseRebuildWorker.revision)).timeout;
    assert(/^\d+s$/.test(originalTimeout), `unexpected worker timeout ${originalTimeout}`);
    const tagged = await cloud.updateService(run.project, worker,
      [`--timeout=${run.plan.scenario.tagTimeoutSeconds}`, '--tag=oldhold', '--no-traffic']);
    // --no-traffic pins LATEST's traffic to a named revision, and a later function
    // deploy never moves a pinned service. Production follows LATEST, so give it
    // back, then serve a fresh OLD revision with the original timeout: the
    // long-timeout revision stays routed by its tag alone.
    cloud.cli('gcloud', ['run', 'services', 'update-traffic', worker, `--region=${cloud.REGION}`, `--project=${run.project}`, '--to-latest', '--quiet']);
    const serving = await cloud.updateService(run.project, worker, [`--timeout=${originalTimeout}`]);
    const s = await cloud.getService(run.project, worker);
    assert((s.traffic || []).some((t) => /LATEST/.test(t.type || '') && t.percent === 100), 'the worker does not follow its latest revision');
    assert((s.trafficStatuses || []).some((t) => t.tag === 'oldhold' && cloud.shortName(t.revision) === tagged), 'the oldhold tag was lost');
    const throttled = await throttle(run, fns.showcaseOnWorkoutWrite.service);
    run.facts.oldHold = { worker, tagged, serving, workoutService: fns.showcaseOnWorkoutWrite.service, throttled, originals: f };
    return run.facts.oldHold;
  },

  async beforeP(run) {
    const dry = run.node('pPrime', 'scripts/cutover_leaderboard_formula.js', ['--project', run.project, '--bootstrap'], { name: 'bootstrap-dry' });
    const apply = run.node('pPrime', 'scripts/cutover_leaderboard_formula.js', ['--project', run.project, '--bootstrap', '--apply'], { name: 'bootstrap' });
    expectOut(apply, /CREATED the legacy authority|Already bootstrapped/, 'bootstrap');
    const before = run.manifest('before-P', { beforeObserved: true });
    const tag = before.manifest.rows.flatMap((r) => r.revisions).find((x) => x.revision === run.facts.oldHold.tagged);
    assert(tag && tag.tag === 'oldhold' && tag.timeoutSeconds === run.plan.scenario.tagTimeoutSeconds, 'the tagged OLD revision is not routed with its own timeout');
    assert.equal(before.manifest.waitSeconds, run.plan.scenario.tagTimeoutSeconds + 300, 'the wait is not the longest routed timeout plus five minutes');
    run.facts.beforeP = { dir: before.dir, sha256: before.sha256, waitSeconds: before.manifest.waitSeconds,
      routed: Run.routed(before.manifest).length, inventory: Run.inventoryOf(before.manifest).length };
    return { bootstrapDry: dry.code, bootstrap: /CREATED/.test(apply.out) ? 'CREATED' : 'already', ...run.facts.beforeP };
  },

  async observedReference(run) {
    const file = path.join(run.dir, 'observed-November-2026-synthetic.json');
    const c = run.plan.commits;
    if (!fs.existsSync(file)) {
      run.node('pPrime', 'scripts/leaderboard_archive.js', ['--project', run.project, '--capture', '--observed-legacy', '2026-11',
        '--p', c.pPrime, '--g', c.gPrime, '--file', file], { name: 'capture' });
    }
    const hash = sha256(file);
    const bind = run.node('pPrime', 'scripts/leaderboard_archive.js', ['--project', run.project, '--bind-reference', '--observed-legacy', '2026-11',
      '--p', c.pPrime, '--g', c.gPrime, '--sha256', hash, '--file', file], { name: 'bind' });
    const compare = run.node('gPrime', 'scripts/leaderboard_archive.js', ['--project', run.project, '--compare', '--file', file], { name: 'compare' });
    expectOut(compare, COMPARED, 'compare');
    run.facts.reference = { file, sha256: hash };
    expectOut(bind, /^(BOUND the approved reference|Already bound to this same reference)/m, 'bind');
    return { sha256: hash, bound: true, compare: 'UNCHANGED' };
  },

  async pendingOldWork(run) {
    const { db } = run.db();
    const at = iso();
    const before = await pointsOf(db, '2026-12', 'rh2-ana');
    await db.doc('users/rh2-ana/workouts/2026-12-09').set(world.workout([world.BENCH, 70, 6], [world.SQUAT, 105, 9]));
    await db.doc('users/rh2-gus').update({ leaderboardVisible: false });
    const timeouts = await until('an OLD timeout', async () => (await serverErrors(run, run.facts.oldHold.throttled, at)) || null, { maxMs: 8 * 60e3 });
    const now = await pointsOf(db, '2026-12', 'rh2-ana');
    run.facts.pending = { at, anaBefore: before, workout: '2026-12-09' };
    return { oldServerErrors: timeouts, processedBeforeSwitch: JSON.stringify(now) !== JSON.stringify(before) };
  },

  async deployP(run) {
    // Resumed after an earlier attempt already deployed P' (the last ledger entry)
    // but a rehearsal-made traffic pin kept the worker on OLD, and the pin was given
    // back: adopt that deploy, proving it live now, rather than deploying again.
    // The switch time is the latest function OR service change, so every wait
    // and quiet-log proof after it counts from the real last switch.
    const ledgerFile = path.join(run.dir, 'deploys', 'deploys.json');
    const ledger = fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) : [];
    const last = ledger[ledger.length - 1];
    if (last && last.commit === run.plan.commits.pPrime && last.finishedAt) {
      const names = run.releaseNames();
      const check = await cloud.deployed(run.project, names, last.startedAt);
      if (check.ok) {
        const fnTimes = Object.values(check.functions).map((f) => Date.parse(f.updateTime));
        const svcTimes = [];
        for (const s of new Set(Object.values(check.functions).map((f) => f.service))) {
          svcTimes.push(Date.parse((await cloud.getService(run.project, s)).updateTime));
        }
        const repair = path.join(run.dir, 'repair-worker-traffic.json');
        const d = { adopted: true, ledgerEntry: ledger.length, exit: last.exit, functions: names.length,
          deployedAt: iso(Math.max(...fnTimes)), switchedAt: iso(Math.max(...fnTimes, ...svcTimes)),
          revisions: Object.fromEntries(Object.entries(check.functions).map(([n, f]) => [n, f.revision])),
          repairEvidenceSha256: fs.existsSync(repair) ? sha256(repair) : null };
        run.log(`deployP: adopted deploy ${d.ledgerEntry} of P' (live on every function); last switch ${d.switchedAt}`);
        run.facts.p1 = d;
        return d;
      }
    }
    const d = await run.deploy('pPrime', "P'");
    run.facts.p1 = d;
    return d;
  },

  async afterP(run) {
    const before = { manifest: JSON.parse(fs.readFileSync(path.join(run.facts.beforeP.dir, 'manifest.json'), 'utf8')) };
    const proof = await run.provedOn('P', before, run.facts.p1, run.facts.seededAt);
    assert(proof.quiet.controlFound, 'the log filter found nothing before the deploy: it proves nothing');
    // Quiet logs alone must never establish retirement: 3f.7's audit query,
    // run now, before any deletion, must leave the manifest refusing.
    const nothing = await cloud.logEntries(run.project,
      'protoPayload.methodName="google.cloud.run.v2.Revisions.DeleteRevision"', { pageSize: 1000 });
    const emptyAudit = path.join(run.dir, 'audit-before-any-deletion.json');
    fs.writeFileSync(emptyAudit, JSON.stringify(nothing, null, 1));
    const refusal = run.manifest('after-P-without-deletions',
      { retirementFrom: path.join(run.facts.beforeP.dir, 'manifest.json'), audit: emptyAudit, allowFail: true });
    assert.equal(refusal.code, 1, `the manifest did not refuse quiet logs without terminal deletion evidence (exit ${refusal.code})`);
    // The pending OLD work: its retry reaches P' and is reconciled.
    const { db } = run.db();
    const ana = await until("ana's pending workout on the board", async () => {
      const now = await pointsOf(db, '2026-12', 'rh2-ana');
      return now && JSON.stringify(now) !== JSON.stringify(run.facts.pending.anaBefore) ? now : null;
    }, { maxMs: 25 * 60e3 });
    const workoutRev = run.facts.p1.revisions.showcaseOnWorkoutWrite;
    const retried = await requestsAfter(run, workoutRev, run.facts.p1.deployedAt || run.facts.p1.switchedAt);
    assert(ana.formula === BASE, "P' changed the formula");
    run.facts.afterP = proof;
    return { ...proof, refusedWithoutDeletions: refusal.code, refusalProblems: (refusal.manifest && refusal.manifest.problems || []).length,
      pendingWorkoutOnBoard: true, newRevisionRequestsAfterSwitch: retried };
  },

  async retireOld(run) {
    const beforeFile = path.join(run.facts.beforeP.dir, 'manifest.json');
    const removedTags = [];
    const applied = path.join(run.dir, 'retire');
    const earlier = path.join(applied, 'retirement-operations.json');
    let evidence = applied;
    let retiredAt;
    let doneAt;
    if (fs.existsSync(earlier)) {
      // Resumed after the deletions (V03 part 2 stopped on the audit format):
      // delete nothing again; collect the four-part evidence for them.
      const rec = JSON.parse(fs.readFileSync(earlier, 'utf8'));
      assert(rec.mode === 'apply' && rec.operations.length > 0, 'the earlier retirement record is not an --apply record');
      const holder = await cloud.getService(run.project, run.facts.oldHold.worker);
      if ((holder.traffic || []).some((t) => t.tag === 'oldhold')) {
        await cloud.removeTag(run.project, run.facts.oldHold.worker, 'oldhold');
        removedTags.push(run.facts.oldHold.tagged);
      }
      let n = 1;
      do { evidence = path.join(run.dir, n === 1 ? 'retire-complete' : `retire-complete-${n}`); n += 1; } while (fs.existsSync(evidence));
      run.tool('tool/e1rm_recovery/retire_revisions.js', ['--project', run.project, '--before', beforeFile, '--evidence', evidence,
        '--complete', applied], { name: 'retire-complete' });
      retiredAt = rec.startedAt;
      doneAt = rec.finishedAt;
    } else {
      for (const r of run.facts.afterP.stillRouted) {
        if (r === run.facts.oldHold.tagged) { await cloud.removeTag(run.project, run.facts.oldHold.worker, 'oldhold'); removedTags.push(r); }
      }
      run.tool('tool/e1rm_recovery/retire_revisions.js', ['--project', run.project, '--before', beforeFile, '--evidence', path.join(run.dir, 'retire-dry-run')], { name: 'retire-dry-run' });
      retiredAt = iso();
      run.tool('tool/e1rm_recovery/retire_revisions.js', ['--project', run.project, '--before', beforeFile, '--evidence', evidence, '--apply'], { name: 'retire' });
      doneAt = iso();
    }
    const audit = path.join(evidence, 'retirement-audit.json');
    const proof = run.manifest(fs.existsSync(path.join(run.dir, 'after-P-retired')) ? 'after-P-retired-2' : 'after-P-retired',
      { retirementFrom: beforeFile, retirement: evidence });
    const old = JSON.parse(fs.readFileSync(beforeFile, 'utf8'));
    const inventory = Run.inventoryOf(old);
    const byService = new Map(old.rows.map((row) => [row.service, row]));
    let present = 0;
    for (const row of byService.values()) {
      for (const rev of [...new Set([...(row.inventory || []), ...(row.revisions || []).map((x) => x.revision)])]) {
        if (await cloud.getRevision(run.project, row.service, rev)) present += 1;
      }
    }
    assert.equal(present, 0, 'an OLD revision still exists');
    const wait = Date.parse(doneAt) + 5 * 60e3 - Date.now();
    if (wait > 0) await sleep(wait);
    const quiet = await cloud.quietSince(run.project, inventory, doneAt, run.facts.seededAt, retiredAt);
    assert(quiet.quiet && quiet.controlFound, `OLD revisions logged after their deletion: ${JSON.stringify(quiet)}`);
    const compare = run.node('gPrime', 'scripts/leaderboard_archive.js', ['--project', run.project, '--compare', '--file', run.facts.reference.file], { name: 'compare-after-retirement' });
    expectOut(compare, COMPARED, 'compare after retirement');
    const auditEntries = JSON.parse(fs.readFileSync(audit, 'utf8').replace(/^﻿/, ''));
    return { removedTags, retired: inventory.length, auditEntries: Array.isArray(auditEntries) ? auditEntries.length : null,
      auditSha256: sha256(audit), retirementManifestSha256: proof.sha256, oldRevisionsLeft: present, quietAfterDeletion: quiet, compare: 'UNCHANGED' };
  },

  async checkP(run) {
    const { db } = run.db();
    const base = await pointsOf(db, '2026-12', 'rh2-ana');
    const ref = db.doc('users/rh2-ana/workouts/2026-12-10');
    await ref.set(world.workout([world.BENCH, 72.5, 5]));
    const logged = await until('the logged set on the board', async () => {
      const n = await pointsOf(db, '2026-12', 'rh2-ana');
      return n && n.total !== base.total ? n : null;
    });
    await ref.set(world.workout([world.BENCH, 75, 5]));
    const edited = await until('the edited set on the board', async () => {
      const n = await pointsOf(db, '2026-12', 'rh2-ana');
      return n && n.total !== logged.total ? n : null;
    });
    await ref.delete();
    await until('the deleted set gone from the board', async () => {
      const n = await pointsOf(db, '2026-12', 'rh2-ana');
      return n && n.total === base.total ? n : null;
    });
    for (const x of [logged, edited]) assert.equal(x.formula, BASE);
    await world.settle(db);
    const v2 = run.node('pPrime', 'scripts/backfill_profile_showcase_v2.js', ['--project', run.project, '--verify'], { name: 'v2-verify-P' });
    expectOut(v2, VERIFIED, 'V2 --verify from P');
    const v1 = run.node('pPrime', 'scripts/backfill_profile_showcase.js', ['--project', run.project, '--verify'], { name: 'v1-verify-P' });
    expectOut(v1, VERIFIED, 'V1 --verify from P');
    const compare = run.node('gPrime', 'scripts/leaderboard_archive.js', ['--project', run.project, '--compare', '--file', run.facts.reference.file], { name: 'compare-step4' });
    expectOut(compare, COMPARED, 'step 4 compare');
    const inv = run.node('gPrime', 'scripts/cutover_leaderboard_formula.js', ['--project', run.project, '--inventory'], { name: 'inventory-step4' });
    expectOut(inv, /^State: not-started\s*$/m, 'step 4 inventory');
    return { logEditDelete: 'board followed each time', v2: 'CLEAN', v1: 'clean', compare: 'UNCHANGED', inventory: 'not-started' };
  },

  async deployG(run) { return guardedTransition(run, 'gPrime', "G'", 'G', 'p1', 'g1'); },

  async holdG(run) {
    const { db } = run.db();
    // Training during the hold: saved, not shown.
    const held = await pointsOf(db, '2026-12', 'rh2-ben');
    await db.doc('users/rh2-ben/workouts/2026-12-10').set(world.workout([world.BENCH, 115, 4], [world.SQUAT, 150, 10]));
    await sleep(120000);
    await world.settle(db);
    assert.deepEqual(await pointsOf(db, '2026-12', 'rh2-ben'), held, 'a held board changed');
    // An interrupted opt-out under G'.
    const fns = (await cloud.deployed(run.project, ['leaderboardOnVisibilityWrite'], null)).functions;
    const service = fns.leaderboardOnVisibilityWrite.service;
    const throttled = await throttle(run, service);
    const at = iso();
    assert((await world.traces(db, 'rh2-dee')).length > 0);
    await db.doc('users/rh2-dee').update({ leaderboardVisible: false });
    const interrupted = run.tool('tool/managed_rehearsal/part2/withdraw_interrupted.js',
      ['--worktree', run.wt('gPrime'), '--project', run.project, '--uid', 'rh2-dee'], { name: 'withdraw-interrupted' });
    const pendingAfterRemoval = (await db.doc('leaderboardWithdrawals/rh2-dee').get()).exists;
    const tracesAfterRemoval = (await world.traces(db, 'rh2-dee')).length;
    const failures = await until('the interrupted trigger failing on the platform', async () => (await serverErrors(run, throttled, at)) || null, { maxMs: 8 * 60e3 });
    const job = (await cloud.listJobs(run.project)).find((j) => /leaderboardPublicPublisher/i.test(j.name));
    assert(job, 'no hourly publisher job');
    await cloud.runJob(run.project, job.name);
    await until('the hourly job finishing the clean-up', async () =>
      !(await db.doc('leaderboardWithdrawals/rh2-dee').get()).exists && (await world.traces(db, 'rh2-dee')).length === 0, { maxMs: 12 * 60e3 });
    run.facts.optOut = { service, throttled, at };
    return { heldBoardUnchanged: true, removal: JSON.parse(interrupted.stdout.trim().split('\n').pop()), pendingAfterRemoval,
      tracesAfterRemoval, platformFailures: failures, finishedBy: 'hourly publisher (Cloud Scheduler run)', tracesNow: 0 };
  },

  async backToP(run) {
    const inv = run.node('gPrime', 'scripts/cutover_leaderboard_formula.js', ['--project', run.project, '--inventory'], { name: 'inventory-before-back' });
    expectOut(inv, /^State: not-started\s*$/m, 'going back needs not-started');
    const t = await guardedTransition(run, 'pPrime', "P' again", 'P2', 'g1', 'p2');
    const { db } = run.db();
    // The interrupted opt-out's retries now reach P'.
    const retried = await requestsAfter(run, run.facts.p2.revisions.leaderboardOnVisibilityWrite, run.facts.p2.switchedAt);
    assert.deepEqual(await world.traces(db, 'rh2-dee'), [], 'the opt-out came undone');
    // Private data G' rebuilt goes back to P's formula, then boards update again.
    const held = await pointsOf(db, '2026-12', 'rh2-ben');
    run.node('pPrime', 'scripts/backfill_profile_showcase_v2.js', ['--project', run.project, '--apply', '--force'], { name: 'v2-apply-P' });
    run.node('pPrime', 'scripts/backfill_profile_showcase.js', ['--project', run.project, '--apply', '--force'], { name: 'v1-apply-P' });
    await world.settle(db);
    expectOut(run.node('pPrime', 'scripts/backfill_profile_showcase_v2.js', ['--project', run.project, '--verify'], { name: 'v2-verify-P2' }), VERIFIED, 'V2 verify');
    expectOut(run.node('pPrime', 'scripts/backfill_profile_showcase.js', ['--project', run.project, '--verify'], { name: 'v1-verify-P2' }), VERIFIED, 'V1 verify');
    await db.doc('users/rh2-fay/workouts/2026-12-10').set(world.workout([world.BENCH, 50, 6]));
    const ben = await until("ben's held training on the board under P'", async () => {
      const n = await pointsOf(db, '2026-12', 'rh2-ben');
      return n && n.total !== held.total ? n : null;
    });
    assert.equal(ben.formula, BASE);
    const compare = run.node('gPrime', 'scripts/leaderboard_archive.js', ['--project', run.project, '--compare', '--file', run.facts.reference.file], { name: 'compare-back' });
    expectOut(compare, COMPARED, 'compare after going back');
    expectOut(run.node('gPrime', 'scripts/cutover_leaderboard_formula.js', ['--project', run.project, '--inventory'], { name: 'inventory-back' }), /^State: not-started\s*$/m, 'inventory');
    return { ...t, optOutRetriesOnP: retried, boardsUpdateAgain: true, compare: 'UNCHANGED', inventory: 'not-started' };
  },

  async deployG2(run) { return guardedTransition(run, 'gPrime', "G' again", 'G2', 'p2', 'g2'); },

  async rebuildG(run) {
    for (const [script, ok] of [['scripts/backfill_profile_showcase_v2.js', VERIFIED], ['scripts/backfill_profile_showcase.js', VERIFIED]]) {
      run.node('gPrime', script, ['--project', run.project], { name: `${path.basename(script)}-dry` });
      run.node('gPrime', script, ['--project', run.project, '--apply', '--force'], { name: `${path.basename(script)}-apply` });
      await world.settle(run.db().db);
      expectOut(run.node('gPrime', script, ['--project', run.project, '--verify', '--candidate'], { name: `${path.basename(script)}-verify` }), ok, script);
    }
    return { v2: 'CLEAN', v1: 'clean' };
  },

  async approveG(run) {
    const r = await approve(run, 'gPrime', GOODLIFT, ['--artifact', run.plan.commits.gPrime, '--reference-hash', run.facts.reference.sha256]);
    const { db } = run.db();
    const before = await pointsOf(db, '2026-12', 'rh2-eli');
    await db.doc('users/rh2-eli/workouts/2026-12-10').set(world.workout([world.BENCH, 135, 2]));
    const eli = await until("eli's new training shown after approval", async () => {
      const n = await pointsOf(db, '2026-12', 'rh2-eli');
      return n && n.total !== before.total && n.formula === GOODLIFT ? n : null;
    });
    return { ...r, trainingShown: eli.formula, monthlyVerify: 'not rehearsable: backfill_profile_monthly.js is locked to production' };
  },

  async correction(run) {
    const t = await guardedTransition(run, 'cPrime', "C'", 'C', 'g2', 'c1');
    for (const [script, ok] of [['scripts/backfill_profile_showcase_v2.js', VERIFIED], ['scripts/backfill_profile_showcase.js', VERIFIED]]) {
      run.node('cPrime', script, ['--project', run.project, '--apply', '--force'], { name: `${path.basename(script)}-apply-C` });
      await world.settle(run.db().db);
      expectOut(run.node('cPrime', script, ['--project', run.project, '--verify', '--candidate'], { name: `${path.basename(script)}-verify-C` }), ok, script);
    }
    const r = await approve(run, 'cPrime', CORRECTED, []);
    return { ...t, ...r };
  },

  async teardown(run) {
    const p = run.project;
    const fns = await cloud.listFunctions(p);
    for (const f of fns) {
      const op = await cloud.api(p, 'DELETE', `https://cloudfunctions.googleapis.com/v2/${f.name}`);
      await until(`deleting ${cloud.shortName(f.name)}`, async () => (await cloud.api(p, 'GET', `https://cloudfunctions.googleapis.com/v2/${op.name}`)).done, { everyMs: 10000, maxMs: 15 * 60e3 });
    }
    const jobs = await cloud.listJobs(p);
    for (const j of jobs) await cloud.api(p, 'DELETE', `https://cloudscheduler.googleapis.com/v1/${j.name}`);
    const repos = await cloud.paged(p, `https://artifactregistry.googleapis.com/v1/projects/${p}/locations/${cloud.REGION}/repositories?pageSize=100`, 'repositories');
    for (const repo of repos) await cloud.api(p, 'DELETE', `https://artifactregistry.googleapis.com/v1/${repo.name}`);
    return { functionsDeleted: fns.length, jobsDeleted: jobs.length, repositoriesDeleted: repos.length,
      note: 'The project itself stays, empty of functions, until its approved clean-up date.' };
  },
};

/** A guarded transition (P'<->G', G'->C'): manifest, deploy, proof, compare, inventory. */
async function guardedTransition(run, k, label, tag, fromKey, toKey) {
  const before = run.manifest(`before-${tag}`);
  const d = await run.deploy(k, label);
  d.startedAt = iso(Date.parse(d.switchedAt) - 1);
  run.facts[toKey] = d;
  const proof = await run.provedOn(tag, before, d, run.facts[fromKey].switchedAt);
  assert.deepEqual(proof.stillRouted, [], `${label}: an earlier revision is still routed`);
  assert(proof.quiet.quiet && proof.quiet.controlFound, `${label}: earlier revisions logged after the wait: ${JSON.stringify(proof.quiet)}`);
  const compare = run.node(k === 'cPrime' ? 'cPrime' : 'gPrime', 'scripts/leaderboard_archive.js',
    ['--project', run.project, '--compare', '--file', run.facts.reference.file], { name: `compare-${tag}` });
  expectOut(compare, COMPARED, `compare after ${label}`);
  return { beforeManifestSha256: before.sha256, waitSeconds: before.manifest.waitSeconds, ...proof, deployExit: d.exit, compare: 'UNCHANGED' };
}

/** ROLLOUT step 7 from release [k]: dry run, apply the exact list, verify, compare. */
async function approve(run, k, formula, extra) {
  const dry = run.node(k, 'scripts/cutover_leaderboard_formula.js', ['--project', run.project], { name: `cutover-dry-${k}` });
  expectOut(dry, /^READY\. This was a dry run/m, 'cutover dry run');
  const m = /^Boards to switch: ([^\r\n]*)$/m.exec(dry.out);
  assert(m, 'the dry run printed no board list');
  const list = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  assert(list.every((p) => /^(?:20\d\d-\d\d|all_time)$/.test(p)), `odd board list: ${m[1]}`);
  assert(list.includes('all_time') && list.includes('2026-12') && list.includes('2027-01') && !list.includes('2026-11'),
    `unexpected board list: ${list}`);
  const apply = run.node(k, 'scripts/cutover_leaderboard_formula.js', ['--project', run.project, '--apply', '--periods', list.join(','), ...extra], { name: `cutover-apply-${k}` });
  const verify = run.node(k, 'scripts/cutover_leaderboard_formula.js', ['--project', run.project, '--verify'], { name: `cutover-verify-${k}` });
  expectOut(verify, VERIFIED, 'cutover --verify');
  const compare = run.node(k, 'scripts/leaderboard_archive.js', ['--project', run.project, '--compare', '--file', run.facts.reference.file], { name: `compare-approved-${k}` });
  expectOut(compare, COMPARED, 'compare after approval');
  const { db } = run.db();
  const on = {};
  for (const p of ['2026-11', '2026-12', 'all_time']) on[p] = await formulasOn(db, p);
  assert.deepEqual(on['2026-12'], [formula]);
  assert.deepEqual(on.all_time, [formula]);
  assert.deepEqual(on['2026-11'], [BASE], 'November changed formula');
  return { periods: list, applyExit: apply.code, verify: 'CLEAN', compare: 'UNCHANGED', formulas: on };
}

const ORDER = ['preflight', 'setup', 'deployOld', 'seedOld', 'oldRevisions', 'beforeP', 'observedReference', 'pendingOldWork',
  'deployP', 'afterP', 'retireOld', 'checkP', 'deployG', 'holdG', 'backToP', 'deployG2', 'rebuildG', 'approveG', 'correction', 'teardown'];
const MILESTONES = {
  retireOld: 'OLD -> P\' with affirmative retirement', backToP: 'P\' -> G\' -> back to P\'',
  approveG: 'December approval with the observed November reference', teardown: 'correction release, and clean-up',
};

async function main(argv) {
  const a = parse(argv);
  const approvals = JSON.parse(fs.readFileSync(path.join(__dirname, 'approved-functions.json'), 'utf8'));
  const { plan, digest } = approvedPlan(path.resolve(a.plan), approvals);
  const run = new Run(a, plan, digest);
  for (const name of ORDER) {
    if (run.r.steps[name] && run.r.steps[name].pass) { run.log(`${name}: PASS (carried from an earlier invocation)`); continue; }
    const started = Date.now();
    run.log(`${name}: starting`);
    try {
      if (!['preflight', 'setup'].includes(name)) await run.budget(0, name);
      const result = await STEPS[name](run);
      run.r.steps[name] = { pass: true, at: iso(), seconds: Math.round((Date.now() - started) / 1000), result };
      run.save();
      run.log(`${name}: PASS (${run.r.steps[name].seconds}s)`);
      if (MILESTONES[name]) {
        await run.spend().catch(() => null);
        await run.checkpoint(`${MILESTONES[name]}: PASS`, [
          `- Steps passed so far: ${ORDER.slice(0, ORDER.indexOf(name) + 1).join(', ')}.`,
          `- Spending so far (upper bound from the provider's counters, free tiers ignored): NZ$${(run.r.cost && run.r.cost.total || 0).toFixed(2)} of NZ$${plan.maxCostNzd}.`,
          name === 'retireOld' ? `- Retired ${result.retired} OLD revisions; audit records ${result.auditEntries}; audit SHA-256 \`${result.auditSha256}\`; retirement manifest SHA-256 \`${result.retirementManifestSha256}\`; quiet logs alone were refused; OLD revisions silent after deletion (positive control found entries before).` : null,
        ].filter(Boolean));
      }
    } catch (err) {
      run.r.steps[name] = { pass: false, at: iso(), seconds: Math.round((Date.now() - started) / 1000), error: String(err && err.stack || err) };
      run.r.verdict = 'STOPPED';
      run.save();
      run.log(`${name}: FAIL ${err && err.message}`);
      await run.spend().catch(() => null);
      await run.checkpoint(`stopped at ${name}`, [`- ${String(err && err.message).slice(0, 600)}`,
        `- Spending so far (upper bound): NZ$${(run.r.cost && run.r.cost.total || 0).toFixed(2)} of NZ$${plan.maxCostNzd}.`,
        '- Nothing in production was touched. The runner resumes from this step with --resume once the cause is fixed.']);
      return 1;
    }
  }
  run.r.verdict = 'PASS';
  run.r.finishedAt = iso();
  await run.spend().catch(() => null);
  run.save();
  run.log(`VERDICT PASS; spending (upper bound) NZ$${run.r.cost && run.r.cost.total}`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`functions_rehearsal: ${err && err.stack || err}`);
    process.exitCode = 2;
  });
}

module.exports = { parse, approvedPlan, Run, ORDER, STEPS };
