'use strict';

// Batch C: the OLD → P → G transition with the actual releases, each in its
// own process from its own commit (helpers/releases.js). Set GOODLIFT_P_REF
// and GOODLIFT_G_REF to the commits being verified; without them P is a
// development stand-in, and every test says so in its output.
//
//   * P's full official outputs are 1.7.61's (CR04.b, artifacts)
//   * no release scores or writes privately without positive authority (CR01.a)
//   * delayed deliveries across OLD→P and P→G (CR04.a)
//   * 1.7.61 can change a closed month while P is being deployed. A copy made
//     before P, and compared after the drain, catches it, and the named
//     repair puts it back with privacy changes kept (CR04.b)
//   * no older coach function puts its formula back (CR04.c)
//   * going back to P before approval; never after
//
//   npm run test:emulator   (needs the full git history)

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BENCH, SQUAT, OLD, CLOSED, LIVE, NEXT, NEW, admin, db, guard, cutover,
  reset, approveAll, entriesOf, formulasOn, publicMonth, awards,
} = require('./helpers/world');
const baselines = require('../leaderboard/archive_baseline');
const cov = require('../coach/coverage');
const { exactArtifacts, REFS, removeReleases, runAs, scriptAs } = require('./helpers/releases');

const P_FORMULA = 'lb2-agg2-re4-e1rm1';

test.before(() => {
  // eslint-disable-next-line no-console
  console.log(exactArtifacts()
    ? `EXACT ARTIFACTS: P ${REFS.P}, G ${REFS.G}, OLD ${REFS.OLD}`
    : 'DEVELOPMENT STAND-IN for P and G. Set GOODLIFT_P_REF and GOODLIFT_G_REF to verify the artifacts');
});
test.after(async () => {
  removeReleases();
  await reset();
});

const sets = (...rows) => JSON.stringify({
  exercises: rows.map(([exerciseId, weight, reps]) => ({ exerciseId, name: 'x', sets: [{ weight, reps }] })),
});

/** One workout, then its worker and all-time update, each by [release]. */
function train(release, uid, dateKey, json) {
  const r = runAs(release, 'workout', uid, dateKey, json);
  runAs(release, 'worker', uid);
  runAs(release, 'all-time', uid);
  return r;
}

/**
 * Step 3 of ROLLOUT.md: the authority is bootstrapped, from P, before P is
 * deployed. The reviewed P (dd0a9b45) predates this command and read a
 * missing authority as generation 0, so for it this does nothing.
 */
async function bootstrap() {
  const r = scriptAs('P', 'cutover_leaderboard_formula.js', ['--bootstrap', '--apply']);
  if (/Unknown option: --bootstrap/.test(r.out)) return false;
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /CREATED the legacy authority|Already bootstrapped/);
  return true;
}

/** Production before any of this: 1.7.61 alone, with no authority document. */
async function legacyWorld(release, { closed = false } = {}) {
  await reset();
  await db().recursiveDelete(db().collection('leaderboardActivation'));
  await db().recursiveDelete(db().collection('leaderboards'));
  await db().recursiveDelete(db().collection('leaderboardsAge'));
  await db().recursiveDelete(db().collection('leaderboardMedals'));
  if (release === 'P') await bootstrap();
  for (const [uid, kg, sex] of [['amy', 100, 'F'], ['bea', 90, 'M'], ['cat', 80, 'M']]) {
    await db().doc(`users/${uid}`).set({ sex, dob: '1960-05-01' });
    await db().doc(`users_public/${uid}`).set({ username: uid });
    runAs(release, 'weight', uid, '2024-01-01', 90);
    // 1.7.61 still scores a month that is over. P never does, so the
    // comparison uses live months only.
    if (closed) train(release, uid, `${CLOSED}-05`, sets([BENCH, kg, 5], [SQUAT, kg + 50, 5]));
    train(release, uid, `${LIVE}-01`, sets([BENCH, kg, 8], [SQUAT, kg + 20, 26]));
    train(release, uid, `${LIVE}-02`, sets([BENCH, kg + 5, 1]));
    train(release, uid, `${NEXT}-03`, sets([SQUAT, kg + 60, 3]));
  }
  for (const p of [...(closed ? [CLOSED] : []), LIVE, NEXT, 'all_time']) runAs(release, 'medals', p);
  // A withdrawal and a return, in the live month.
  runAs(release, 'visible', 'cat', false);
  runAs(release, 'visible', 'cat', true);
  runAs(release, 'worker', 'cat');
  runAs(release, 'all-time', 'cat');
  runAs(release, 'medals', LIVE);
}

/** Everything official, and every private score, without write stamps. */
async function outputs() {
  const STAMPS = new Set(['updatedAt', 'updatedAtMs', 'countsUpdatedAt', 'generatedAt', 'createdAt',
    'openedAt', 'builtAtMs', 'sourceMs', 'revision', 'requestedAtMs', 'closedAt']);
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v instanceof admin.firestore.Timestamp) return 'time';
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).filter(([k]) => !STAMPS.has(k)).sort()
      .map(([k, x]) => [k, strip(x)]));
  };
  const out = {};
  const add = async (q) => {
    for (const d of (await q.get()).docs) out[d.ref.path] = strip(d.data());
  };
  for (const c of ['leaderboards', 'leaderboardsAge', 'leaderboardMedals', 'users_showcase',
    'users_showcase_monthly']) await add(db().collection(c));
  await add(db().collectionGroup('entries'));
  for (const uid of ['amy', 'bea', 'cat']) {
    await add(db().collection(`users/${uid}/rePointDays`));
    await add(db().collection(`users/${uid}/showcaseDays`));
    await add(db().collection(`users/${uid}/showcase/v2/days`));
  }
  return out;
}

test('P gives exactly the full official outputs of 1.7.61, and only its own stamps differ', async () => {
  await legacyWorld('OLD');
  const old = await outputs();
  await legacyWorld('P');
  const p = await outputs();
  const differ = Object.keys({ ...old, ...p }).sort()
    .filter((k) => JSON.stringify(old[k]) !== JSON.stringify(p[k]));
  assert.ok(Object.keys(old).length > 60, `representative: ${Object.keys(old).length} documents`);
  assert.deepEqual(differ, [], 'every board, age entry, award, day score, profile and private day is the same');
  assert.deepEqual(await formulasOn(LIVE), [P_FORMULA]);
});

test('CR01.a: with the authority lost, the actual P and G score and write nothing', async () => {
  await legacyWorld('P');
  const approval = await approveAll();
  // The authority is lost; the approval of G survives. A new month appears.
  await guard.authorityRef().delete();
  await db().doc(`leaderboards/${NEXT}`).set({ periodKey: NEXT, kind: 'month', status: 'open' });
  const before = JSON.stringify(await outputs());
  await db().doc('users/amy/workouts/' + `${NEXT}-03`).set(JSON.parse(sets([BENCH, 140, 3])));
  await db().doc('profileRebuildJobs/amy').set({ status: 'queued', mode: 'full', phase: 'days', step: 5, generation: 3 });
  const job = (await db().doc('profileRebuildJobs/amy').get()).data();
  for (const release of ['P', 'G']) {
    const r = runAs(release, 'deliver', 'amy', `${NEXT}-03`, 'null', sets([BENCH, 140, 3]), new Date().toISOString());
    assert.equal(r.ok, false, `${release}: the event fails, to be retried`);
    assert.equal(r.indeterminate, true, release);
    assert.deepEqual(runAs(release, 'worker', 'amy'), { indeterminate: true }, `${release}: the queued step`);
  }
  assert.equal(JSON.stringify(await outputs()), before, 'no official or private score moved');
  assert.deepEqual((await db().doc('profileRebuildJobs/amy').get()).data(), job, 'the job did not advance');
  assert.equal(approval.approval.generation, 1);
});

test('CR04.a: late and repeated deliveries across OLD→P and P→G never put back older training', async () => {
  await legacyWorld('OLD');
  await bootstrap();
  const day = `${LIVE}-09`;
  const ref = db().doc(`users/amy/workouts/${day}`);
  const A = sets([BENCH, 80, 5]);
  const B = sets([BENCH, 120, 5]);
  await ref.set(JSON.parse(A));
  await ref.set(JSON.parse(B));
  const at = new Date().toISOString();
  // P handles B. A delayed A then reaches P twice: nothing changes.
  for (const [release, before, after] of [['P', A, B], ['P', 'null', A], ['P', 'null', A]]) {
    assert.equal(runAs(release, 'deliver', 'amy', day, before, after, at).ok, true);
  }
  runAs('P', 'worker', 'amy');
  const bench = async () => (await db().doc(`users/amy/showcase/v2/days/horizontalPress__bench__${day}`).get())
    .get('bestE1rm.weight');
  assert.equal(await bench(), 120);
  // G arrives. A delayed A, and the deletion followed by a late A: deleted holds.
  for (const release of ['G', 'P']) {
    assert.equal(runAs(release, 'deliver', 'amy', day, 'null', A, at).ok, true);
    assert.equal(await bench(), 120, release);
  }
  await ref.delete();
  for (const release of ['G', 'P', 'G']) {
    runAs(release, 'deliver', 'amy', day, B, 'null', at);
    runAs(release, 'deliver', 'amy', day, 'null', A, at);
    assert.equal(await bench(), undefined, `${release}: deleted stays deleted`);
  }
  // 1.7.61 still uses the event's copy: a straggler can put A back. The drain
  // proof and the verify replay in ROLLOUT.md step 3 exist because of this.
  runAs('OLD', 'deliver', 'amy', day, 'null', A, at);
  assert.equal(await bench(), 80, 'the reason 1.7.61 must be drained, and the private data replayed');
  runAs('P', 'deliver', 'amy', day, A, 'null', at);
  assert.equal(await bench(), undefined, 'the next delivery to P puts it right');
});

test('CR04.b: a closed month changed by 1.7.61 while P deploys is caught by the copy made before P, and repaired', async () => {
  await legacyWorld('OLD', { closed: true });
  await bootstrap();
  // The protected copy is made BEFORE P is deployed (ROLLOUT.md step 3).
  const reference = baselines.parse(baselines.serialize(await baselines.capture()));
  const closed = await publicMonth(CLOSED);

  // P is part-way: P's visibility trigger, 1.7.61's workout trigger.
  train('OLD', 'amy', `${LIVE}-10`, sets([BENCH, 150, 3])); // eligible training
  train('OLD', 'bea', `${CLOSED}-20`, sets([BENCH, 200, 1])); // a backdate: 1.7.61 rescores the closed month
  runAs('P', 'visible', 'cat', false); // an opt-out, then a return
  runAs('P', 'visible', 'cat', true);
  assert.notDeepEqual(await publicMonth(CLOSED), closed, '1.7.61 changed a completed month');

  // P is fully deployed and the old code has drained. A copy made NOW would
  // bless the change. The copy from before P does not.
  const [cmp] = (await baselines.compare(reference)).filter((x) => x.periodKey === CLOSED);
  assert.ok(cmp.differences.length > 0, 'DIFFERENT: stop');
  assert.ok(cmp.differences.every((d) => d.uid === 'bea' || d.what === 'medals' || d.what === 'silver'),
    JSON.stringify(cmp.differences));
  // The named, hash-checked repair puts it back, from the release now active.
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'archive-repair-'));
  const file = require('node:path').join(dir, 'original.json');
  fs.writeFileSync(file, baselines.serialize(reference));
  let writes;
  try {
    assert.ok(runAs('G', 'repair', file, CLOSED).refused, 'candidate refuses');
    ({ writes } = runAs('P', 'repair', file, CLOSED));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
  assert.ok(writes > 0);
  assert.deepEqual(await publicMonth(CLOSED), closed, 'exactly as it was');
  const [again] = (await baselines.compare(reference)).filter((x) => x.periodKey === CLOSED);
  assert.deepEqual(again.differences, []);
  assert.ok((await entriesOf(LIVE)).has('amy'), 'the eligible training is kept');
  assert.ok((await entriesOf(CLOSED)).has('cat'), 'her return restored her result');
  // From now on, P protects the month: a backdate changes nothing.
  train('P', 'bea', `${CLOSED}-21`, sets([BENCH, 210, 1]));
  assert.deepEqual(await publicMonth(CLOSED), closed);
});

test('before approval, going back to P is safe: boards update on the old formula, and nothing closed moves', async () => {
  await legacyWorld('P');
  const closed = await publicMonth(CLOSED);
  // G is deployed (candidate): the boards hold.
  train('G', 'amy', `${LIVE}-11`, sets([BENCH, 160, 2]));
  const inv = cutover.recoveryState(await cutover.inventory());
  assert.equal(inv.state, 'not-started');
  // Back to P, with its authority still generation 0.
  train('P', 'amy', `${LIVE}-12`, sets([BENCH, 165, 2]));
  assert.deepEqual(await formulasOn(LIVE), [P_FORMULA]);
  assert.deepEqual(await publicMonth(CLOSED), closed);
  // After approval, P can never take the boards back: its workout trigger
  // hands the athlete over and changes no board.
  await approveAll();
  const boards = JSON.stringify([await publicMonth(LIVE), await publicMonth(NEXT), await publicMonth(CLOSED)]);
  const r = runAs('P', 'workout', 'amy', `${LIVE}-13`, sets([BENCH, 170, 2]));
  assert.equal(r.superseded, true);
  assert.equal(JSON.stringify([await publicMonth(LIVE), await publicMonth(NEXT), await publicMonth(CLOSED)]),
    boards, 'nothing on any board moved');
});

// ── Coach analytics (CR04.c) ────────────────────────────────────────────────

const COACH = 'coach_transition';
const TZ = 'Pacific/Auckland';
const TODAY = cov.localDateKey(new Date(), TZ);
const ago = (days) => cov.addDaysKey(TODAY, -days);
function checkpoints() {
  const out = [];
  for (let d = 1; out.length < 4; d += 1) {
    const key = cov.addDaysKey(TODAY, d);
    const weekday = new Date(`${key}T00:00:00Z`).getUTCDay();
    if (weekday === 1 || weekday === 4) out.push(key);
  }
  return out;
}
const coachSets = (...rows) => JSON.stringify({
  exercises: rows.map(([weight, reps]) => ({ exerciseId: BENCH, name: 'Lift', sets: [{ weight, reps }] })),
});
async function coachState() {
  const state = (await db().doc('coachAnalytics/sam').get()).data();
  const baseline = (await db().doc('coachAnalytics/sam/baselines/e1rm').get()).data() || null;
  const events = (await db().collection('coachAnalytics/sam/events').get()).docs.map((d) => [d.id, d.data()]);
  return { formula: state.e1rmFormulaVersion, status: state.bootstrapStatus, baseline, events };
}
const reportRef = (key) => db().doc(`coachCheckIns/${COACH}/reports/sam_${key}`);

test('CR04.c: no older coach function puts its formula back over GoodLift analytics', async () => {
  await reset();
  await db().doc(`coachAssignments/${COACH}`).set({ athletes: { sam: true } });
  await db().doc(`accountEntitlements/${COACH}`).set({ coach: { state: 'active' } });
  await db().doc('users/sam').set({ sex: 'M' });
  await db().doc('users_public/sam').set({ username: 'Sam' });
  await db().doc(`users/sam/weights/${TODAY}`).set({
    weight: 90, unit: 'kg', tod: 'am', timestamp: admin.firestore.Timestamp.fromMillis(Date.now() - 60 * 1000),
  });
  // 180 kg under 1.7.61's formula, 113.5 under GoodLift; then 130 x 1 today.
  await db().doc(`users/sam/workouts/${ago(20)}`).set(JSON.parse(coachSets([60, 25])));
  await db().doc(`users/sam/workouts/${TODAY}`).set(JSON.parse(coachSets([130, 1])));
  const [k1, k2, k3] = checkpoints();

  // Production: 1.7.61's analytics, on its formula.
  assert.equal(runAs('OLD', 'coach-register', COACH, 'sam').ok, true);
  assert.equal((await coachState()).formula, 1);
  // G's report rebuilds them on GoodLift and saves the PB provenance.
  assert.equal(runAs('G', 'coach-report', COACH, 'sam', k1).ok, true);
  const g = await coachState();
  assert.deepEqual([g.formula, g.status], [2, 'complete']);
  assert.ok(g.baseline, 'the provenance of every set recorded so far');

  // The deployment is part-way: P's coach functions are still reachable.
  // Registration, a delayed workout and a scheduled report change nothing.
  assert.equal(runAs('P', 'coach-register', COACH, 'sam').ok, true);
  const late = runAs('P', 'coach-workout', 'sam', TODAY, coachSets([130, 1]));
  assert.deepEqual([late.ok, late.newer], [false, true], 'its event fails, and reaches G when retried');
  const report = runAs('P', 'coach-report', COACH, 'sam', k2);
  assert.deepEqual([report.ok, report.newer], [false, true]);
  assert.equal((await reportRef(k2).get()).exists, false, 'P never writes a report');
  assert.deepEqual(await coachState(), g, 'formula, baseline and PB events stay GoodLift');

  // 1.7.61 itself would downgrade them: why it must be drained before G.
  assert.equal(runAs('OLD', 'coach-register', COACH, 'sam').ok, true);
  assert.equal((await coachState()).formula, 1, 'the negative control: 1.7.61 is not fenced');
  // G recovers forward, keeping the first provenance.
  assert.equal(runAs('G', 'coach-report', COACH, 'sam', k3).ok, true);
  const forward = await coachState();
  assert.equal(forward.formula, 2);
  assert.deepEqual(forward.baseline, g.baseline);

  // A real achievement later the same day is praised, by G.
  await db().doc(`users/sam/workouts/${TODAY}`).set(JSON.parse(coachSets([130, 1], [135, 1])));
  assert.equal(runAs('P', 'coach-workout', 'sam', TODAY, coachSets([130, 1], [135, 1])).newer, true);
  assert.equal(runAs('G', 'coach-workout', 'sam', TODAY, coachSets([130, 1], [135, 1])).ok, true);
  // The next checkpoint's report covers today: make it again, as the
  // scheduler would after a change.
  await reportRef(k1).delete();
  assert.equal(runAs('G', 'coach-report', COACH, 'sam', k1).ok, true);
  const praised = (await reportRef(k1).get()).data();
  const pbs = praised.events.filter((e) => e.type === 'e1rmPB');
  assert.ok(pbs.some((e) => e.e1rmKg === 135 && !e.formulaOnly), JSON.stringify(pbs));
  assert.match(praised.draftIfPrevCopied, /New E1RM PB of 135kg/);
  assert.ok(!praised.events.some((e) => e.formulaOnly), 'the 130 kg single is not praised');
  assert.equal((await coachState()).formula, 2);
});

// ── RAP-v1: the residual corrections, on the exact releases ─────────────────

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startAs, waitForFile } = require('./helpers/releases');
const G_FORMULA = 'lb2-agg2-re5-e1rm2';
const pauseDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'goodlift-pause-'));

test('CR01.a T1.3, the probe: generation 0 beside G\'s approval is not positive for P or G', async () => {
  await legacyWorld('P');
  await approveAll(); // G, generation 1, replacing the base formula
  // The authority is rolled back to a genuine-shaped generation 0.
  await guard.authorityRef().set(guard.baseAuthorityDoc());
  await db().doc(`leaderboards/${NEXT}`).set({ periodKey: NEXT, kind: 'month', status: 'open' });
  const before = JSON.stringify(await outputs());
  await db().doc('profileRebuildJobs/amy').set({ status: 'queued', mode: 'full', phase: 'days', step: 5, generation: 3 });
  const job = (await db().doc('profileRebuildJobs/amy').get()).data();
  for (const release of ['P', 'G']) {
    const r = runAs(release, 'deliver', 'amy', `${NEXT}-03`, 'null', sets([BENCH, 140, 3]), new Date().toISOString());
    assert.deepEqual([r.ok, r.indeterminate], [false, true], `${release}: no private score, no hand-over`);
    assert.deepEqual(runAs(release, 'worker', 'amy'), { indeterminate: true }, `${release}: no job progress`);
  }
  assert.equal(JSON.stringify(await outputs()), before, 'no entry, marker, board or private score moved');
  assert.deepEqual((await db().doc('profileRebuildJobs/amy').get()).data(), job);
  // Privacy still works.
  runAs('P', 'visible', 'cat', false);
  assert.equal((await entriesOf(LIVE)).has('cat'), false);
});

test('CR01.a T1.9: a hand-over paused while the authority becomes unknown changes nothing, then happens once', async () => {
  await legacyWorld('P');
  await approveAll(); // P is now superseded
  await db().doc('profileRebuildJobs/amy').set({ status: 'done', mode: 'full', step: 9, generation: 4 });
  const job = (await db().doc('profileRebuildJobs/amy').get()).data();
  const dir = pauseDir();
  const run = startAs('P', 'workout-handover-paused', 'amy', `${LIVE}-04`, sets([BENCH, 150, 3]), dir);
  await waitForFile(path.join(dir, 'failed'));
  await guard.authorityRef().set(guard.baseAuthorityDoc()); // unknown now
  fs.writeFileSync(path.join(dir, 'go'), '');
  const r = await run.done;
  assert.deepEqual(r, { superseded: true, handover: 'refused', indeterminate: true });
  assert.deepEqual((await db().doc('profileRebuildJobs/amy').get()).data(), job, 'the job is byte-identical');
  // The authority is restored from the verified chain, with the operator's
  // approval of the exact result. The event's retry then hands over, once.
  const restored = scriptAs('G', 'cutover_leaderboard_formula.js',
    ['--restore-authority', '--expect', `${G_FORMULA}@1`, '--apply']);
  assert.equal(restored.code, 0, restored.out);
  const retry = runAs('P', 'workout', 'amy', `${LIVE}-04`, sets([BENCH, 150, 3]));
  assert.equal(retry.superseded, true);
  const after = (await db().doc('profileRebuildJobs/amy').get()).data();
  assert.equal(after.generation, job.generation + 1, 'exactly one restart');
  assert.deepEqual(after.reasons, ['superseded']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CR01.a T1.10: a candidate preparing private data stops writing once the authority is damaged', async () => {
  await legacyWorld('P');
  const ok = runAs('G', 'workout', 'amy', `${LIVE}-05`, sets([BENCH, 120, 3]));
  assert.ok(!ok.indeterminate && !ok.superseded, 'a candidate prepares private data');
  const days = async (d) => (await db().collection('users/amy/showcase/v2/days').where('dateKey', '==', d).get()).size;
  assert.ok(await days(`${LIVE}-05`) > 0);
  await guard.authorityRef().update({ generation: 'damaged' });
  const r = runAs('G', 'workout', 'amy', `${LIVE}-06`, sets([BENCH, 125, 3]));
  assert.equal(r.indeterminate, true);
  assert.equal(await days(`${LIVE}-06`), 0, 'no further private write');
});

test('CR05.b T3.1: after an account is deleted, G\'s late refreshes never put it back anywhere', async () => {
  await reset(); // G active
  for (const [uid, kg] of [['amy', 160], ['bea', 90], ['cat', 80]]) {
    await db().doc(`users/${uid}`).set(uid === 'bea' ? { sex: 'F' } : { sex: 'M', leaderboardVisible: true });
    await db().doc(`users_public/${uid}`).set({ username: uid });
    runAs('G', 'weight', uid, '2024-01-01', 90);
    train('G', uid, `${LIVE}-02`, sets([BENCH, kg, 3]));
  }
  for (const p of [LIVE, 'all_time']) runAs('G', 'medals', p);
  assert.ok((await entriesOf('all_time')).has('amy'));
  // The account is deleted and its deletion has run. Its public profile and
  // showcase survive (CR05.b).
  await db().doc('users/amy').delete();
  await require('../leaderboard/firestore_store').withdrawUser('amy', Date.now(), { deleted: true });
  for (let i = 0; i < 2; i += 1) {
    runAs('G', 'all-time', 'amy');
    runAs('G', 'deliver', 'amy', `${LIVE}-02`, 'null', sets([BENCH, 160, 3]), new Date().toISOString());
    runAs('G', 'worker', 'amy');
    for (const p of [LIVE, 'all_time']) runAs('G', 'medals', p);
  }
  const ageFs = require('../leaderboard/age_firestore');
  for (const p of [LIVE, 'all_time']) {
    assert.equal((await entriesOf(p)).has('amy'), false, `${p}: no raw entry (Friends reads it)`);
    assert.equal((await ageFs.ageEntryRef(p, 'amy').get()).exists, false, `${p}: no age entry`);
    assert.ok(!JSON.stringify((await db().doc(`leaderboardMedals/${p}`).get()).data() || {}).includes('"amy"'), `${p}: no award`);
  }
  await ageFs.publishAll(Date.now());
  const published = (await db().collection('leaderboardPublic').get()).docs.map((d) => JSON.stringify(d.data()));
  const appBoards = await Promise.all(['_male', '_female'].map(async (s) => JSON.stringify(
    [(await db().doc(`leaderboards/${LIVE}${s}`).get()).data(), (await db().doc(`leaderboardsAge/${LIVE}${s}`).get()).data()])));
  assert.ok(published.length >= 6, 'the website snapshots');
  assert.ok(![...published, ...appBoards].some((t) => t.includes('"amy"')), 'nowhere in the published snapshots');
  // Controls: an account without the field is shown; a genuine return is.
  assert.ok((await entriesOf('all_time')).has('bea'));
  runAs('G', 'visible', 'cat', false);
  runAs('G', 'visible', 'cat', true);
  runAs('G', 'worker', 'cat');
  runAs('G', 'all-time', 'cat');
  assert.ok((await entriesOf('all_time')).has('cat'), 'an opt-back-in is shown again');
});

test('CR04.b/replay: on a P installation, verify from P is clean, from G it refuses, and P repairs a stale 1.7.61 delivery', async () => {
  await legacyWorld('P');
  const fromP = scriptAs('P', 'backfill_profile_showcase_v2.js', ['--verify']);
  assert.equal(fromP.code, 0, fromP.out);
  const fromG = scriptAs('G', 'backfill_profile_showcase_v2.js', ['--verify']);
  assert.equal(fromG.code, 1, fromG.out);
  assert.match(fromG.out, new RegExp(`REFUSED\\. Nothing was checked: ${G_FORMULA} is not the active formula: ${P_FORMULA}`));
  const v1FromG = scriptAs('G', 'backfill_profile_showcase.js', ['--verify']);
  assert.match(v1FromG.out, /REFUSED\. Nothing was checked/);
  // A stale 1.7.61 delivery: the event's copy of an older version.
  runAs('OLD', 'deliver', 'amy', `${LIVE}-02`, 'null', sets([BENCH, 60, 1]), new Date().toISOString());
  const stale = scriptAs('P', 'backfill_profile_showcase_v2.js', ['--verify']);
  assert.equal(stale.code, 1, 'detected');
  const repaired = scriptAs('P', 'backfill_profile_showcase_v2.js', ['--uid', 'amy', '--apply', '--force']);
  assert.equal(repaired.code, 0, repaired.out);
  assert.equal(scriptAs('P', 'backfill_profile_showcase_v2.js', ['--verify']).code, 0, 'P\'s replay restores P\'s result');
});

test('CR04.c T4.4/T4.5: exact P composes a draft, G rebuilds, P resumes: P never creates it; a report P made first stays', async () => {
  await reset();
  await db().doc(`coachAssignments/${COACH}`).set({ athletes: { sam: true } });
  await db().doc(`accountEntitlements/${COACH}`).set({ coach: { state: 'active' } });
  await db().doc('users/sam').set({ sex: 'M' });
  await db().doc('users_public/sam').set({ username: 'Sam' });
  await db().doc(`users/sam/workouts/${ago(20)}`).set(JSON.parse(coachSets([60, 25])));
  await db().doc(`users/sam/workouts/${TODAY}`).set(JSON.parse(coachSets([130, 1])));
  const [k1, k2] = checkpoints();
  assert.equal(runAs('P', 'coach-register', COACH, 'sam').ok, true);
  // T4.5, the control: P creates its report before G claims. It stays.
  assert.equal(runAs('P', 'coach-report', COACH, 'sam', k1).ok, true);
  const first = (await reportRef(k1).get()).data();
  // T4.4: P composes, then waits while G rebuilds the analytics.
  const dir = pauseDir();
  const run = startAs('P', 'coach-report-paused', COACH, 'sam', k2, dir);
  await waitForFile(path.join(dir, 'composed'));
  assert.equal(runAs('G', 'coach-register', COACH, 'sam').ok, true);
  const g = await coachState();
  assert.deepEqual([g.formula, g.status], [2, 'complete']);
  fs.writeFileSync(path.join(dir, 'go'), '');
  const p = await run.done;
  assert.deepEqual([p.ok, p.newer], [false, true], 'P\'s create is refused, and retried by the scheduler');
  assert.equal((await reportRef(k2).get()).exists, false);
  assert.equal(runAs('G', 'coach-report', COACH, 'sam', k2).ok, true);
  const report = (await reportRef(k2).get()).data();
  assert.equal(report.e1rmFormulaVersion, 2, 'G\'s draft');
  assert.ok(!report.events.some((e) => e.type === 'e1rmPB' && !e.formulaOnly && e.e1rmKg === 130),
    'a PB only the formula change created is not praised');
  assert.deepEqual((await reportRef(k1).get()).data(), first, 'the earlier report P made is left alone');
  // A genuine later achievement is praised, by G. k2's window [k2 - 7, k2)
  // always covers today (k3's never does: it starts at k1). Make it again, as
  // the scheduler would after a change.
  await db().doc(`users/sam/workouts/${TODAY}`).set(JSON.parse(coachSets([130, 1], [135, 1])));
  assert.equal(runAs('G', 'coach-workout', 'sam', TODAY, coachSets([130, 1], [135, 1])).ok, true);
  await reportRef(k2).delete();
  assert.equal(runAs('G', 'coach-report', COACH, 'sam', k2).ok, true);
  const later = (await reportRef(k2).get()).data();
  const pbs = later.events.filter((e) => e.type === 'e1rmPB');
  assert.ok(pbs.some((e) => e.e1rmKg === 135 && !e.formulaOnly), JSON.stringify(pbs));
  assert.ok(!pbs.some((e) => e.e1rmKg === 130 && !e.formulaOnly), 'the 130 kg single is still not praised');
  assert.deepEqual((await reportRef(k1).get()).data(), first, 'the earlier report P made is still left alone');
  fs.rmSync(dir, { recursive: true, force: true });
});
