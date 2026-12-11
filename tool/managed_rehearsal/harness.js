'use strict';

// The managed Firestore rehearsal (docs/e1rm/MANAGED_REHEARSAL.md): every step
// runs the exact accepted G code against synthetic worlds and judges it with
// the independent expectations in worlds.js. run.js builds the context and
// enforces the plan, project, caps and evidence. Nothing here chooses a
// project or touches production.

const assert = require('node:assert/strict');
const util = require('node:util');
const { performance } = require('node:perf_hooks');
const worlds = require('./worlds');

const ALL_TIME = 'all_time';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flip = (tag) => (tag === 'A' ? 'B' : 'A');
const stamp = (ts) => `${ts.seconds}.${String(ts.nanoseconds).padStart(9, '0')}`;
const before = (a, b) => (a.seconds !== b.seconds ? a.seconds < b.seconds : a.nanoseconds < b.nanoseconds);
const boards = (ctx) => [ctx.plan.monthBoard, ALL_TIME];

/**
 * A publish time no other publish has. Firestore keeps a document's update
 * time when a write leaves it unchanged, so two publishes of one state in the
 * same millisecond would otherwise look like more than one commit.
 */
function version(ctx) {
  ctx.lastVersion = Math.max(Date.now(), (ctx.lastVersion || 0) + 1);
  return ctx.lastVersion;
}

/** One shared lock: write transactions and state switches, while watched. */
function lock() {
  let last = Promise.resolve();
  return (fn) => {
    const run = last.then(fn);
    last = run.catch(() => {});
    return run;
  };
}

// ── States ──────────────────────────────────────────────────────────────────

/** Replaces every input of [periods] with state [tag] in ONE commit. */
async function switchTo(ctx, tag, periods) {
  const changes = new Map();
  for (const p of periods) for (const [path, data] of worlds.inputs(tag, p)) changes.set(path, data);
  const write = () => worlds.put(ctx.db, changes);
  const results = await (ctx.exclusive ? ctx.exclusive(write) : write());
  const at = results[0].writeTime;
  ctx.switches.push({ tag, periods, at });
  ctx.state = tag;
  return at;
}

/** The state that was current at [readTime], from the switch history. */
function tagAt(ctx, p, readTime) {
  let tag = null;
  for (const s of ctx.switches) {
    if (s.periods.includes(p) && !before(readTime, s.at)) tag = s.tag;
  }
  return tag;
}

/** Which state a source read describes: 'A', 'B', or null for a mixture. */
function classify(src, p) {
  try {
    return worlds.matchSource(src, p);
  } catch (err) {
    if (/Mixed or unknown/.test(err.message)) return null;
    throw err;
  }
}

// ── Outputs ─────────────────────────────────────────────────────────────────

const variantPaths = (p) => [
  `leaderboardPublic/${p}`, `leaderboardPublic/${p}_age`,
  `leaderboardPublic/${p}_male`, `leaderboardPublic/${p}_age_male`,
  `leaderboardPublic/${p}_female`, `leaderboardPublic/${p}_age_female`,
  `leaderboards/${p}_male`, `leaderboardsAge/${p}_male`,
  `leaderboards/${p}_female`, `leaderboardsAge/${p}_female`,
];
const countsPath = (p) => `leaderboardsAge/${p}`;
const publicationPath = (p) => `leaderboardPublication/${p}`;
const outputPaths = (p) => [...variantPaths(p), countsPath(p), publicationPath(p)];

/** The twelve outputs of [p], read together. */
async function outputsOf(ctx, p) {
  const snaps = await ctx.db.getAll(...outputPaths(p).map((x) => ctx.db.doc(x)));
  return snaps.map((s) => ({ path: s.ref.path, exists: s.exists, data: s.exists ? s.data() : null,
    updated: s.exists ? stamp(s.updateTime) : null }));
}

/**
 * Everything wrong with [outputs] as ONE publish of oracle(tag, p, omit,
 * formula): all twelve present, one commit, one version, exact content.
 */
function judge(p, outputs, { tag, omit = [], formula = tag }) {
  const want = worlds.oracle(tag, p, omit, formula);
  const problems = [];
  for (const o of outputs) if (!o.exists) problems.push(`${o.path} is missing`);
  if (problems.length) return problems;
  if (new Set(outputs.map((o) => o.updated)).size !== 1) problems.push('more than one commit');
  const variants = outputs.slice(0, 10);
  if (new Set(variants.map((o) => o.data.generatedAt)).size !== 1) problems.push('more than one version');
  for (const o of variants) {
    const { generatedAt, ...rest } = o.data;
    if (!util.isDeepStrictEqual(rest, want.outputs[o.path])) problems.push(`${o.path} is not ${tag}`);
  }
  const counts = outputs[10].data;
  if (counts.rankedCount !== want.counts.rankedCount || counts.incompleteCount !== want.counts.incompleteCount) {
    problems.push(`${countsPath(p)} counts are not ${tag}`);
  }
  if (outputs[11].data.entryFormulaVersion !== formula) problems.push(`${publicationPath(p)} formula is not ${formula}`);
  return problems;
}

/** Content of the outputs that a reader can see (no times). */
function visible(outputs) {
  return outputs.map((o) => {
    if (!o.exists) return null;
    const { generatedAt, countsUpdatedAt, readTime, publishedAt, ...rest } = o.data;
    return rest;
  });
}

/** Usernames that any output shows. */
function namesIn(outputs) {
  const names = new Set();
  for (const o of outputs) for (const e of (o.data && o.data.entries) || []) names.add(e.username);
  return names;
}

/** While [body] runs, every publish commit is judged before any other write. */
async function watched(ctx, p, body, onPublish) {
  const db = ctx.db;
  const original = db.runTransaction;
  const exclusive = lock();
  const seen = [];
  db.runTransaction = (fn, options) => {
    if (options && options.readOnly) return original.call(db, fn, options);
    return exclusive(async () => {
      // The publication record this commit writes, from its own writes (the
      // last attempt's). Only the order of nothing changes: every set() passes.
      let wrote = null;
      const result = await original.call(db, (tx) => {
        wrote = null;
        const proxy = new Proxy(tx, {
          get(target, name) {
            const value = target[name];
            if (name !== 'set') return typeof value === 'function' ? value.bind(target) : value;
            return (ref, data, ...rest) => {
              if (ref.path === publicationPath(p)) wrote = data.readTime;
              target.set(ref, data, ...rest);
              return proxy;
            };
          },
        });
        return fn(proxy);
      }, options);
      if (wrote) {
        // Before any other write may run: all twelve outputs of THIS commit.
        let outputs;
        for (let i = 0; i < 20; i += 1) {
          outputs = await outputsOf(ctx, p);
          const record = outputs[11].data;
          if (record && record.readTime && stamp(record.readTime) === stamp(wrote)) break;
          outputs = null;
          await sleep(50);
        }
        seen.push(outputs ? onPublish(outputs) : (onPublish(null), false));
      }
      return result;
    });
  };
  ctx.exclusive = exclusive;
  try {
    await body();
  } finally {
    await exclusive(async () => {});
    db.runTransaction = original;
    ctx.exclusive = null;
  }
  return seen;
}

// ── 1. Controls that must fail ──────────────────────────────────────────────

/** A reader outside any transaction, in two calls, with a switch between. */
function splitReader(ctx, p) {
  let switched = false;
  return {
    get: async (q) => q.get(),
    getAll: async (...args) => {
      const out = await ctx.db.getAll(...args);
      if (!switched) {
        switched = true;
        await switchTo(ctx, flip(ctx.state), [p]);
      }
      return out;
    },
  };
}

async function controls(ctx) {
  const results = [];
  for (const p of boards(ctx)) {
    // 1. Non-transactional reads with a forced switch must mix A and B.
    await switchTo(ctx, 'A', [p]);
    const mixed = classify(await ctx.readBoardSources(splitReader(ctx, p), p), p);
    results.push({ board: p, control: 'reader outside a transaction', detected: mixed === null });

    // 2. A publisher that writes in two commits must be exposed by commit times.
    await switchTo(ctx, 'A', [p]);
    await ctx.ageFs.publishBoard(p, version(ctx));
    const split = await twoCommitPublish(ctx, p);
    results.push({ board: p, control: 'publisher in two commits',
      detected: split.between.length > 0 && split.after.includes('more than one commit') });

    // 3. One missing variant, and one wrong value, must be reported.
    await ctx.ageFs.publishBoard(p, version(ctx));
    const good = await outputsOf(ctx, p);
    assert.deepEqual(judge(p, good, { tag: 'A' }), [], `${p}: a clean publish must judge clean`);
    const victim = ctx.db.doc(variantPaths(p)[3]);
    const kept = good[3].data;
    await victim.delete();
    const missing = judge(p, await outputsOf(ctx, p), { tag: 'A' });
    const checkMissing = await ctx.ageFs.checkPublished(p);
    await victim.set({ ...kept, entries: kept.entries.slice().reverse().concat([{ rank: 99, username: 'X' }]) });
    const wrong = judge(p, await outputsOf(ctx, p), { tag: 'A' });
    const checkWrong = await ctx.ageFs.checkPublished(p);
    await victim.set(kept);
    results.push({ board: p, control: 'missing variant',
      detected: missing.length > 0 && checkMissing.some((x) => x.includes(victim.id)) });
    results.push({ board: p, control: 'wrong value',
      detected: wrong.length > 0 && checkWrong.some((x) => x.includes(victim.id)) });
  }
  return { pass: results.every((r) => r.detected), results };
}

/** Runs the real publisher, but splits its writes into two commits. */
async function twoCommitPublish(ctx, p) {
  const db = ctx.db;
  const original = db.runTransaction;
  const out = { between: [], after: [] };
  db.runTransaction = (fn, options) => {
    if (options && options.readOnly) return original.call(db, fn, options);
    return (async () => {
      let held = [];
      const result = await original.call(db, async (tx) => {
        held = [];
        const proxy = new Proxy(tx, {
          get(target, name) {
            const value = target[name];
            if (name !== 'set') return typeof value === 'function' ? value.bind(target) : value;
            return (ref, ...args) => {
              if (variantPaths(p).indexOf(ref.path) >= 5) held.push([ref, args]);
              else target.set(ref, ...args);
              return proxy;
            };
          },
        });
        return fn(proxy);
      }, options);
      out.between = judge(p, await outputsOf(ctx, p), { tag: 'A' });
      await original.call(db, async (tx) => { for (const [ref, args] of held) tx.set(ref, ...args); });
      out.after = judge(p, await outputsOf(ctx, p), { tag: 'A' });
      return result;
    })();
  };
  try {
    await ctx.ageFs.publishBoard(p, version(ctx));
  } finally {
    db.runTransaction = original;
  }
  return out;
}

// ── 2. Source reads ─────────────────────────────────────────────────────────

async function readOnce(ctx, p, tx) {
  return classify(await ctx.readBoardSources(tx, p), p);
}

/** Free-running switches while several readers read without stopping. */
async function sourceFree(ctx, p) {
  const n = ctx.plan.iterationsPerModePerBoard;
  await switchTo(ctx, 'A', [p]);
  const spans = [];
  const stats = { board: p, mode: 'free', iterations: 0, A: 0, B: 0, mixtures: 0, overlaps: 0, switches: 0, errors: [] };
  let done = false;
  const switcher = (async () => {
    while (!done) {
      const s0 = performance.now();
      await switchTo(ctx, flip(ctx.state), [p]);
      spans.push([s0, performance.now()]);
      stats.switches += 1;
      await sleep(ctx.plan.switchIntervalMs);
    }
  })();
  let next = 0;
  const reader = async () => {
    while (next < n) {
      next += 1;
      const t0 = performance.now();
      let tag;
      try {
        tag = await ctx.db.runTransaction((tx) => readOnce(ctx, p, tx), { readOnly: true });
      } catch (err) {
        if (/resource limit/.test(err.message)) throw err;
        stats.errors.push(String(err.code || err.message));
        if (stats.errors.length > ctx.plan.maxTransientErrors) throw err;
        next -= 1;
        continue;
      }
      const t1 = performance.now();
      stats.iterations += 1;
      if (tag === 'A') stats.A += 1; else if (tag === 'B') stats.B += 1; else stats.mixtures += 1;
      for (let i = spans.length - 1; i >= 0 && spans[i][1] >= t0; i -= 1) {
        if (spans[i][0] <= t1) { stats.overlaps += 1; break; }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: ctx.plan.readers }, reader));
  } finally {
    done = true;
    await switcher;
  }
  stats.pass = stats.mixtures === 0 && stats.overlaps > 0 && stats.iterations === n;
  if (stats.overlaps === 0) stats.note = 'no read overlapped a switch: this proved nothing, run it again';
  return stats;
}

/** A switch forced between reads, rotating through every read boundary. */
async function sourceForced(ctx, p) {
  const n = ctx.plan.iterationsPerModePerBoard;
  await switchTo(ctx, 'A', [p]);
  const stats = { board: p, mode: 'forced', iterations: 0, A: 0, B: 0, mixtures: 0, forced: 0,
    sameAsStart: 0, boundaries: {}, errors: [] };
  for (let i = 0; i < n; i += 1) {
    const hold = i % 6;
    const start = ctx.state;
    let reads = 0;
    let forced = false;
    let tag;
    try {
      tag = await ctx.db.runTransaction((tx) => {
        const held = new Proxy(tx, {
          get(target, name) {
            const value = target[name];
            if (name !== 'get' && name !== 'getAll') return typeof value === 'function' ? value.bind(target) : value;
            // Only a pause after the read: the queries themselves are unchanged.
            return async (...args) => {
              const result = await value.apply(target, args);
              if (reads++ === hold) {
                await switchTo(ctx, flip(ctx.state), [p]);
                forced = true;
              }
              return result;
            };
          },
        });
        reads = 0;
        forced = false;
        return readOnce(ctx, p, held);
      }, { readOnly: true });
    } catch (err) {
      if (/resource limit/.test(err.message)) throw err;
      stats.errors.push(String(err.code || err.message));
      if (stats.errors.length > ctx.plan.maxTransientErrors) throw err;
      i -= 1;
      continue;
    }
    stats.iterations += 1;
    if (tag === 'A') stats.A += 1; else if (tag === 'B') stats.B += 1; else stats.mixtures += 1;
    if (forced) {
      stats.forced += 1;
      stats.boundaries[hold] = (stats.boundaries[hold] || 0) + 1;
    }
    if (tag === start) stats.sameAsStart += 1;
  }
  stats.pass = stats.mixtures === 0 && stats.forced === n && stats.iterations === n;
  return stats;
}

async function sourceReads(ctx) {
  const results = [];
  for (const p of boards(ctx)) {
    results.push(await sourceFree(ctx, p));
    results.push(await sourceForced(ctx, p));
  }
  return { pass: results.every((r) => r.pass), results };
}

// ── 3. Publishing and checking ──────────────────────────────────────────────

/** Several publishers at once while the states switch; every commit judged. */
async function concurrentPublishers(ctx, p) {
  await switchTo(ctx, 'A', [p]);
  const stats = { board: p, published: 0, superseded: 0, gaveUp: 0, commits: 0, bad: [], switches: 0 };
  let lastRead = null;
  const seen = await watched(ctx, p, async () => {
    let done = false;
    const switcher = (async () => {
      while (!done) {
        await switchTo(ctx, flip(ctx.state), [p]);
        stats.switches += 1;
        await sleep(ctx.plan.switchIntervalMs);
      }
    })();
    try {
      await Promise.all(Array.from({ length: ctx.plan.publishers }, async (_, i) => {
        for (let round = 0; round < ctx.plan.publishRounds; round += 1) {
          await sleep(i * 7);
          try {
            const r = await ctx.ageFs.publishBoard(p, version(ctx));
            stats[r.outcome === 'published' ? 'published' : 'superseded'] += 1;
          } catch (err) {
            if (!/kept changing while it was being published/.test(err.message)) throw err;
            stats.gaveUp += 1;
          }
        }
      }));
    } finally {
      done = true;
      await switcher;
    }
  }, (outputs) => {
    stats.commits += 1;
    if (!outputs) {
      stats.bad.push({ problems: ['the committed publication never became readable'] });
      return false;
    }
    const readTime = outputs[11].data.readTime;
    const tag = tagAt(ctx, p, readTime);
    const problems = tag ? judge(p, outputs, { tag }) : ['no state at its read time'];
    if (lastRead && !before(lastRead, readTime)) problems.push('published an older read');
    lastRead = readTime;
    if (problems.length) {
      const near = ctx.switches.filter((s) => s.periods.includes(p)).slice(-3)
        .map((s) => ({ tag: s.tag, at: stamp(s.at) }));
      stats.bad.push({ tag, problems, readTime: stamp(readTime), at: readTime, near,
        updated: outputs.map((o) => o.updated), versions: outputs.slice(0, 10).map((o) => o.data && o.data.generatedAt),
        counts: outputs[10].data && [outputs[10].data.rankedCount, outputs[10].data.incompleteCount] });
    }
    return problems.length === 0;
  });
  // Diagnosis only, never a pass. Once nothing is writing, read the sources
  // again at each bad publish's own read time. A database whose read-only
  // transactions see one moment gives a pure state there; a pure state that
  // the publish did not show means that publish's own read was mixed.
  for (const b of stats.bad) {
    if (!b.at) continue;
    b.sourceAtReadTime = (await ctx.db.runTransaction((tx) => readOnce(ctx, p, tx),
      { readOnly: true, readTime: b.at })) || 'mixed';
    delete b.at;
  }
  stats.diagnosis = stats.bad.reduce((n, b) => {
    const k = b.sourceAtReadTime ? `source at read time ${b.sourceAtReadTime}, expected ${b.tag}` : 'no read time';
    n[k] = (n[k] || 0) + 1;
    return n;
  }, {});
  // Once switching stops, one more publish leaves nothing to report.
  const final = await ctx.ageFs.publishBoard(p, version(ctx));
  stats.finalOutcome = final.outcome;
  stats.finalCheck = await ctx.ageFs.checkPublished(p);
  stats.finalJudge = judge(p, await outputsOf(ctx, p), { tag: ctx.state });
  stats.pass = stats.bad.length === 0 && seen.length === stats.commits && stats.commits > 0 &&
    stats.finalCheck.length === 0 && stats.finalJudge.length === 0;
  return stats;
}

/** Starts a publisher that stops after its first read. */
async function heldPublisher(ctx, p) {
  let release;
  let reached;
  const released = new Promise((r) => { release = r; });
  const paused = new Promise((r) => { reached = r; });
  const result = ctx.ageFs.publishBoard(p, version(ctx), {
    beforeCommit: async (attempt) => {
      if (attempt > 1) return;
      reached();
      await released;
    },
  });
  await paused;
  return { finish: () => { release(); return result; } };
}

async function heldPublishers(ctx, p) {
  const x = worlds.uids[0]; // shown in A, on every A output
  const cases = [
    { name: 'state switched', change: () => switchTo(ctx, 'B', [p]), want: { tag: 'B' }, outcome: 'published' },
    { name: 'athlete withdrew', change: () => ctx.db.doc(`users/${x}`).update({ leaderboardVisible: false }),
      want: { tag: 'A', omit: [x] }, outcome: 'published', gone: x },
    { name: 'account deleted', change: () => ctx.db.doc(`users/${x}`).delete(),
      want: { tag: 'A', omit: [x] }, outcome: 'published', gone: x },
    { name: 'formula changed', change: () => ctx.db.doc(`leaderboards/${p}`).update({ entryFormulaVersion: 'A-next' }),
      want: { tag: 'A', formula: 'A-next' }, outcome: 'published' },
    { name: 'newer publish first', change: async () => { await switchTo(ctx, 'B', [p]); await ctx.ageFs.publishBoard(p, version(ctx)); },
      want: { tag: 'B' }, outcome: 'superseded' },
  ];
  const results = [];
  for (const c of cases) {
    await switchTo(ctx, 'A', [p]);
    await ctx.ageFs.publishBoard(p, version(ctx));
    const held = await heldPublisher(ctx, p);
    await c.change();
    const r = await held.finish();
    const outputs = await outputsOf(ctx, p);
    const problems = judge(p, outputs, c.want);
    if (r.outcome !== c.outcome) problems.push(`outcome ${r.outcome}, expected ${c.outcome}`);
    if (c.gone && [...namesIn(outputs)].some((n) => n.endsWith(`-public-${x.slice(-1)}`))) problems.push('a withdrawn athlete is shown');
    const check = await ctx.ageFs.checkPublished(p);
    if (check.length) problems.push(...check.map((s) => `check: ${s}`));
    results.push({ board: p, case: c.name, outcome: r.outcome, attempts: r.attempts, problems });
  }
  await switchTo(ctx, 'A', [p]);
  await ctx.ageFs.publishBoard(p, version(ctx));
  return results;
}

async function publishing(ctx) {
  const concurrent = [];
  const held = [];
  for (const p of boards(ctx)) {
    concurrent.push(await concurrentPublishers(ctx, p));
    held.push(...await heldPublishers(ctx, p));
  }
  return { pass: concurrent.every((r) => r.pass) && held.every((r) => r.problems.length === 0), concurrent, held };
}

// ── 4. Damage and recovery ──────────────────────────────────────────────────

async function damage(ctx) {
  const { FieldValue } = ctx.admin.firestore;
  const results = [];
  for (const p of boards(ctx)) {
    await switchTo(ctx, 'A', [p]);
    await ctx.ageFs.publishBoard(p, version(ctx));
    assert.deepEqual(await ctx.ageFs.checkPublished(p), [], `${p}: starts clean`);
    const good = await outputsOf(ctx, p);
    const restoreOutputs = async () => {
      for (const o of good) await ctx.db.doc(o.path).set(o.data);
    };
    const named = async (label, breakIt, pattern) => {
      await breakIt();
      const found = await ctx.ageFs.checkPublished(p);
      results.push({ board: p, damage: label, named: found.some((s) => pattern.test(s)), found: found.length });
      await restoreOutputs();
      await switchTo(ctx, 'A', [p]);
    };
    // Every output: damaged, then deleted.
    for (const [i, path] of variantPaths(p).entries()) {
      const id = path.split('/')[1];
      const doc = ctx.db.doc(path);
      const data = good[i].data;
      const damaged = data.entries.length ? data.entries.slice(1) : [{ rank: 1, username: 'X' }];
      await named(`${id} damaged`, () => doc.set({ ...data, entries: damaged }), new RegExp(`${id} does not match`));
      await named(`${id} deleted`, () => doc.delete(), new RegExp(`${id} is missing`));
    }
    const counts = ctx.db.doc(countsPath(p));
    await named('rankedCount damaged', () => counts.update({ rankedCount: 999 }), /^rankedCount is 999/);
    await named('incompleteCount damaged', () => counts.update({ incompleteCount: 999 }), /^incompleteCount is 999/);
    await named('counts deleted', () => counts.update({ rankedCount: FieldValue.delete(), incompleteCount: FieldValue.delete() }),
      /^rankedCount is undefined/);
    const record = ctx.db.doc(publicationPath(p));
    await named('publication record damaged', () => record.update({ entryFormulaVersion: 'old' }), /before its formula changed/);
    await named('publication record deleted', () => record.delete(), /never been published/);

    // Every kind of source: removed or damaged. Nothing may be called clean.
    const x = worlds.uids[0];
    const any = /./;
    const sources = [
      ['raw entry removed', () => ctx.db.doc(`leaderboards/${p}/entries/${x}`).delete()],
      ['raw entry damaged', () => ctx.db.doc(`leaderboards/${p}/entries/${x}`).update({ totalPointsUnits: 7 })],
      ['age entry removed', () => ctx.db.doc(`leaderboardsAge/${p}/entries/${worlds.uids[1]}`).delete()],
      ['age entry damaged', () => ctx.db.doc(`leaderboardsAge/${p}/entries/${worlds.uids[1]}`).update({ adjustedTotalUnits: 7 })],
      ['medals removed', () => ctx.db.doc(`leaderboardMedals/${p}`).delete()],
      ['medals damaged', () => ctx.db.doc(`leaderboardMedals/${p}`).set({ categories: { horizontalPress: [{ uid: x, place: 1 }] } })],
      ['silver changed', () => ctx.db.doc(`leaderboardsAge/${p}`).update({ silverUids: [worlds.uids[2]] })],
      ['visibility changed', () => ctx.db.doc(`users/${x}`).update({ leaderboardVisible: false })],
      ['account removed', () => ctx.db.doc(`users/${x}`).delete()],
      ['name changed', () => ctx.db.doc(`users_public/${x}`).set({ username: 'renamed' })],
      ['sex changed', () => ctx.db.doc(`users/${x}`).update({ sex: 'female' })],
      ['board formula changed', () => ctx.db.doc(`leaderboards/${p}`).update({ entryFormulaVersion: 'other' })],
    ];
    for (const [label, breakIt] of sources) await named(label, breakIt, any);

    // Recover, check, recover again: the second changes nothing visible.
    await ctx.db.doc(variantPaths(p)[0]).delete();
    await ctx.db.doc(variantPaths(p)[7]).delete();
    await counts.update({ rankedCount: 5 });
    const first = await ctx.ageFs.publishBoard(p, version(ctx));
    const afterFirst = await ctx.ageFs.checkPublished(p);
    const contentFirst = visible(await outputsOf(ctx, p));
    const second = await ctx.ageFs.publishBoard(p, version(ctx));
    const afterSecond = await ctx.ageFs.checkPublished(p);
    const contentSecond = visible(await outputsOf(ctx, p));
    const changedAgain = [second, ...second.groups].some((g) => g.changed || g.ageChanged);
    results.push({ board: p, damage: 'recover twice', named: first.outcome === 'published' &&
      afterFirst.length === 0 && afterSecond.length === 0 && !changedAgain &&
      util.isDeepStrictEqual(contentFirst, contentSecond) });
  }
  return { pass: results.every((r) => r.named), results };
}

// ── 5. Read times (R2, V03) ─────────────────────────────────────────────────

function microBefore(ctx, ts) {
  const { Timestamp } = ctx.admin.firestore;
  return ts.nanoseconds >= 1000 ? new Timestamp(ts.seconds, ts.nanoseconds - 1000)
    : new Timestamp(ts.seconds - 1, 1e9 - 1000 + ts.nanoseconds);
}

async function readTimes(ctx) {
  const { Timestamp, FieldPath } = ctx.admin.firestore;
  const col = ctx.db.collection('rehearsalReadTime');
  const ids = ['x', 'y', 'z'];
  await worlds.put(ctx.db, new Map([['rehearsalReadTime/x', { v: 1 }], ['rehearsalReadTime/y', { v: 1 }], ['rehearsalReadTime/z', null]]));
  const batch = ctx.db.batch();
  batch.set(col.doc('x'), { v: 2 });
  batch.delete(col.doc('y'));
  batch.create(col.doc('z'), { v: 1 });
  const [w] = await batch.commit();
  const W = w.writeTime;
  const at = (readTime) => ctx.db.runTransaction(async (tx) => {
    const docs = await tx.getAll(...ids.map((id) => col.doc(id)));
    const q = await tx.get(col.orderBy(FieldPath.documentId()));
    return { docs: docs.map((d) => (d.exists ? d.get('v') : null)), query: q.docs.map((d) => d.id) };
  }, { readOnly: true, readTime });
  const atCommit = await at(W);
  const justBefore = await at(microBefore(ctx, W));
  const result = {
    commitTime: stamp(W), microsecondPrecision: W.nanoseconds % 1000 === 0,
    atCommit, justBefore,
    atCommitRight: util.isDeepStrictEqual(atCommit, { docs: [2, null, 1], query: ['x', 'z'] }),
    justBeforeRight: util.isDeepStrictEqual(justBefore, { docs: [1, 1, null], query: ['x', 'y'] }),
  };
  // Inside the hour a read time is served; beyond it (no PITR) it is refused.
  const inside = Timestamp.fromMillis((Math.floor(Date.now() / 1000) - 50 * 60) * 1000);
  result.fiftyMinutes = await at(inside).then(() => 'served', (err) => `refused: ${err.code} ${err.message}`);
  const gone = Timestamp.fromMillis((Math.floor(Date.now() / 1000) - 65 * 60) * 1000);
  try {
    await at(gone);
    result.expired = { refused: false };
  } catch (err) {
    result.expired = { refused: true, code: err.code, message: String(err.message), closerSeesGone: ctx.closerX.isReadTimeGone(err) };
  }
  result.pass = result.atCommitRight && result.justBeforeRight && result.microsecondPrecision &&
    result.fiftyMinutes === 'served' && result.expired.refused && result.expired.closerSeesGone === true;
  return result;
}

// ── 6. Paging at one read time (closer capture timings) ─────────────────────

const BENCH = 'AmfUWbF1DH3I7qPAdh5k';

async function paging(ctx) {
  const n = ctx.plan.pagingAccounts;
  const month = ctx.plan.closedMonth;
  const { Timestamp } = ctx.admin.firestore;
  const uid = (i) => `syn-page-${String(i).padStart(5, '0')}`;
  const t0 = performance.now();
  let lastCommit = null;
  for (let i = 0; i < n; i += 130) {
    const changes = new Map();
    for (let j = i; j < Math.min(n, i + 130); j += 1) {
      changes.set(`users/${uid(j)}`, { sex: j % 2 ? 'M' : 'F', dob: '1990-01-01', leaderboardVisible: j % 7 !== 0 });
      changes.set(`users/${uid(j)}/workouts/${month}-15`, { exercises: [{ exerciseId: BENCH, name: 'x', sets: [{ weight: 60 + (j % 40), reps: 5 }] }] });
      changes.set(`users/${uid(j)}/weights/w-${month}`, { weight: 80, unit: 'kg', tod: 'am', timestamp: Timestamp.fromMillis(Date.parse(`${month}-01T00:00:00Z`)) });
    }
    lastCommit = (await worlds.put(ctx.db, changes))[0].writeTime;
  }
  const seeded = performance.now();
  // Exactly the last seeding commit: everything seeded is at or before it.
  const readTime = lastCommit;
  const mine = (id) => id.startsWith('syn-page-');
  const doc = { periodKey: month, generation: 0, formulaVersion: ctx.formulaVersion,
    end: { readTime, cursor: null }, close: { readTime, cursor: null } };
  const result = { accounts: n, seedSeconds: (seeded - t0) / 1000 };
  for (const phase of ['end', 'close']) {
    const s0 = performance.now();
    let pages = 0;
    let scanned = 0;
    let found = 0;
    for (;;) {
      const page = phase === 'end' ? await ctx.closerX.readEndPage(doc) : await ctx.closerX.readClosePage(doc);
      pages += 1;
      scanned += page.scanned.filter(mine).length;
      found += (phase === 'end' ? page.hidden : page.records).filter((r) => mine(r.uid)).length;
      if (!page.full) break;
      doc[phase] = { ...doc[phase], cursor: page.last };
    }
    result[phase] = { pages, scanned, [phase === 'end' ? 'hidden' : 'records']: found, seconds: (performance.now() - s0) / 1000 };
  }
  result.readTime = stamp(readTime);
  result.pass = result.end.scanned === n && result.close.scanned === n &&
    result.end.hidden === Math.ceil(n / 7) && result.close.records === n &&
    result.end.seconds + result.close.seconds < ctx.plan.captureBudgetSeconds;
  return result;
}

// ── 7. The protected copy: one read time (CR05.a) and its listing (R4) ──────

async function archiveCapture(ctx) {
  const month = ctx.plan.archiveMonth;
  const people = ['syn-arch-a', 'syn-arch-b', 'syn-arch-c'];
  const changes = new Map([[`leaderboards/${month}`, { periodKey: month, entryFormulaVersion: 'lb-synthetic' }]]);
  people.forEach((u, i) => {
    changes.set(`users/${u}`, { sex: 'M', dob: '1990-01-01', leaderboardVisible: true });
    changes.set(`leaderboards/${month}/entries/${u}`, { uid: u, username: u, tieBreakDateKey: `${month}-02`,
      totalPointsUnits: 100 * (i + 1), formulaVersion: 'lb-synthetic' });
  });
  await worlds.put(ctx.db, changes);
  const who = people[0];
  const leave = () => ctx.db.doc(`users/${who}`).update({ leaderboardVisible: false });
  const back = () => ctx.db.doc(`users/${who}`).update({ leaderboardVisible: true });
  const scenarios = [
    { name: 'leaves inside read 1, returns between reads',
      during: (a, read, step) => (a === 1 && read === 1 && step === 'saved' ? leave() : null),
      between: (a) => (a === 1 ? back() : null) },
    { name: 'leaves between reads, returns inside read 2',
      during: (a, read, step) => (a === 1 && read === 2 && step === 'saved' ? back() : null),
      between: (a) => (a === 1 ? leave() : null) },
  ];
  const results = [];
  for (const s of scenarios) {
    let copy;
    try {
      copy = await ctx.archive.capture({ during: s.during, betweenReads: s.between });
    } catch (err) {
      results.push({ scenario: s.name, refused: true, message: err.message, ok: err.refused === true });
      continue;
    }
    // Independently: what the account said at the copy's own read time.
    const [sec, nanos] = copy.readTime.split('.').map(Number);
    const T0 = new ctx.admin.firestore.Timestamp(sec, nanos);
    const atT0 = await ctx.db.runTransaction((tx) => tx.get(ctx.db.doc(`users/${who}`)), { readOnly: true, readTime: T0 });
    const expected = atT0.get('leaderboardVisible') === false ? 'hidden' : 'shown';
    results.push({ scenario: s.name, refused: false, readTime: copy.readTime, choice: copy.choices[who], expected,
      inCopy: Object.keys((copy.months[month] || {}).entries || {}).length, ok: copy.choices[who] === expected });
  }
  await back();
  return { pass: results.every((r) => r.ok), results };
}

async function archiveListing(ctx) {
  const [kept, vanishes, appears] = ctx.plan.listingMonths;
  const many = ctx.plan.listingEntries;
  for (let i = 0; i < many; i += 400) {
    const changes = new Map();
    for (let j = i; j < Math.min(many, i + 400); j += 1) {
      const u = `syn-list-${String(j).padStart(5, '0')}`;
      changes.set(`leaderboards/${kept}/entries/${u}`, { uid: u, totalPointsUnits: j + 1 });
    }
    await worlds.put(ctx.db, changes);
  }
  await worlds.put(ctx.db, new Map([[`leaderboardsAge/${vanishes}/entries/syn-list-v`, { uid: 'syn-list-v' }]]));
  const T0 = (await ctx.db.collection('leaderboardActivation').limit(1).get()).readTime;
  // After T0: one entries-only board appears, another vanishes.
  await worlds.put(ctx.db, new Map([[`leaderboardsAge/${vanishes}/entries/syn-list-v`, null],
    [`leaderboards/${appears}/entries/syn-list-n`, { uid: 'syn-list-n', totalPointsUnits: 1 }]]));
  const listed = [...await ctx.archiveX.atTime(T0, (tx) => ctx.archiveX.boardsAt(tx))].sort();
  const now = [...await ctx.db.runTransaction((tx) => ctx.archiveX.boardsAt(tx), { readOnly: true })].sort();
  const result = { T0: stamp(T0), listed, now, entriesPaged: many };
  result.pass = listed.includes(kept) && listed.includes(vanishes) && !listed.includes(appears) &&
    now.includes(appears) && !now.includes(vanishes);
  return result;
}

const STEPS = {
  controls, source: sourceReads, publish: publishing, damage, readtime: readTimes,
  archive: archiveCapture, listing: archiveListing, paging,
};

module.exports = { STEPS, switchTo, judge, outputsOf, outputPaths, variantPaths, classify, tagAt, microBefore };
