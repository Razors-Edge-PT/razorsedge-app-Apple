'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { db, reset, guard, OLD, NEW, BENCH, workout, admin } = require('./helpers/world');
const { exactArtifacts, REFS, runAs, removeReleases } = require('./helpers/releases');
const legacy = require('../leaderboard/observed_legacy');
const archive = require('../leaderboard/archive_baseline');

const ROOT = path.resolve(__dirname, '../..');
const NOV = '2026-11';
const DEC = '2026-12';
const boards = '2026-12,2027-01,all_time';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

const exactOnly = { skip: exactArtifacts() ? false : 'requires exact GOODLIFT_P_REF and GOODLIFT_G_REF' };
test.after(removeReleases);

function releaseCheckout(t) {
  assert.equal(process.env.GCLOUD_PROJECT || 'rules-test', 'rules-test');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodlift-observed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkout = path.join(dir, 'checkout');
  const file = path.join(dir, 'approved.json');
  execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', ROOT, checkout]);
  const git = (...args) => execFileSync('git', args, { cwd: checkout });
  git('sparse-checkout', 'set', 'functions');
  const use = (sha) => git('checkout', '--quiet', '--detach', sha);
  function cli(script, args, code, pattern) {
    const run = spawnSync(process.execPath, ['--require', path.join(__dirname, 'helpers/december_clock.js'),
      path.join(checkout, 'functions/scripts', script + '.js'), '--project', 'rules-test', ...args], {
      env: { ...process.env, NODE_PATH: path.join(ROOT, 'functions/node_modules') }, encoding: 'utf8', timeout: 120000,
    });
    const output = run.stdout + run.stderr;
    assert.equal(run.status, code, output);
    if (pattern) assert.match(output, pattern);
    return output;
  }
  const arc = (args, code, pattern) => cli('leaderboard_archive', ['--file', file, ...args], code, pattern);
  const cut = (args, code, pattern) => cli('cutover_leaderboard_formula', args, code, pattern);
  return { dir, file, git, use, cli, arc, cut };
}

async function bootstrapP(cut) {
  await reset();
  await db().recursiveDelete(db().collection('leaderboardActivation'));
  await db().recursiveDelete(db().collection('leaderboards'));
  cut(['--bootstrap', '--apply'], 0, /CREATED/);
}

test('December CLI binds one observed file and resumes named repairs and whole-board activation on its exact pair', exactOnly, async (t) => {
  const { dir, file, git, use, cli, arc, cut } = releaseCheckout(t);
  const pair = ['--observed-legacy', NOV, '--p', REFS.P, '--g', REFS.G];
  const row = (uid) => db().doc('leaderboards/' + NOV + '/entries/' + uid);
  use(REFS.P);
  await bootstrapP(cut);
  const emptyFile = path.join(dir, 'empty-before-seed.json');
  arc(['--capture', ...pair, '--file', emptyFile], 0);
  const empty = archive.parse(fs.readFileSync(emptyFile, 'utf8'));
  assert.deepEqual([empty.latestClosed, empty.precedingEmpty, Object.keys(empty.months)], [NOV, true, []]);

  for (const [uid, units] of [['amy', 850], ['bea', 600]]) {
    await db().doc('users/' + uid).set({ leaderboardVisible: true });
    await row(uid).set({ uid, totalPointsUnits: units, formulaVersion: OLD });
  }
  // No workout could replay these recorded standings. A closing-only period
  // still precludes the exception even without a board for that period.
  const progress = db().doc('leaderboardClosing/2026-10');
  await progress.set({ status: 'unprovable' });
  arc(['--capture', ...pair], 2, /closer history/);
  await progress.delete();
  arc(['--capture'], 1, /not final/);
  arc(['--capture', ...pair], 0);
  const original = fs.readFileSync(file, 'utf8');
  const approved = hash(original);
  const copy = archive.parse(original);
  assert.equal(copy.months[NOV].entries.amy.totalPointsUnits, 850);
  const bind = ['--bind-reference', ...pair, '--sha256', approved];
  arc(['--capture', ...pair], 2, /already exists/);
  arc([...bind, '--sha256', '0'.repeat(64)], 1, /SHA-256 differs/);
  arc([...bind, '--project', 'wrong-emulator-project'], 2, /different project/);
  arc([...bind, '--observed-legacy', DEC], 2, /requires November/);
  arc([...bind, '--g', REFS.OLD], 2, /wrong successor/);
  assert.equal((await legacy.receiptRef().get()).exists, false);
  arc(bind, 0, /BOUND/);
  const receipt = (await legacy.receiptRef().get()).data();
  assert.deepEqual(receipt, legacy.receipt(copy, approved));
  arc(bind, 0, /Already bound/);
  arc(['--capture', ...pair, '--file', path.join(dir, 'new.json')], 2, /reuse the original/);

  fs.writeFileSync(file, original + '\n');
  arc(['--compare'], 2, /approved|canonical/);
  fs.writeFileSync(file, original.replace('"totalPointsUnits": 850', '"totalPointsUnits": 851'));
  assert.notEqual(hash(fs.readFileSync(file)), approved);
  arc([...bind, '--sha256', hash(fs.readFileSync(file))], 2, /differs from the approved/);
  fs.writeFileSync(file, original);
  arc(['--compare'], 0, /UNCHANGED/);

  // The old writer changes the recorded value and creates a previously empty
  // period. A replacement account must not receive its predecessor's row.
  await row('amy').update({ totalPointsUnits: 999 });
  await db().doc('users/bea').delete();
  await db().doc('users/bea').create({ leaderboardVisible: true });
  const late = db().doc('leaderboards/2026-10/entries/amy');
  await late.set({ uid: 'amy', totalPointsUnits: 12, formulaVersion: OLD });
  const repair = (artifact, period) => ['--restore', '--apply', '--periods', period, '--sha256', approved, '--artifact', artifact];
  use(REFS.G);
  arc(['--compare'], 1, /DIFFERENT/);
  arc(repair(REFS.G, NOV), 2, /is not approved/);
  use(REFS.P);
  arc(repair(REFS.G, NOV), 2, /full artifact SHA/);
  arc(repair(REFS.P, DEC), 1, /not a closed month/);
  assert.equal((await row('amy').get()).get('totalPointsUnits'), 999);
  arc(repair(REFS.P, NOV), 1, /2026-11: RESTORED/);
  assert.equal((await row('amy').get()).get('totalPointsUnits'), 850);
  assert.equal((await row('bea').get()).exists, false);
  assert.ok((await late.get()).exists);
  arc(repair(REFS.P, '2026-10'), 0, /RESTORED/);
  arc(repair(REFS.P, NOV), 0);
  arc(['--compare'], 0, /UNCHANGED/);

  // Simulate losing the response after approval but before the first switch.
  // The real CLI resumes that approval without replacing the reference.
  use(REFS.G);
  await db().doc('users_public/amy').set({ username: 'Amy' });
  await db().doc('users/amy/weights/initial').set({ weight: 80, unit: 'kg', tod: 'am',
    timestamp: admin.firestore.Timestamp.fromDate(new Date('2026-09-01T00:00:00Z')) });
  for (const [date, kg] of [['2026-11-01', 140], ['2026-12-01', 95], ['2026-12-14', 105]]) {
    await db().doc('users/amy/workouts/' + date).set(workout([BENCH, kg, 5]));
  }
  for (const script of ['backfill_profile_showcase_v2', 'backfill_profile_showcase']) {
    cli(script, ['--apply', '--force'], 0);
  }
  const apply = ['--apply', '--periods', boards, '--artifact', REFS.G, '--reference-hash', approved];
  cut([...apply, '--reference-hash', '0'.repeat(64)], 1, /approved observed November/);
  cut([...apply, '--artifact', REFS.P], 2, /full artifact SHA/);
  const cutover = require('../leaderboard/cutover');
  const result = await cutover.approve(boards.split(','), { nowMs: Date.parse('2026-12-15T00:00:00Z'),
    artifact: REFS.G, referenceHash: approved });
  assert.equal(result.created, true);
  cut([...apply, '--reference-hash', '0'.repeat(64)], 1, /approved observed November/);
  cut(apply, 0);
  cut(apply, 0);
  for (const p of boards.split(',')) assert.equal((await guard.boardRef(p).get()).get(guard.BOARD_FORMULA_FIELD), NEW());
  const december = await db().doc('leaderboards/2026-12/entries/amy').get();
  assert.equal(december.get('scoredDayCount'), 2);
  assert.equal(december.get('formulaVersion'), NEW());
  const lifetime = await db().doc('leaderboards/all_time/entries/amy').get();
  assert.equal(lifetime.get('formulaVersion'), NEW());
  assert.equal(lifetime.get('categoryDateKeys.horizontalPress'), '2026-11-01');
  assert.equal((await row('amy').get()).get('formulaVersion'), OLD);
  assert.equal((await row('amy').get()).get('totalPointsUnits'), 850);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'Unapproved same-formula checkout');
  const unnamed = git('rev-parse', 'HEAD').toString().trim();
  arc(repair(unnamed, NOV), 2, /outside the approved/);
  use(REFS.G);
  arc(repair(REFS.G, DEC), 1, /not a closed month/);
  arc(['--compare'], 0, /UNCHANGED/);
  use(REFS.P);
  arc(bind, 0, /Already bound/);
  arc(repair(REFS.P, NOV), 2, /superseded|replaced|not the active formula/i);
  assert.deepEqual((await legacy.receiptRef().get()).data(), receipt);
  assert.equal(fs.readFileSync(file, 'utf8'), original);

  const historicalRow = await row('amy').get();
  const boundReference = await legacy.receiptRef().get();
  assert.equal(runAs('G', 'closeFixture', NOV).status, 'not-active');
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(runAs('G', 'closeFixture', DEC).status, 'final');
  }
  const final = await guard.boardRef(DEC).get();
  assert.equal(final.get('final.generation'), 1);
  assert.equal(final.get('final.formulaVersion'), NEW());
  const decemberFinal = await december.ref.get();
  assert.equal(decemberFinal.get('totalPointsUnits'), december.get('totalPointsUnits'));
  assert.equal(decemberFinal.get('scoredDayCount'), 2);
  assert.ok((await row('amy').get()).updateTime.isEqual(historicalRow.updateTime));
  assert.ok((await legacy.receiptRef().get()).updateTime.isEqual(boundReference.updateTime));
});

test('a records-final P month and a legacy month require the active exact CLI and their named hash', exactOnly, async (t) => {
  const { file, use, cut, arc } = releaseCheckout(t);
  use(REFS.P);
  await bootstrapP(cut);
  await db().doc('users/amy').set({ dob: '1970-01-01', sex: 'F' });
  await db().doc('users_public/amy').set({ username: 'Amy' });
  await db().doc('users/amy/weights/baseline').set({ weight: 70, unit: 'kg', tod: 'am',
    timestamp: admin.firestore.Timestamp.fromDate(new Date('2026-09-01T00:00:00Z')) });
  await db().doc('users/amy/workouts/2026-11-02').set(workout([BENCH, 100, 5]));
  const october = db().doc('leaderboards/2026-10/entries/amy');
  await october.set({ uid: 'amy', totalPointsUnits: 725, formulaVersion: OLD });
  assert.equal(runAs('P', 'closeFixture', NOV).status, 'final');
  const november = db().doc('leaderboards/2026-11/entries/amy');
  const earned = (await november.get()).get('totalPointsUnits');
  assert.ok(earned > 0);
  arc(['--capture'], 0);
  const approved = hash(fs.readFileSync(file));
  const repair = (artifact, period) => ['--restore', '--apply', '--periods', period, '--sha256', approved, '--artifact', artifact];
  await october.update({ totalPointsUnits: 1 });
  await november.update({ totalPointsUnits: 2 });
  use(REFS.G);
  arc(['--compare'], 1, /against its closing records/);
  arc(repair(REFS.G, NOV), 2, /is not approved/);
  use(REFS.P);
  arc(repair(REFS.P, NOV), 1, /2026-11: RESTORED/);
  assert.equal((await november.get()).get('totalPointsUnits'), earned);
  assert.equal((await october.get()).get('totalPointsUnits'), 1);
  arc(repair(REFS.P, '2026-10'), 0, /RESTORED/);
  use(REFS.G);
  arc(['--compare'], 0, /UNCHANGED/);
});
