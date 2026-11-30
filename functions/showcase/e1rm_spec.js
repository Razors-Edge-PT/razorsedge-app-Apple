'use strict';

// The competitive API deliberately accepts only competition load and reps.
// Old clients supply raw workout sets; their calculated fields are ignored.
const SHOWCASE_FORMULA_VERSION = 2;

function showcaseE1rm(weight, reps) {
  if (!Number.isFinite(weight) || !Number.isFinite(reps) || weight <= 0 || reps < 1) return 0;
  if (reps === 1) return weight;
  const x = reps - 1;
  const y = x <= 24 ? x / Math.hypot(1, x / 24) : 24 / Math.hypot(1, 24 / x);
  const estimate = weight * (36 / (36 - y));
  return Number.isFinite(estimate) ? estimate : 0;
}

module.exports = { showcaseE1rm, SHOWCASE_FORMULA_VERSION };
