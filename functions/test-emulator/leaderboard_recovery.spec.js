'use strict';

// Recovering from a scoring release without changing a completed month,
// against the Firestore emulator. It rehearses docs/e1rm/ROLLOUT.md with the
// real scripts: save a copy of the completed months, release, then recover
// with a guarded release of the previous curve as new formula versions.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  BENCH, SQUAT, OLD, CLOSED, LIVE, NEXT, NEW, PROJECT,
  db, showcase, lb, ageFs, medalsFs, cutover, guard,
  reset, approveAll, workout, log, athlete, setVisible,
  entriesOf, formulasOn, pointerOf, total, dayTotal, makeOld,
  dump, completedMonth, awards, runScript, captureLegacyCopy,
} = require('./helpers/world');
const baselines = require('../leaderboard/archive_baseline');
const archive = require('../leaderboard/archive');
const { parseArgs } = require('../scripts/leaderboard_archive');

const RECOVERY = 'lb2-agg2-re6-e1rm3';
const RECOVERY_RELEASE = path.join(__dirname, 'helpers', 'recovery_release.js');
const LIST = `${LIVE},${NEXT},all_time`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goodlift-archive-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newFile = () => path.join(dir, `archive-${(files += 1)}.json`);

const archiveScript = (...args) => runScript('leaderboard_archive.js', args);

/** Runs a script of the recovery release, which must succeed. */
function recover(name, ...args) {
  const r = runScript(name, args, RECOVERY_RELEASE);
  assert.equal(r.code, 0, `${name} ${args.join(' ')}: ${r.out}`);
  return r.out;
}

/** Does one thing as the live functions of the recovery release would. */
function act(...args) {
  const r = spawnSync(
    process.execPath,
    ['--require', RECOVERY_RELEASE, path.join(__dirname, 'helpers', 'act.js'), ...args],
    { env: process.env, encoding: 'utf8', timeout: 120000 },
  );
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.formula, RECOVERY, 'it really ran as the recovery release');
  return out.result;
}

// ── The rehearsal ───────────────────────────────────────────────────────────

for (const stage of ['before any switch', 'part-way through the switch', 'after the switch']) {
  test(`recovering ${stage} changes no completed month, and loses no training`, async () => {
    await reset();
    for (const [uid, kg] of [['amy', 100], ['bea', 90], ['cat', 80]]) await athlete(uid, kg);
    await makeOld([LIVE, 'all_time', CLOSED]);
    // Silver and an age score, as that month ended.
    await ageFs.ageEntryRef(CLOSED, 'amy').set({ uid: 'amy', adjustedTotalUnits: 777, silverEligible: true });
    await ageFs.ageBoardRef(CLOSED).set({ silverUids: ['amy'] });
    const proof = db().collection('users').doc('amy').collection('proofs').doc('p1');
    await proof.set({ fingerprint: 'abc', mediaId: 'm1' });
    const closed = await completedMonth();
    const won = await awards(CLOSED);

    const file = newFile();
    const captured = await captureLegacyCopy(file);
    assert.equal(captured.code, 0, captured.out);
    assert.doesNotMatch(captured.out, /amy|bea|cat/);
    assert.equal(archiveScript('--compare', '--file', file).code, 0);

    // ── The release. Life goes on while the boards are held ──
    for (const script of ['backfill_profile_showcase_v2.js', 'backfill_profile_showcase.js']) {
      assert.equal(runScript(script, ['--apply', '--force']).code, 0, script);
    }
    await log('bea', `${CLOSED}-05`, workout([BENCH, 150, 5])); // a completed month, edited
    await log('bea', `${CLOSED}-06`, workout([SQUAT, 200, 5])); // and added to
    await log('bea', `${LIVE}-02`, workout([SQUAT, 170, 5])); // new training, which must count
    await setVisible('amy', false);
    await setVisible('amy', true); // gone and back
    await setVisible('cat', false); // gone for now
    if (stage !== 'before any switch') {
      await approveAll();
      await cutover.switchBoard(LIVE);
    }
    if (stage === 'after the switch') {
      for (const p of [NEXT, 'all_time']) await cutover.switchBoard(p);
      await log('bea', `${LIVE}-03`, workout([BENCH, 100, 5]));
    }

    await require('./helpers/world').prepareStandardApproval();
    // ── The recovery: the guarded release of the previous curve ──
    const inventory = recover('cutover_leaderboard_formula.js', '--inventory');
    assert.match(inventory, /State: not-started/, 'its own formula is not approved yet');
    assert.match(inventory, /before the formula guard: REFUSED/);
    // Only deployed so far: its functions publish nothing.
    const held = JSON.stringify([...(await entriesOf(LIVE))]);
    act('log', 'bea', `${LIVE}-04`, JSON.stringify(workout([BENCH, 101, 5])));
    assert.equal(JSON.stringify([...(await entriesOf(LIVE))]), held, 'deploying it publishes nothing');

    recover('backfill_profile_showcase_v2.js', '--apply', '--force');
    // A candidate verifying its own rebuild (ROLLOUT.md step 6).
    recover('backfill_profile_showcase_v2.js', '--verify', '--candidate');
    recover('backfill_profile_showcase.js', '--apply', '--force');
    recover('backfill_profile_showcase.js', '--verify', '--candidate');
    assert.match(recover('cutover_leaderboard_formula.js'), /READY\. This was a dry run/);
    recover('cutover_leaderboard_formula.js', '--apply', '--periods', LIST);
    recover('cutover_leaderboard_formula.js', '--verify');
    recover('backfill_profile_monthly.js', '--verify');

    // Every live board is on the recovery formula, with all the training.
    for (const p of [LIVE, 'all_time']) {
      assert.deepEqual(await formulasOn(p), [RECOVERY], p);
      assert.equal(await pointerOf(p), RECOVERY, p);
      assert.deepEqual([...(await entriesOf(p)).keys()].sort(), ['amy', 'bea'], `${p}: cat is still hidden`);
    }
    assert.equal(await total(LIVE, 'bea'), await dayTotal('bea', LIVE));
    for (const day of stage === 'after the switch' ? ['01', '02', '03', '04'] : ['01', '02', '04']) {
      const score = (await lb.daysCol('bea').doc(`${LIVE}-${day}`).get()).data();
      assert.ok(score.totalPointsUnits > 0, day);
      assert.equal(score.formulaVersion, RECOVERY, day);
    }
    // 90 kg for 5 is 101.25 kg on the previous curve. GoodLift gives less.
    const bench = (await lb.daysCol('bea').doc(`${LIVE}-01`).get()).data().categories.horizontalPress;
    assert.equal(bench.e1rm, 101.25);

    // The completed month is exactly the saved copy, except that cat has left.
    const after = archiveScript('--compare', '--file', file);
    assert.equal(after.code, 0, after.out);
    assert.match(after.out, new RegExp(`${CLOSED}: unchanged \\(1 removed for privacy\\)`));
    assert.deepEqual([...(await entriesOf(CLOSED)).keys()].sort(), ['amy', 'bea']);
    assert.deepEqual(await formulasOn(CLOSED), [OLD]);

    // Even cat's original result comes back, if she returns on this release.
    assert.equal(act('visible', 'cat', 'true'), 'rebuild');
    assert.equal(archiveScript('--compare', '--file', file).code, 0);
    assert.equal(await awards(CLOSED), won);
    const restored = await completedMonth();
    for (const all of [closed, restored]) delete all[`leaderboardMedals/${CLOSED}`];
    assert.deepEqual(restored, closed, 'entries, age scores, silver and the board');
    assert.deepEqual((await proof.get()).data(), { fingerprint: 'abc', mediaId: 'm1' });

    // An instance of the abandoned release is still running. Whether or not it
    // was ever approved, it writes nothing, and hands the training over.
    const now = JSON.stringify(await dump());
    const scores = async () => JSON.stringify(
      (await lb.daysCol('bea').get()).docs.map((d) => [d.id, d.get('formulaVersion')]));
    const days = await scores();
    const failure = await log('bea', `${LIVE}-05`, workout([BENCH, 180, 5])).then(() => null, (err) => err);
    assert.equal(failure && failure.superseded, true, `${failure && failure.stack}`);
    assert.equal(NEW() === RECOVERY, false);
    assert.equal(JSON.stringify(await dump()), now);
    assert.equal(await scores(), days, 'not even a private score');
    await showcase.handOverIfSuperseded('bea', failure);
    assert.equal(act('worker', 'bea'), 'done');
    const late = (await lb.daysCol('bea').doc(`${LIVE}-05`).get()).data();
    assert.equal(late.formulaVersion, RECOVERY);
    assert.equal(await total(LIVE, 'bea'), await dayTotal('bea', LIVE), 'it counts on the live board');
    assert.equal(archiveScript('--compare', '--file', file).code, 0, 'and changed no closed month');
  });
}

// Other specs share this emulator. An approval or an old board left behind would
// rightly make the guard hold theirs.
test.after(() => reset());

// ── Finding and repairing damage ────────────────────────────────────────────

test('a changed month is found and repaired, without bringing anyone back', async () => {
  await reset();
  for (const [i, uid] of ['amy', 'bea', 'cat', 'dan', 'eve', 'fay'].entries()) await athlete(uid, 110 - i * 5);
  await makeOld([LIVE, 'all_time', CLOSED]);
  await ageFs.ageEntryRef(CLOSED, 'amy').set({ uid: 'amy', adjustedTotalUnits: 777 });
  await ageFs.ageBoardRef(CLOSED).set({ silverUids: ['amy', 'cat'] });
  // Left behind by an account deleted long ago, on an even earlier formula.
  await lb.entryRef(CLOSED, 'old').set({ uid: 'old', totalPointsUnits: 3, formulaVersion: 'lb1' });
  // Already hidden when the copy is made. Eve comes back later. Fay does not.
  for (const uid of ['eve', 'fay']) await setVisible(uid, false);
  const file = newFile();
  const captured = await captureLegacyCopy(file);
  assert.equal(captured.code, 0, captured.out);
  const sha = /SHA-256: ([0-9a-f]{64})/.exec(captured.out)[1];
  assert.equal(archiveScript('--capture', '--file', file).code, 2, 'never replaces a file');

  // Ordinary privacy changes are not damage.
  await setVisible('eve', true);
  await setVisible('cat', false);
  const dan = (await db().collection('users').doc('dan').get()).data();
  await db().collection('users').doc('dan').delete();
  await db().collection('users_public').doc('dan').delete();
  await lb.handleVisibilityWrite('dan', dan, null, Date.now());
  const fine = archiveScript('--compare', '--file', file);
  assert.equal(fine.code, 0, fine.out);
  assert.match(fine.out, /unchanged \(2 removed for privacy, 1 opted back in\)/);
  const right = await completedMonth();
  assert.deepEqual([...(await entriesOf(CLOSED)).keys()].sort(), ['amy', 'bea', 'eve', 'old']);
  const live = JSON.stringify([...(await entriesOf(LIVE)), ...(await entriesOf('all_time'))]);

  // What functions from before the guard could do.
  await lb.entryRef(CLOSED, 'amy').update({ totalPointsUnits: 1 });
  await lb.entryRef(CLOSED, 'bea').delete();
  await lb.entryRef(CLOSED, 'cat').set({ uid: 'cat', totalPointsUnits: 9, formulaVersion: OLD });
  await lb.entryRef(CLOSED, 'zed').set({ uid: 'zed', totalPointsUnits: 9, formulaVersion: OLD });
  await ageFs.ageEntryRef(CLOSED, 'amy').update({ adjustedTotalUnits: 1 });
  await ageFs.ageBoardRef(CLOSED).set({ silverUids: ['cat'] });
  await medalsFs.refreshMedals(CLOSED);
  await lb.periodRef(CLOSED).update({ [guard.BOARD_FORMULA_FIELD]: 'lb9' });
  await lb.entryRef('2025-02', 'zed').set({ uid: 'zed', totalPointsUnits: 9, formulaVersion: OLD });
  const damaged = JSON.stringify(await dump());

  const found = archiveScript('--compare', '--file', file);
  assert.equal(found.code, 1);
  for (const what of [
    /2025-02: 1 DIFFERENCE/, /entry has changed/, /entry is missing/, /entry should not be there/,
    /age entry has changed/, /silver has changed/, /medals have changed/, /formula marker has changed/,
  ]) assert.match(found.out, what);
  assert.doesNotMatch(found.out, /\b(amy|bea|cat|dan|eve|fay|zed)\b/);

  // Nothing is written without the right month and the approved file.
  assert.match(archiveScript('--restore', '--file', file).out, /dry run and changed nothing/);
  const artifact = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).trim();
  const apply = (...args) => runScript('leaderboard_archive.js',
    ['--restore', '--file', file, '--apply', '--artifact', artifact, ...args], path.join(__dirname, 'helpers', 'guard_release.js'));
  assert.equal(apply('--periods', CLOSED).code, 2);
  const wrong = apply('--periods', CLOSED, '--sha256', '0'.repeat(64));
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /REFUSED\. Nothing was changed: this is not the approved file/);
  const liveMonth = apply('--periods', LIVE, '--sha256', sha);
  assert.equal(liveMonth.code, 1);
  assert.match(liveMonth.out, /is not a closed month/);
  assert.match(apply('--periods', '2025-02', '--sha256', sha).out, /2025-02: REFUSED.*not in this file/);
  assert.equal(JSON.stringify(await dump()), damaged);
  await lb.entryRef('2025-02', 'zed').delete();

  // CR05.b: "old" belongs to an account that was already gone when the copy
  // was made. Nobody can tell whether it was deleted, so the repair waits for
  // a decision, and never restores it.
  assert.match(found.out, /DECIDE: 1 entry belongs to accounts that were already gone/);
  const undecided = apply('--periods', CLOSED, '--sha256', sha);
  assert.equal(undecided.code, 1, undecided.out);
  assert.match(undecided.out, /someone has to decide \(--orphans remove\)/);
  const repaired = apply('--periods', CLOSED, '--sha256', sha, '--orphans', 'remove');
  assert.equal(repaired.code, 0, repaired.out);
  assert.match(repaired.out, /RESTORED/);
  const now = await completedMonth();
  const medals = `leaderboardMedals/${CLOSED}`;
  assert.deepEqual(now[medals].categories, right[medals].categories);
  for (const all of [now, right]) delete all[medals];
  delete right[`leaderboards/${CLOSED}/entries/old`];
  assert.deepEqual(now, right, 'cat and dan stay gone, zed was never there, and the orphan was removed');
  assert.equal(
    JSON.stringify([...(await entriesOf(LIVE)), ...(await entriesOf('all_time'))]), live,
    'live boards are never touched',
  );
  assert.match(apply('--periods', CLOSED, '--sha256', sha).out, /Nothing to restore/);
  assert.equal((await medalsFs.refreshMedals(CLOSED)).path, 'unchanged', 'the medal trigger agrees');
});

test('repairing a month never races past someone opting out', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await makeOld([LIVE, 'all_time', CLOSED]);
  await approveAll();
  const baseline = baselines.parse(baselines.serialize(await baselines.capture()));
  for (let round = 0; round < 3; round += 1) {
    await db().collection('users').doc('amy').update({ leaderboardVisible: true });
    await lb.entryRef(CLOSED, 'amy').delete();
    await Promise.all([
      baselines.restoreMonth(baseline, CLOSED).catch((err) => {
        if (!/ABORTED|lock timeout|closed/i.test(err.message)) throw err;
      }),
      setVisible('amy', false),
    ]);
    assert.equal((await entriesOf(CLOSED)).has('amy'), false, `round ${round}`);
    await archive.savedRef('amy').delete();
  }
});

test('medals that cannot be worked out again are never guessed', async () => {
  await reset();
  await athlete('amy', 100);
  await athlete('bea', 90);
  await makeOld([LIVE, 'all_time', CLOSED]);
  // Awarded under a rule this code no longer has.
  const medals = (await medalsFs.medalsRef(CLOSED).get()).data();
  await medalsFs.medalsRef(CLOSED).update({
    categories: { ...medals.categories, horizontalPress: medals.categories.horizontalPress.slice(1) },
  });
  const file = newFile();
  const captured = await captureLegacyCopy(file);
  assert.match(captured.out, /NOTE: these medals cannot be worked out again/);
  assert.equal(archiveScript('--compare', '--file', file).code, 0, 'unchanged is still unchanged');

  await approveAll();
  const baseline = baselines.parse(fs.readFileSync(file, 'utf8'));
  await setVisible('amy', false);
  await lb.entryRef(CLOSED, 'bea').update({ totalPointsUnits: 1 });
  const [result] = (await baselines.compare(baseline)).filter((r) => r.periodKey === CLOSED);
  assert.equal(result.unsure, true);
  await assert.rejects(() => baselines.restoreMonth(baseline, CLOSED), /someone has to decide/);
});

test('the archive script refuses a file inside the repository, and unsafe options', () => {
  const ok = ['--file', path.join(dir, 'a.json')];
  assert.equal(parseArgs(['--capture', ...ok]).mode, 'capture');
  for (const bad of [
    [],
    ['--capture'],
    ['--capture', '--compare', ...ok],
    ['--capture', '--file', path.join(__dirname, 'a.json')],
    ['--capture', '--file', path.join(__dirname, '..', '..', 'a.json')],
    ['--capture', '--apply', ...ok],
    ['--restore', '--periods', CLOSED, ...ok],
    ['--restore', '--apply', ...ok],
    ['--restore', '--apply', '--periods', CLOSED, ...ok],
    ['--restore', '--apply', '--periods', 'all_time', '--sha256', 'x', ...ok],
    ['--restore', '--apply', '--periods', `${CLOSED}_male`, '--sha256', 'x', ...ok],
    ['--force', ...ok],
  ]) {
    assert.throws(() => parseArgs(bad), undefined, bad.join(' '));
  }
  assert.ok(PROJECT !== 'goodlift-us-storage');
});
