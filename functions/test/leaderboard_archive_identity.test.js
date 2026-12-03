'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const archive = require('../leaderboard/archive_baseline');
const m = '2026-11';
test('AV2/4: a recreated or deleted medal-only holder cannot inherit a legacy result', () => {
  const medal = { categories: { horizontalPress: [{ uid: 'solo', units: 2 }] } };
  const source = { entries: { amy: { uid: 'amy', totalPointsUnits: 850 } }, ages: {}, medals: medal };
  const copy = { months: { [m]: source }, saved: {}, choices: { amy: 'shown', solo: 'shown' },
    accounts: { amy: 'old', solo: 'other' } };
  const result = archive.expectedMonth(copy, m, { amy: 'shown', solo: 'gone' }, new Set(), { amy: 'new', solo: null });
  assert.deepEqual(result.entries, {});
  assert.deepEqual(result.removed, ['amy', 'solo']);
  assert.equal(result.unsure, true, 'award-only history needs a decision');
});

test('observed legacy binds the November period, exact pair, project, hash and full read time', () => {
  const legacy = require('../leaderboard/observed_legacy');
  const identity = { kind: 'observed-legacy', last: m, p: '1'.repeat(40), g: '2'.repeat(40),
    project: 'goodlift-us-storage', database: '(default)' };
  const copy = { observation: identity, openFrom: '2026-12', latestClass: 'legacy', latestClosed: m,
    months: { [m]: {} }, classes: { [m]: 'legacy' }, precedingEmpty: false, readTime: '1796126400.987654000' };
  legacy.validateIdentity(identity, identity.project);
  for (const bad of [{ last: '2026-12' }, { g: identity.p }, { project: 'different' }, { database: 'secondary' }]) {
    assert.throws(() => legacy.validateIdentity({ ...identity, ...bad }, identity.project));
  }
  const hash = 'c'.repeat(64);
  assert.deepEqual(legacy.receipt(copy, hash).periods, [m]);
  for (const change of [{ readTime: 'lost-precision' }, { latestClass: 'provisional' },
    { openFrom: '2027-01' }, { classes: { [m]: 'final-records' } }]) {
    assert.throws(() => legacy.receipt({ ...copy, ...change }, hash));
  }
});
