// THE GUARD RELEASE (P): exactly the scoring of 1.7.61, with every lifecycle
// rule (docs/e1rm/LIFECYCLE.md and ROLLOUT.md).
//
// This file and RE_POINTS_FORMULA_VERSION in re_points.js are the only
// differences from the GoodLift release (G), which is the next commit. Deploy
// this commit only for the guard release. Run everything else from G.
//
//   * 1 rep is the weight itself
//   * 2 to 25 reps: Brzycki, weight * 36 / (37 - reps)
//   * more than 25 reps: Epley, weight * (1 + 0.0333 * reps)
//
// It takes the competition load and COMPLETED reps only, never RIR.

'use strict';

const SHOWCASE_FORMULA_VERSION = 1;

/** Official E1RM from competition load and completed reps. Invalid input → 0. */
function showcaseE1rm(weight, reps) {
  const w = Number(weight);
  const r = Number(reps);
  if (!Number.isFinite(w) || !Number.isFinite(r) || w <= 0 || r <= 0) return 0;
  if (r === 1) return w;
  return r <= 25 ? w * (36 / (37 - r)) : w * (1 + 0.0333 * r);
}

module.exports = { showcaseE1rm, SHOWCASE_FORMULA_VERSION };
