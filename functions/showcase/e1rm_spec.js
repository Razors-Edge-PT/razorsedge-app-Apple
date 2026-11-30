// The official GoodLift E1RM: the ONE competition curve in the Functions
// codebase (functions/coach/e1rm.js re-exports it).
//
//   x    = completed reps - 1
//   E1RM = 36 * weight / (36 - x / sqrt(1 + (x / 24)^2))
//
//   * 1 rep is the weight itself. The curve only rises with reps and levels
//     off towards three times the weight.
//   * It takes the competition load and COMPLETED reps only. RIR, personal
//     formula choices and any E1RM or points an app calculated never reach it,
//     so every athlete is scored the same way, whatever version they have
//     installed: apps supply raw workout sets.
//   * 1-100 completed reps are the supported range. Above 100 the same curve
//     continues, so one more rep never scores less.
//
// lib/e1rm.dart does the same operations in the same order, so both give
// identical doubles (fixtures/e1rm_parity_vectors.json pins this). Math.sqrt
// is used on purpose: IEEE 754 fixes its result, but Math.hypot's may differ
// between JavaScript engines, and a score must not depend on the Node version.
//
// SHOWCASE_FORMULA_VERSION is stamped on every stored record. Change it
// whenever the curve changes: stored results then read as out of date. The
// leaderboards switch separately — see docs/e1rm/ROLLOUT.md.
//   1 — Brzycki up to 25 reps, then Epley (retired)
//   2 — GoodLift

'use strict';

const SHOWCASE_FORMULA_VERSION = 2;

/** Official E1RM from competition load and completed reps. Invalid input → 0. */
function showcaseE1rm(weight, reps) {
  if (!Number.isFinite(weight) || !Number.isFinite(reps) || weight <= 0 || reps < 1) return 0;
  if (reps === 1) return weight;
  const x = reps - 1;
  // The second form is algebraically the same and cannot overflow.
  const y = x <= 24
    ? x / Math.sqrt(1 + (x / 24) * (x / 24))
    : 24 / Math.sqrt(1 + (24 / x) * (24 / x));
  const estimate = weight * (36 / (36 - y));
  return Number.isFinite(estimate) ? estimate : 0;
}

module.exports = { showcaseE1rm, SHOWCASE_FORMULA_VERSION };
