'use strict';

// The owner's single exception is evidence of recorded standings, never a
// reconstruction. The protected file stays private. Only its identity is
// registered in Firestore; correcting a result cannot replace this receipt.
const admin = require('firebase-admin');
const guard = require('./board_formula');
const { canonicalJson } = require('../showcase/store');

const LAST = '2026-11';
const FIRST = '2026-12';
const PROJECT = 'goodlift-us-storage';
const SHA = /^[0-9a-f]{40}$/;
const receiptRef = () => admin.firestore().doc('leaderboardReleaseReferences/observed-legacy-2026-11');
const refuse = (message) => { throw Object.assign(new Error(message), { refused: true }); };

function validateIdentity(identity, project) {
  if (!identity || identity.kind !== 'observed-legacy' || identity.last !== LAST || identity.project !== project ||
    (project !== PROJECT && !(process.env.FIRESTORE_EMULATOR_HOST && project === 'rules-test')) ||
    identity.database !== '(default)' || !SHA.test(identity.p) || !SHA.test(identity.g) || identity.p === identity.g) {
    refuse('invalid project, database, month or exact P/G identity for the November reference');
  }
}

async function initialContext(tx, identity, nowMs) {
  validateIdentity(identity, admin.app().options.projectId);
  const scoring = await guard.readScoring(tx);
  if (guard.currentMonthKey(nowMs) !== FIRST || guard.phaseOf(LAST, nowMs) !== guard.Phase.CLOSED ||
    scoring.role !== guard.Role.ACTIVE || scoring.authority.generation !== 0 ||
    scoring.authority.formulaVersion !== guard.BASE_FORMULA) refuse('requires December first activation from bootstrapped active P');
  const db = admin.firestore();
  const [progress, boards] = await Promise.all([
    tx.get(db.collection('leaderboardClosing').limit(1)),
    tx.get(db.collection('leaderboards').select(guard.BOARD_FORMULA_FIELD, guard.BOARD_GENERATION_FIELD)),
  ]);
  if (!progress.empty || boards.docs.some((b) => b.get(guard.BOARD_FORMULA_FIELD) != null ||
    b.get(guard.BOARD_GENERATION_FIELD) != null)) refuse('closer history or an existing generation marker prevents observed legacy capture');
}

function receipt(copy, hash) {
  if (!/^[0-9a-f]{64}$/.test(hash) || !/^\d+\.\d{9}$/.test(copy.readTime) ||
    copy.latestClosed !== LAST || copy.openFrom !== FIRST || copy.latestClass !== 'legacy' ||
    Object.keys(copy.months).some((p) => p > LAST || copy.classes[p] !== 'legacy')) {
    refuse('the supplied archive is not a complete November observed reference');
  }
  return { ...copy.observation, sha256: hash, readTime: copy.readTime, periods: Object.keys(copy.months).sort(),
    precedingEmpty: copy.precedingEmpty };
}

async function checkBound(tx, copy, hash) {
  validateIdentity(copy.observation, admin.app().options.projectId);
  const bound = await tx.get(receiptRef());
  if (!bound.exists || canonicalJson(bound.data()) !== canonicalJson(receipt(copy, hash))) {
    refuse('archive differs from the approved observed reference');
  }
}

async function bind(copy, hash) {
  validateIdentity(copy.observation, admin.app().options.projectId);
  const wanted = receipt(copy, hash);
  return admin.firestore().runTransaction(async (tx) => {
    const ref = receiptRef();
    if ((await tx.get(ref)).exists) {
      await checkBound(tx, copy, hash);
      return false;
    }
    await initialContext(tx, copy.observation, guard.clock.now());
    tx.create(ref, wanted);
    return true;
  });
}

module.exports = { LAST, FIRST, receiptRef, validateIdentity, initialContext, receipt, checkBound, bind };
