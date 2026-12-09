'use strict';

const assert = require('node:assert/strict');
const AGE = 'goodlift-age-usapl-2026-10-v1';
const uids = [...'abcdef'].map(x => 'syn-' + x);
const id = x => 'syn-' + x;
// Rank, sex, visibility and age eligibility are fixed independently of the
// publisher. The two states deliberately have different counts and orders.
const worlds = {
  A: { raw: 'abcdef', adjusted: 'bade', shown: 'abc', male: 'ace', silver: 'a', medal: 'b', base: 100 },
  B: { raw: 'ebdfca', adjusted: 'ecda', shown: 'bcdef', male: 'bdf', silver: 'e', medal: 'c', base: 300 },
};
const model = (tag, period) => {
  const s = worlds[tag], base = s.base + (period === 'all_time' ? 500 : 0);
  const score = (order, letter) => base + 10 * (order.length - order.indexOf(letter));
  const raw = {}, adjusted = {}, names = {}, sexes = {};
  for (const [i, uid] of uids.entries()) {
    const l = String.fromCharCode(97 + i);
    names[uid] = tag + '-public-' + l;
    sexes[uid] = s.male.includes(l) ? 'male' : 'female';
    raw[uid] = { uid, username: tag + '-app-' + l, tieBreakDateKey: '2026-12-02', totalPointsUnits: score(s.raw, l) };
    adjusted[uid] = { uid, username: raw[uid].username, tieBreakDateKey: raw[uid].tieBreakDateKey,
      ageModelVersion: AGE, ageComplete: s.adjusted.includes(l), adjustedTotalUnits: s.adjusted.includes(l) ? score(s.adjusted, l) + 500 : 0,
      rawTotalPointsUnits: raw[uid].totalPointsUnits };
  }
  return { s, raw, adjusted, names, sexes, shown: [...s.shown].map(id),
    medals: { horizontalPress: [{ uid: id(s.medal), place: 1 }] }, silver: [id(s.silver)] };
};

function inputs(tag, period) {
  const { s, raw, adjusted, names, sexes, shown, medals, silver } = model(tag, period);
  const entries = new Map([
    ['leaderboards/' + period, { entryFormulaVersion: tag }],
    ['leaderboardsAge/' + period, { ageModelVersion: AGE, silverUids: silver,
      rankedCount: [...s.shown].filter(l => s.adjusted.includes(l)).length,
      incompleteCount: [...s.shown].filter(l => !s.adjusted.includes(l)).length }],
    ['leaderboardMedals/' + period, { categories: medals }],
  ]);
  for (const uid of uids) {
    entries.set('users/' + uid, { leaderboardVisible: shown.includes(uid), sex: sexes[uid] });
    entries.set('users_public/' + uid, { username: names[uid] });
    entries.set('leaderboards/' + period + '/entries/' + uid, raw[uid]);
    entries.set('leaderboardsAge/' + period + '/entries/' + uid, adjusted[uid]);
  }
  return entries;
}

function oracle(tag, p, omit = [], formula = tag) {
  const { s, raw, adjusted, names, sexes, shown, medals, silver } = model(tag, p);
  const visible = uid => shown.includes(uid) && !omit.includes(uid);
  const ranked = [...s.adjusted].map(id).filter(visible);
  const eligible = [...s.raw].map(id).filter(visible);
  const outputs = {};
  const counts = { rankedCount: ranked.length, incompleteCount: eligible.length - ranked.length };
  for (const sex of ['all', 'male', 'female']) {
    const subset = list => list.filter(uid => sex === 'all' || sexes[uid] === sex);
    const groupRaw = subset(eligible), groupAge = subset(ranked);
    for (const view of ['raw', 'age']) {
      const age = view === 'age', group = age ? groupAge : groupRaw;
      const suffix = sex === 'all' ? '' : '_' + sex;
      const key = p + (age ? '_age' : '') + suffix;
      const rows = group.map((uid, i) => ({
        rank: i + 1, username: names[uid],
        ...(age ? { adjustedTotalUnits: adjusted[uid].adjustedTotalUnits } :
          { totalPointsUnits: raw[uid].totalPointsUnits, silverEligible: silver.includes(uid) }),
        medals: uid === id(s.medal) ? [{ categoryKey: 'horizontalPress', place: 1 }] : [],
      }));
      outputs['leaderboardPublic/' + key] = { schemaVersion: age ? 2 : 1, periodKey: p, entries: rows,
        ...(sex === 'all' ? {} : { sexFilter: sex }), ...(age ? { view, ageModelVersion: AGE,
          rankedCount: groupAge.length, incompleteCount: groupRaw.length - groupAge.length } : {}) };
      if (sex !== 'all') outputs[(age ? 'leaderboardsAge/' : 'leaderboards/') + p + suffix] = {
        sexBoardSchemaVersion: 1, periodKey: p, sexFilter: sex, view,
        ...(age ? { ageModelVersion: AGE } : {}), entries: group.map(uid => (age ? adjusted : raw)[uid]) };
    }
  }
  const source = { raws: eligible.map(uid => raw[uid]), adjusted: ranked.map(uid => adjusted[uid]),
    profiles: Object.fromEntries(eligible.map(uid => [uid, { username: names[uid] }])),
    sexes, counts, state: { formula, medals, silver } };
  return { source, outputs, counts, formula };
}

function matchSource(src, p) {
  const actual = { raws: src.raws, adjusted: src.adjusted, profiles: Object.fromEntries(src.profiles),
    sexes: Object.fromEntries(src.sexes), counts: src.counts, state: src.state };
  for (const tag of ['A', 'B']) {
    if (require('node:util').isDeepStrictEqual(actual, oracle(tag, p).source)) return tag;
  }
  assert.fail('Mixed or unknown board source');
}

async function put(db, changes) {
  assert(changes.size > 0 && changes.size < 450);
  const batch = db.batch();
  for (const [path, data] of changes) {
    if (data === null) batch.delete(db.doc(path));
    else batch.set(db.doc(path), data);
  }
  return batch.commit();
}

module.exports = { AGE, uids, inputs, oracle, matchSource, put };
