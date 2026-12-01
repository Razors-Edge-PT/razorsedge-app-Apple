'use strict';

// Publishing the website and app snapshots, against the Firestore emulator. A
// slow publisher must never put back an older ranking, an old formula or
// someone who has left, and verification must check what is really stored.
//
// Three different things can go wrong, and one never proves another:
//   1. SOURCE READS: everything is read at one moment. This emulator cannot
//      show that, because its read-only transactions can mix versions, even
//      with no app code (docs/e1rm/MANAGED_REHEARSAL.md).
//   2. ATOMIC OUTPUT: every output of one publish is written in one commit. See
//      "Atomic output" below. Ten WRONG snapshots can also share one commit.
//   3. CORRECT RESULTS: what is stored is right for the board. assertRight()
//      and the exact-content tests check that.
//
//   npm run test:emulator

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BENCH, SQUAT, CLOSED, LIVE, NEXT, OLD, NEW, PROJECT,
  admin, db, lb, ageFs, medalsFs, cutover,
  reset, approveAll, retrying, workout, log, athlete, setVisible,
  entriesOf, formulasOn, makeOld, runScript,
} = require('./helpers/world');
const { publicTraces, traceCount } = require('../scripts/seed_leaderboard_visibility');

assert.notEqual(PROJECT, 'goodlift-us-storage');
const LIST = `${LIVE},${NEXT},all_time`;
const NO_TRACES = { entries: [], ageEntries: [], silver: [], medals: [], sexBoards: [], websiteRows: [] };
const run = (...args) => runScript('cutover_leaderboard_formula.js', args);

/** Every live entry, without the time it was last written. */
async function scores() {
  const all = [...(await entriesOf(LIVE)), ...(await entriesOf('all_time'))];
  return JSON.stringify(all.map(([uid, { updatedAt, ...entry }]) => [uid, entry]));
}

/** What the entry-write triggers do in production. */
async function settleTriggers() {
  for (const p of [LIVE, 'all_time']) {
    for (const uid of (await entriesOf(p)).keys()) await ageFs.recomputeAthleteBoard(uid, p);
    await medalsFs.refreshMedals(p);
  }
}

async function team() {
  await reset();
  for (const [uid, kg, sex] of [['amy', 100, 'F'], ['bea', 90, 'F'], ['cat', 110, 'M']]) {
    await athlete(uid, kg, { sex });
  }
  await settleTriggers();
}

/** Starts a publisher that stops after its read. finish() lets it commit. */
async function pausedPublisher(periodKey) {
  let release;
  let reached;
  const released = new Promise((r) => { release = r; });
  const paused = new Promise((r) => { reached = r; });
  const result = retrying(() => ageFs.publishBoard(periodKey, Date.now(), {
    beforeCommit: async (attempt) => {
      if (attempt > 1) return;
      reached();
      await released;
    },
  }));
  await paused;
  return { finish: () => { release(); return result; } };
}

/** The 10 documents one board publishes. */
function snapshotRefs(p) {
  const refs = [];
  for (const sex of ['', '_male', '_female']) {
    for (const view of ['', '_age']) refs.push(ageFs.publicRef(`${p}${view}${sex}`));
    if (!sex) continue;
    for (const col of ['leaderboards', 'leaderboardsAge']) refs.push(db().collection(col).doc(`${p}${sex}`));
  }
  return refs;
}
const stored = async (p) =>
  Object.fromEntries((await db().getAll(...snapshotRefs(p))).map((s) => [s.ref.path, s.data()]));

// ── Atomic output ───────────────────────────────────────────────────────────

/** All ten variants, written out, so that leaving one out cannot go unseen. */
const variantPaths = (p) => [
  `leaderboardPublic/${p}`, `leaderboardPublic/${p}_age`,
  `leaderboardPublic/${p}_male`, `leaderboardPublic/${p}_age_male`,
  `leaderboardPublic/${p}_female`, `leaderboardPublic/${p}_age_female`,
  `leaderboards/${p}_male`, `leaderboardsAge/${p}_male`,
  `leaderboards/${p}_female`, `leaderboardsAge/${p}_female`,
];
/** Written in the same commit: the board's counts, and the publish record. */
const markerPaths = (p) => [`leaderboardsAge/${p}`, ageFs.publicationRef(p).path];
const outputPaths = (p) => [...variantPaths(p), ...markerPaths(p)];

/** Every output as it is stored now: its version, and when it was committed. */
async function outputsOf(p) {
  const snaps = await db().getAll(...outputPaths(p).map((path) => db().doc(path)));
  return snaps.map((s, i) => ({
    path: s.ref.path,
    version: i < variantPaths(p).length && s.exists ? s.get('generatedAt') || 'none' : null,
    committed: s.exists ? `${s.updateTime.seconds}.${s.updateTime.nanoseconds}` : null,
  }));
}

/**
 * Fails unless [outputs] came from ONE publish: every output is there, all ten
 * variants have the version [expected] (when given, or else the same one), and
 * everything was committed at one time.
 */
function assertOnePublish(p, outputs, expected) {
  assert.deepEqual(outputs.map((o) => o.path), outputPaths(p));
  assert.deepEqual(outputs.filter((o) => !o.committed).map((o) => o.path), [], 'missing');
  const versions = new Set(outputs.slice(0, variantPaths(p).length).map((o) => o.version));
  assert.equal(versions.size, 1, `more than one version: ${[...versions]}`);
  assert.ok(!versions.has('none'), 'a variant has no version');
  if (expected) assert.deepEqual([...versions], [expected]);
  assert.equal(new Set(outputs.map((o) => o.committed)).size, 1, 'more than one commit');
}

/**
 * While [body] runs, only one write transaction runs at a time. After each one
 * that writes a variant or publish record, every output is read before any
 * other can start. So a split is seen however short it is.
 *
 * For a control, [change] alters what one commit writes. It is given the list
 * of writes, [{ ref, args }], and returns the ones to leave out. If [later] is
 * true, those are written in a second commit straight after. It must only be
 * used with transactions that do nothing but set(), as publishing does.
 *
 * Returns what was seen, in order: [{ period, outputs }].
 */
async function watchCommits(body, { change, later } = {}) {
  const firestore = db();
  const { runTransaction } = firestore;
  const seen = [];
  let last = Promise.resolve();
  const look = async (writes) => {
    const touched = new Set(writes.map((w) => w.ref.path));
    for (const p of [LIVE, 'all_time']) {
      if ([...variantPaths(p), ageFs.publicationRef(p).path].some((path) => touched.has(path))) {
        seen.push({ period: p, outputs: await outputsOf(p) });
      }
    }
  };
  const commit = async (fn, options) => {
    let writes;
    let left;
    const result = await runTransaction.call(firestore, async (tx) => {
      writes = []; // again for each attempt
      const watched = new Proxy(tx, {
        get(target, name) {
          const value = target[name];
          if (name !== 'set') return typeof value === 'function' ? value.bind(target) : value;
          return (ref, ...args) => {
            writes.push({ ref, args });
            // Held back only for a control. Otherwise the order must not change.
            if (!change) target.set(ref, ...args);
            return watched;
          };
        },
      });
      const out = await fn(watched);
      left = change ? change(writes) : [];
      if (change) for (const w of writes) if (!left.includes(w)) tx.set(w.ref, ...w.args);
      return out;
    }, options);
    await look(writes);
    if (later && left.length) {
      await runTransaction.call(firestore, async (tx) => {
        for (const w of left) tx.set(w.ref, ...w.args);
      });
      await look(left);
    }
    return result;
  };
  firestore.runTransaction = (fn, options) => {
    if (options && options.readOnly) return runTransaction.call(firestore, fn, options);
    const run = last.then(() => commit(fn, options));
    last = run.catch(() => {});
    return run;
  };
  try {
    await body();
  } finally {
    await last;
    firestore.runTransaction = runTransaction;
  }
  return seen;
}

/** A version no other publish can have. It always changes every variant. */
let versions = 0;
function newVersion() {
  versions += 1;
  const ms = Date.now() + 1000 * versions;
  return { ms, text: new Date(ms).toISOString() };
}
const websiteRows = async (key) => (await ageFs.publicRef(key).get()).data().entries.map((e) => e.username);

async function assertRight(message) {
  assert.deepEqual(await cutover.checkLive(), [], message);
}

// Other specs share this emulator. An approval or an old board left behind would
// rightly make the guard hold theirs.
test.after(() => reset());

// ── Slow publishers ─────────────────────────────────────────────────────────

test('a slow publisher never puts back an older ranking, and every copy agrees', async () => {
  await team();
  await ageFs.publishAll();
  await assertRight('a normal publish');
  assert.deepEqual(await websiteRows(LIVE), ['amy', 'bea', 'cat']);
  assert.deepEqual(await websiteRows(`${LIVE}_female`), ['amy', 'bea']);

  for (const p of [LIVE, 'all_time']) {
    const slow = await pausedPublisher(p);
    await log('bea', `${LIVE}-02`, workout([BENCH, 140 + (p === LIVE ? 0 : 60), 5], [SQUAT, 260, 5]));
    await settleTriggers();
    assert.equal((await ageFs.publishBoard(p)).outcome, 'published');
    const newer = await stored(p);
    assert.equal((await slow.finish()).outcome, 'superseded', p);
    assert.deepEqual(await stored(p), newer, `${p}: the newer ranking stays`);
    assert.deepEqual(await websiteRows(p), ['bea', 'amy', 'cat']);
    assert.deepEqual(newer[`leaderboards/${p}_female`].entries.map((e) => e.uid), ['bea', 'amy']);
  }
  // The second loop also trained in the month, so only that board is behind.
  assert.ok((await cutover.checkLive()).every((x) => x.periodKey === LIVE));
  await ageFs.publishAll();
  await assertRight();
});

test('a slow publisher never brings back someone who has left', async () => {
  for (const alreadyRepublished of [true, false]) {
    await team();
    await ageFs.publishAll();
    const slow = await pausedPublisher(LIVE);
    const before = (await db().collection('users').doc('cat').get()).data();
    await db().collection('users').doc('cat').update({ leaderboardVisible: false });
    if (alreadyRepublished) {
      await lb.handleVisibilityWrite('cat', before, { ...before, leaderboardVisible: false }, Date.now());
    }
    const result = await slow.finish();
    if (alreadyRepublished) {
      assert.equal(result.outcome, 'superseded');
      assert.equal(traceCount(await publicTraces(db(), 'cat')), 0, 'no public copy names them');
      await assertRight();
    } else {
      // Only their choice is saved so far. Even their old entry is not shown.
      assert.deepEqual([result.outcome, result.attempts], ['published', 2]);
      assert.equal((await entriesOf(LIVE)).has('cat'), true);
    }
    assert.deepEqual(await websiteRows(LIVE), ['amy', 'bea']);
    assert.deepEqual(await websiteRows(`${LIVE}_age`), ['amy', 'bea']);
    assert.deepEqual((await stored(LIVE))[`leaderboards/${LIVE}_male`].entries, []);
    assert.deepEqual((await stored(LIVE))[`leaderboardsAge/${LIVE}_male`].entries, []);
  }
});

test('a slow publisher never puts back the old formula', async () => {
  for (const republished of [true, false]) {
    await team();
    await makeOld([LIVE, 'all_time']);
    await approveAll();
    await settleTriggers();
    await ageFs.publishAll();
    const oldTotals = (await ageFs.publicRef(LIVE).get()).data().entries.map((e) => e.totalPointsUnits);

    const slow = await pausedPublisher(LIVE);
    await cutover.switchBoard(LIVE);
    if (republished) await ageFs.publishBoard(LIVE);
    const result = await slow.finish();
    assert.equal(result.outcome, republished ? 'superseded' : 'published');
    if (!republished) assert.equal(result.attempts, 2, 'it read the board again');

    const now = (await ageFs.publicRef(LIVE).get()).data().entries.map((e) => e.totalPointsUnits);
    assert.notDeepEqual(now, oldTotals);
    assert.deepEqual(await ageFs.checkPublished(LIVE), []);
    assert.equal((await ageFs.publicationRef(LIVE).get()).get('entryFormulaVersion'), NEW());
  }
});

test('medals or silver that change after the read are never published out of date', async () => {
  const changes = {
    medals: () => medalsFs.medalsRef(LIVE).update({ 'categories.horizontalPress': [] }),
    silver: () => ageFs.ageBoardRef(LIVE).set({ silverUids: ['amy'] }, { merge: true }),
  };
  for (const [name, change] of Object.entries(changes)) {
    await team();
    const slow = await pausedPublisher(LIVE);
    await change();
    const result = await slow.finish();
    assert.deepEqual([result.outcome, result.attempts], ['published', 2], name);
    assert.deepEqual(await ageFs.checkPublished(LIVE), [], name);
    const amy = (await ageFs.publicRef(LIVE).get()).data().entries.find((e) => e.username === 'amy');
    if (name === 'silver') assert.equal(amy.silverEligible, true);
    else assert.ok(!amy.medals.some((m) => m.categoryKey === 'horizontalPress'));
  }
});

test('a board that never stops changing fails loudly, and publishes nothing', async () => {
  await team();
  await ageFs.publishBoard(LIVE);
  const before = await stored(LIVE);
  let n = 0;
  await assert.rejects(() => ageFs.publishBoard(LIVE, Date.now(), {
    beforeCommit: () => {
      n += 1;
      return ageFs.ageBoardRef(LIVE).set({ silverUids: [`u${n}`] }, { merge: true });
    },
  }), /kept changing while it was being published/);
  assert.deepEqual(await stored(LIVE), before);
});

test('if one board cannot be published, the other still is, and a retry finishes', async () => {
  for (const broken of [LIVE, 'all_time']) {
    await team();
    await ageFs.publishAll();
    const other = broken === LIVE ? 'all_time' : LIVE;
    const before = (await db().collection('users').doc('cat').get()).data();
    const after = { ...before, leaderboardVisible: false };
    await db().collection('users').doc('cat').update({ leaderboardVisible: false });
    await lb.withdrawUser('cat', Date.now(), { skipPublish: true });
    await assert.rejects(() => ageFs.publishAll(Date.now(), {
      beforeCommit: (attempt, p) => {
        if (p === broken) throw new Error('no connection');
      },
    }), new RegExp(`publish failed for ${broken}: no connection$`));
    assert.ok((await websiteRows(broken)).includes('cat'), 'this one is still to do');
    assert.ok(!(await websiteRows(other)).includes('cat'), `${other} was published anyway`);

    // The trigger's retry is the same event again.
    await lb.handleVisibilityWrite('cat', before, after, Date.now());
    assert.deepEqual(await publicTraces(db(), 'cat'), NO_TRACES);
    await assertRight();
  }
});

test('a damaged publication record never stops later publishes', async () => {
  await team();
  for (const readTime of ['yesterday', 5, null, { seconds: 9e12, nanoseconds: 0 }]) {
    await ageFs.publicationRef(LIVE).set({ periodKey: LIVE, readTime });
    assert.equal((await ageFs.publishBoard(LIVE)).outcome, 'published', JSON.stringify(readTime));
  }
});

test('publishers, training and people leaving at once always end up right', async () => {
  await team();
  await ageFs.publishAll();
  assert.deepEqual(snapshotRefs(LIVE).map((r) => r.path).sort(), variantPaths(LIVE).sort());
  const published = [];
  const seen = await watchCommits(() => Promise.all([
    ...[0, 1, 2, 3].map(async (i) => {
      for (let round = 0; round < 3; round += 1) {
        await new Promise((r) => setTimeout(r, i * 30));
        const version = newVersion();
        const result = await retrying(() => ageFs.publishBoard(LIVE, version.ms));
        if (result.outcome === 'published') published.push(version.text);
        else assert.equal(result.outcome, 'superseded');
      }
    }),
    (async () => {
      await log('amy', `${LIVE}-02`, workout([BENCH, 150, 5]));
      await log('amy', `${LIVE}-03`, workout([SQUAT, 200, 5]));
    })(),
    setVisible('cat', false),
  ]));

  // Every publish that committed was seen whole, with its own version.
  assert.ok(published.length >= 1);
  for (const { period, outputs } of seen) assertOnePublish(period, outputs);
  const live = seen.filter((s) => s.period === LIVE).map((s) => s.outputs[0].version);
  assert.equal(new Set(live).size, live.length, 'each commit has its own version');
  assert.deepEqual(published.filter((v) => !live.includes(v)), []);
  assert.ok(seen.some((s) => s.period === 'all_time'), 'leaving publishes both boards');

  assert.deepEqual(await publicTraces(db(), 'cat'), NO_TRACES);
  await settleTriggers();
  await ageFs.publishAll();
  await assertRight();
});

test('each publish writes all ten variants, the counts and its record in one commit', async () => {
  await team();
  for (const p of [LIVE, 'all_time']) {
    for (let round = 0; round < 2; round += 1) {
      const version = newVersion();
      const seen = await watchCommits(async () => {
        assert.equal((await ageFs.publishBoard(p, version.ms)).outcome, 'published');
      });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].period, p);
      assertOnePublish(p, seen[0].outputs, version.text);
    }
  }
});

// Controls: the same checks must FAIL when the real publisher's writes are
// split or incomplete.

test('control: two commits are always caught, even though the versions end up the same', async () => {
  for (const firstPublish of [true, false]) {
    for (const half of [0, 1]) {
      await team();
      if (!firstPublish) assert.equal((await ageFs.publishBoard(LIVE, newVersion().ms)).outcome, 'published');
      const version = newVersion();
      const seen = await watchCommits(async () => {
        assert.equal((await ageFs.publishBoard(LIVE, version.ms)).outcome, 'published');
      }, {
        later: true,
        change: (writes) => writes.filter((w) =>
          variantPaths(LIVE).indexOf(w.ref.path) >= 0
          && Math.floor(variantPaths(LIVE).indexOf(w.ref.path) / 5) === half),
      });
      assert.equal(seen.length, 2, 'it was looked at after each commit');
      // Between the two commits, some variants are missing or older.
      assert.throws(() => assertOnePublish(LIVE, seen[0].outputs),
        firstPublish ? /missing/ : /more than one version/);
      // After both, every version is the same. Only the commit times differ.
      assert.deepEqual([...new Set(seen[1].outputs.slice(0, 10).map((o) => o.version))], [version.text]);
      assert.throws(() => assertOnePublish(LIVE, seen[1].outputs, version.text), /more than one commit/);
    }
  }
});

test('control: leaving out any one output is always caught', async () => {
  for (const firstPublish of [true, false]) {
    for (const path of outputPaths(LIVE)) {
      await reset();
      await athlete('amy', 100, { sex: 'F' });
      if (firstPublish) await db().doc(path).delete();
      else assert.equal((await ageFs.publishBoard(LIVE, newVersion().ms)).outcome, 'published');
      const version = newVersion();
      const seen = await watchCommits(async () => {
        assert.equal((await ageFs.publishBoard(LIVE, version.ms)).outcome, 'published');
      }, { change: (writes) => writes.filter((w) => w.ref.path === path) });
      assert.equal(seen.length, 1, path);
      assert.throws(() => assertOnePublish(LIVE, seen[0].outputs, version.text),
        firstPublish ? /missing/ : /more than one (version|commit)/, path);
    }
  }
});

test('leaving also clears the leftover snapshots of completed months, and nothing else', async () => {
  await team();
  // The last snapshots of a month that is now over.
  await ageFs.publishBoard(CLOSED);
  await ageFs.publishBoard('2026-07');
  const other = await stored('2026-07');
  assert.ok((await publicTraces(db(), 'cat')).sexBoards.some((path) => path.includes(CLOSED)));
  const bea = JSON.stringify((await entriesOf(CLOSED)).get('bea'));

  await setVisible('cat', false);
  assert.equal(traceCount(await publicTraces(db(), 'cat')), 0);
  for (const doc of Object.values(await stored(CLOSED))) assert.equal(doc, undefined);
  assert.deepEqual(await stored('2026-07'), other, 'a month they were not in is left alone');
  assert.equal(JSON.stringify((await entriesOf(CLOSED)).get('bea')), bea, 'the results are untouched');
  await assertRight('the live boards were republished');
});

// ── Verification ────────────────────────────────────────────────────────────

test('every way a stored snapshot or count can be wrong is named', async () => {
  await team();
  assert.ok((await ageFs.checkPublished(LIVE)).some((p) => /never been published/.test(p)));
  await ageFs.publishAll();
  await assertRight();

  for (const ref of snapshotRefs(LIVE)) {
    const good = (await ref.get()).data();
    const cases = [
      [() => ref.delete(), /is missing$/],
      [() => ref.update({ entries: [...good.entries].reverse().concat({ uid: 'x' }) }), /does not match the board$/],
      [() => ref.update({ generatedAt: '2020-01-01T00:00:00.000Z' }), /too old to be served$/],
      [() => ref.update({ generatedAt: 'not a date' }), /too old to be served$/],
    ];
    for (const [breakIt, expected] of cases) {
      await breakIt();
      const found = await ageFs.checkPublished(LIVE);
      assert.equal(found.length, 1, `${ref.path}: ${found}`);
      assert.match(found[0], expected);
      assert.ok(found[0].includes(ref.id), `it names ${ref.id}: ${found[0]}`);
      await ref.set(good);
    }
  }

  for (const counts of [{ rankedCount: 999 }, { incompleteCount: 999 }, { rankedCount: 999, incompleteCount: 999 }]) {
    await ageFs.ageBoardRef(LIVE).update(counts);
    assert.equal((await ageFs.checkPublished(LIVE)).length, Object.keys(counts).length, JSON.stringify(counts));
    const plan = await cutover.previewBoard(LIVE);
    assert.equal(cutover.isSettled(plan), false, 'the board check finds it too');
    assert.deepEqual([plan.changed, plan.ageChanged], [[], []]);
    await ageFs.publishBoard(LIVE);
    assert.deepEqual(await ageFs.checkPublished(LIVE), []);
    assert.equal(cutover.isSettled(await cutover.previewBoard(LIVE)), true);
  }

  await ageFs.publicationRef(LIVE).update({ entryFormulaVersion: OLD });
  assert.deepEqual(await ageFs.checkPublished(LIVE), ['was last published before its formula changed']);
});

test('an empty live board must publish empty snapshots and zero counts', async () => {
  await reset();
  await ageFs.publishAll();
  await assertRight();
  await ageFs.ageBoardRef(LIVE).update({ rankedCount: 1 });
  assert.deepEqual(await ageFs.checkPublished(LIVE), ['rankedCount is 1, but the board has 0']);
});

test('a run stopped after any step is never called clean, and finishing it changes no score twice', async () => {
  const steps = [
    () => cutover.switchBoard(LIVE),
    async () => { for (const p of [NEXT, 'all_time']) await cutover.switchBoard(p); },
    () => cutover.settleBoard(LIVE),
    async () => { for (const p of [NEXT, 'all_time']) await cutover.settleBoard(p); },
    () => ageFs.publishBoard(LIVE), // it stopped between the two boards
  ];
  const left = [
    ['switch 2', 'settle', 'publish'],
    ['settle', 'publish'],
    ['settle', 'publish'],
    ['publish'],
    ['publish'],
  ];
  for (let done = 1; done <= steps.length; done += 1) {
    await team();
    await makeOld([LIVE, 'all_time', CLOSED]);
    await settleTriggers();
    await ageFs.publishAll();
    await approveAll();
    for (const step of steps.slice(0, done)) await step();

    const verify = run('--verify');
    assert.equal(verify.code, 1, `after step ${done}: ${verify.out}`);
    assert.match(verify.out, /Verification: NOT CLEAN/);
    for (const step of left[done - 1]) assert.ok(verify.out.includes(`still to do: ${step}`), `${done}: ${step}`);
    if (!left[done - 1].includes('switch 2')) assert.doesNotMatch(verify.out, /still to do: switch/);
    assert.match(verify.out, /Published snapshots: NOT RIGHT/);

    const finished = run('--apply');
    assert.equal(finished.code, 0, finished.out);
    assert.match(finished.out, /Verification: CLEAN/);
    const result = await scores();
    const again = run('--apply');
    assert.equal(again.code, 0, again.out);
    assert.ok((await scores()) === result, 'a second run changes no score');
    assert.equal(run('--verify').code, 0);
    assert.deepEqual(await formulasOn(CLOSED), [OLD]);
  }

  // Later damage is caught as well, and --apply puts it right.
  const one = ageFs.publicRef('all_time_age_female');
  for (const breakIt of [
    () => one.delete(),
    () => one.update({ entries: [] }),
    () => ageFs.ageBoardRef('all_time').update({ incompleteCount: 7 }),
  ]) {
    await breakIt();
    const before = await scores();
    const bad = run('--verify');
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /all_time: (website all_time_age_female|incompleteCount)/);
    assert.equal(run('--apply').code, 0);
    assert.equal(run('--verify').code, 0);
    assert.ok((await scores()) === before);
  }
});

test('settling and publishing are refused until the boards have switched', async () => {
  await team();
  await makeOld([LIVE, 'all_time', CLOSED]);
  const { LEADERBOARD_FORMULA_VERSION: mine } = require('../leaderboard/reducer');
  const refusedWith = (fn, message) => assert.rejects(fn, { refused: true, message });
  await refusedWith(() => cutover.settleBoard(LIVE), `${mine} is not approved`);
  await refusedWith(() => cutover.publishLive(), `${mine} is not approved`);
  const { approval } = await approveAll();
  await refusedWith(() => cutover.settleBoard(LIVE), `${LIVE} has not been switched`);
  await cutover.switchBoard(LIVE);
  await cutover.settleBoard(LIVE);
  const next = approval.periods.find((p) => p !== LIVE);
  await refusedWith(() => cutover.publishLive(), `${next} has not been switched`);
  assert.equal(run('--apply', '--periods', LIST).code, 0);
  assert.ok(admin.apps.length);
});
