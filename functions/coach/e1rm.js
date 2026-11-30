'use strict';

// Historical coach check-ins have always used completed reps without RIR.
// Their versioned baselines must be bootstrapped from workouts on upgrade.
const { showcaseE1rm, SHOWCASE_FORMULA_VERSION } = require('../showcase/e1rm_spec');
module.exports = { coachE1rm: showcaseE1rm, E1RM_FORMULA_VERSION: SHOWCASE_FORMULA_VERSION };
