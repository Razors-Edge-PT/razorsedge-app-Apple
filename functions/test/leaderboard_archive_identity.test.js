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
