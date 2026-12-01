'use strict';

// The guard release (P) from docs/e1rm/ROLLOUT.md: this same code with exactly
// the scoring of 1.7.61. Its commit changes only these values, in
// showcase/e1rm_spec.js and showcase/re_points.js. Load it first, with
// `node --require`, because other modules copy these values when they load.

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only');

const spec = require('../../showcase/e1rm_spec');
const points = require('../../showcase/re_points');

spec.SHOWCASE_FORMULA_VERSION = 1;
points.RE_POINTS_FORMULA_VERSION = 4;

/** Brzycki up to 25 reps, then Epley, with the same operations as 1.7.61. */
spec.showcaseE1rm = (weight, reps) => {
  const w = Number(weight);
  const r = Number(reps);
  if (!Number.isFinite(w) || !Number.isFinite(r) || w <= 0 || r <= 0) return 0;
  if (r === 1) return w;
  return r <= 25 ? w * (36 / (37 - r)) : w * (1 + 0.0333 * r);
};
