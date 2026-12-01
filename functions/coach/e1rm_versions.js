// Every E1RM curve coach analytics have used, by version. Pure module.
//
// After a formula change, these tell a real PB from one that only the change
// created (provenance.js). They never score anything: coach/e1rm.js does that.
//
// Each is a frozen copy. Never edit one. When the official curve changes, add
// the new version here. A test fails until the current version is listed and
// gives the same results as the official curve.

'use strict';

/** 1: Brzycki up to 25 reps, then Epley (until 1.7.61). */
function brzyckiThenEpley(weight, reps) {
  if (reps === 1) return weight;
  return reps <= 25 ? weight * (36 / (37 - reps)) : weight * (1 + 0.0333 * reps);
}

/** 2: GoodLift. */
function goodlift(weight, reps) {
  if (reps === 1) return weight;
  const x = reps - 1;
  const y = x <= 24
    ? x / Math.sqrt(1 + (x / 24) * (x / 24))
    : 24 / Math.sqrt(1 + (24 / x) * (24 / x));
  return weight * (36 / (36 - y));
}

const CURVES = Object.freeze({ 1: brzyckiThenEpley, 2: goodlift });

/**
 * The E1RM of a set under [version], or null when the version is unknown.
 * Invalid input → 0.
 */
function e1rmUnder(version, weight, reps) {
  const curve = Object.prototype.hasOwnProperty.call(CURVES, String(version)) ? CURVES[version] : null;
  if (!curve) return null;
  if (!Number.isFinite(weight) || !Number.isFinite(reps) || weight <= 0 || reps < 1) return 0;
  const e1rm = curve(weight, reps);
  return Number.isFinite(e1rm) ? e1rm : 0;
}

module.exports = { e1rmUnder };
