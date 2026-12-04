// Coach-analytics E1RM: the official GoodLift curve, completed reps only. RIR
// takes no part, as it never has in coach check-ins.
//
// E1RM_FORMULA_VERSION is stored with every baseline and event. After it
// changes, each enrolled athlete must be re-bootstrapped
// (rebootstrap_coach_analytics.js), which rebuilds their baselines and events
// from their workouts. Until then analyticsReady() reports them as not ready.
// Events only come from workouts that beat the history before them, so the
// version change alone can never create a "new PB today".

'use strict';

const { showcaseE1rm, SHOWCASE_FORMULA_VERSION } = require('../showcase/e1rm_spec');

module.exports = { coachE1rm: showcaseE1rm, E1RM_FORMULA_VERSION: SHOWCASE_FORMULA_VERSION };
