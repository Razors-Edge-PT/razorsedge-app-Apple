'use strict';

// Deploying a formula never publishes a score by itself: it needs an approval
// (leaderboard/board_formula.js). Specs about scoring, rather than about that
// approval, start from here: this formula is approved for every month since
// 2000, and all time has switched to it. An empty month opens by itself.

const admin = require('firebase-admin');

const FIRST_MONTH = '2000-01';

async function activateScoring() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only');
  const guard = require('../../leaderboard/board_formula');
  const { LEADERBOARD_FORMULA_VERSION } = require('../../leaderboard/reducer');
  const batch = admin.firestore().batch();
  batch.set(guard.activationRef(), {
    formulaVersion: LEADERBOARD_FORMULA_VERSION,
    firstMonth: FIRST_MONTH,
    periods: [FIRST_MONTH, 'all_time'],
    approvedOn: `${FIRST_MONTH}-01`,
  });
  batch.set(guard.boardRef('all_time'), {
    periodKey: 'all_time',
    kind: 'allTime',
    status: 'open',
    [guard.BOARD_FORMULA_FIELD]: LEADERBOARD_FORMULA_VERSION,
  }, { merge: true });
  await batch.commit();
}

module.exports = { activateScoring };
