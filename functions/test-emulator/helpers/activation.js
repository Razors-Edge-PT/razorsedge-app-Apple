'use strict';

// Deploying a formula never publishes a score by itself: it needs an approval
// (leaderboard/board_formula.js). Specs about scoring, rather than about that
// approval, start from here: this release is the authority, its formula is
// approved for every month since 2000, and all time has switched to it. An
// empty month opens by itself. A closed month stays closed whatever is
// approved, so a spec that scores fixed months also calls setClock().

const admin = require('firebase-admin');

const FIRST_MONTH = '2000-01';

async function activateScoring() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only');
  const guard = require('../../leaderboard/board_formula');
  const { LEADERBOARD_FORMULA_VERSION } = require('../../leaderboard/reducer');
  const batch = admin.firestore().batch();
  if (LEADERBOARD_FORMULA_VERSION === guard.BASE_FORMULA) {
    // The guard release is active under the bootstrapped generation 0.
    batch.set(guard.authorityRef(), guard.baseAuthorityDoc());
    await batch.commit();
    return;
  }
  // One verified chain (CR01.a): the base formula, then this one.
  const authority = { generation: 1, formulaVersion: LEADERBOARD_FORMULA_VERSION };
  batch.set(guard.authorityRef(), { ...authority, previousFormula: guard.BASE_FORMULA });
  batch.set(guard.activationRef(), {
    ...authority,
    previousFormula: guard.BASE_FORMULA,
    firstMonth: FIRST_MONTH,
    periods: [FIRST_MONTH, 'all_time'],
    approvedOn: `${FIRST_MONTH}-01`,
  });
  batch.set(guard.boardRef('all_time'), {
    periodKey: 'all_time',
    kind: 'allTime',
    status: 'open',
    ...guard.markerFields(authority),
  }, { merge: true });
  await batch.commit();
}

/**
 * The legacy authority, generation 0, as `cutover_leaderboard_formula.js
 * --bootstrap` creates it before the guard release (ROLLOUT.md). Specs that
 * write private data without approving a formula start from here. Leaves an
 * existing authority alone.
 */
async function bootstrapLegacyAuthority() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only');
  const guard = require('../../leaderboard/board_formula');
  await admin.firestore().runTransaction(async (tx) => {
    const snap = await tx.get(guard.authorityRef());
    if (!snap.exists) tx.set(guard.authorityRef(), guard.baseAuthorityDoc());
  });
}

/**
 * Moves this process's clock to noon (UTC) on [dateKey], so that month and
 * every later one can be scored. Processes a spec starts keep the real time.
 */
function setClock(dateKey) {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only');
  const at = Date.parse(`${dateKey}T12:00:00Z`);
  require('../../leaderboard/board_formula').clock.now = () => at;
}

module.exports = { activateScoring, bootstrapLegacyAuthority, setClock };
