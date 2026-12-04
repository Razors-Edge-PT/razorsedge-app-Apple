'use strict';

// The guarded recovery release from docs/e1rm/ROLLOUT.md: this same code, with
// the previous curve as NEW versions (E1RM 3, RE Points 6). Load it first, with
// `node --require`, because other modules copy these values when they load.

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only');

const spec = require('../../showcase/e1rm_spec');
const points = require('../../showcase/re_points');

spec.SHOWCASE_FORMULA_VERSION = 3;
points.RE_POINTS_FORMULA_VERSION = 6;

/** Brzycki up to 25 reps, then Epley, exactly as in 1.7.61. */
spec.showcaseE1rm = (weight, reps) => {
  if (!Number.isFinite(weight) || !Number.isFinite(reps) || weight <= 0 || reps <= 0) return 0;
  if (reps === 1) return weight;
  return reps <= 25 ? weight * (36 / (37 - reps)) : weight * (1 + 0.0333 * reps);
};
