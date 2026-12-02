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
  const { writes } = await baselines.restoreMonth(reference, CLOSED);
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
