# E1RM: official scoring and personal formulas

GoodLift estimates a one-rep max (E1RM) for two separate purposes.

| | Official | Personal |
|---|---|---|
| **Used for** | Leaderboards, RE Points, medals, age scores, profile records, coach check-ins, the order of the friends list | Training hints, top sets, comparisons, Top Sets, Analytics |
| **Formula** | Always GoodLift | GoodLift by default. Each athlete can choose another for each exercise. |
| **Reps** | Completed reps only | Completed reps + recorded RIR |
| **Where** | `functions/showcase/e1rm_spec.js`. `officialE1rm` in `lib/e1rm.dart` matches it exactly. | `E1rmFormula` in `lib/e1rm.dart` |

Both are worked out from the recorded sets. No formula ever changes a workout.

**To release this, follow [ROLLOUT.md](ROLLOUT.md).**

## The GoodLift formula

```
x    = reps - 1
E1RM = 36 * weight / (36 - x / sqrt(1 + (x / 24)^2))
```

- One rep is the weight itself. The estimate only rises with reps, and levels off towards three times the weight.
- 1–100 completed reps are the supported range. Above 100 the same curve continues, so one more rep never scores less.
- Dart and JavaScript do the same operations in the same order, using only operations IEEE 754 fixes exactly. `functions/test/fixtures/e1rm_parity_vectors.json` holds 304 results that both must match **bit for bit**. `goodlift_multipliers.json` is the independent accuracy reference (checked against 60-digit arithmetic).

## How the official score is kept separate

- `officialE1rm(weight, completedReps)` and `showcaseE1rm(weight, reps)` **have no parameter** for RIR or a formula, so neither can be passed in.
- The server scores raw workout sets. It ignores any E1RM or points an app sends, so the installed version makes no difference.
- The server never reads the saved personal formulas.

## Personal formulas

| Formula | Factor (r = reps + RIR) | Covers |
|---|---|---|
| GoodLift (default) | as above | any number of reps |
| Epley | `1 + r / 30` | 1–100 completed reps |
| Brzycki | `36 / (37 - r)` | 1–100 completed reps, and only when r is below 37 |
| Wathen | `100 / (48.8 + 53.8 * e^(-0.075r))` | 1–100 completed reps |

- At exactly one effective rep, every formula gives the weight itself.
- RIR can be negative (a failed rep). Fewer than one effective rep counts as one, so an estimate is never below the weight lifted.
- Brzycki climbs very steeply above about 30 reps. At 36 reps it gives 36 times the weight.

### When a formula does not cover a set

There is **no estimate**. It is not swapped for another formula, because one exercise's history would then be ranked on two scales.

- Screens show `—`, and the set is left out of rankings and charts.
- Hints keep the planned reps and RIR and leave out the weight.
- History the formula cannot score is still history, so the generic 5 kg or 20 kg starting weight is not suggested.
- Suggested reps (`prescribeReps`) always stay in range. A target one rep already beats becomes 1 rep. A target out of reach becomes the most reps covered (45 at most).
- Timed sets store seconds as reps, so a formula's rep limit never applies to them.

### Where the choice is saved

There is one document for each athlete:

```
users/{uid}/block_planner/exercise_formulas
  byId: { "<exercise id, lower case>": "goodlift" | "epley" | "brzycki" | "wathen" }
```

- The WES2 settings cog (on **Save**) and Block Planner 2 (as soon as you choose) both edit this one choice. It applies to every block.
- The existing `block_planner` rules already cover it, so **no rules change is needed**. The athlete, their assigned coach and the super admin can read and change it.
- Older app versions open `block_planner/current_block` directly and never list the collection, so the extra document does not affect them. This was checked in the current code and in a sample of older commits.
- `ExerciseFormulaPreferences` keeps devices in step and tells screens when a choice changes. That rebuilds the history index, so past sets are ranked again from the recorded workouts.
- The first hints wait up to 2 seconds for the saved choice. A save waits up to 8 seconds for the server, and is only reported as **saved** once the server accepts it. Until then it is **queued**, and is sent again after a restart.
- If the server refuses a queued choice, for example because a coach has lost access, the app says so and shows the formula that is really saved.
- Saving only a formula in the WES2 settings cog never changes the block, so it also works offline. If other settings changed too, the block is saved first.

### Temporary formulas

Top Sets and Analytics can show results with another formula. It changes the top sets, their order, the E1RMs and the trend line. It is kept only in that screen's state and is never saved. Closing the screen, choosing another exercise or changing athlete goes back to the saved formula.

"Sort by Top E1RM" loads the athlete's full history, because a top set can be on any page. Until every workout, and every weigh-in it needs, has loaded, it says **Partial ranking**. After a failure, **Retry** continues from where it stopped, and loads nothing twice. Changing athlete or exercise drops any results still loading.

- **Bodyweight exercises** use the weigh-in recorded on or before each workout's day. Weigh-ins load 200 at a time (`lib/top_sets_weigh_ins.dart`), back to the oldest workout shown and the weigh-in used that day. "BW not loaded" means it has not loaded yet. "BW not recorded" means there is none. A weight is never guessed.
- **Which rows belong to an exercise** is decided by one rule, shared with Analytics (`exerciseHistoryTarget`). IDs ignore letter case, different IDs are never merged, and a name-only row is used only when it can belong to just one exercise.
- **Reads:** each workout is read once, 50 at a time. Weigh-ins are read only for bodyweight exercises. The exercise catalogue is read only when a row has no ID, or an ID that is just its name. **Not measured yet:** real phone timings on long histories (V04 in ROLLOUT.md).

The saved-workout summary only reads. It groups rows by recorded ID, and never adds a row without an ID to an exercise that has one. Workouts are edited in WES2.

## Set 2+ hints

The Set 2+ search and its **1.2 kg tolerance have not changed**. It scores with the athlete's formula. When nothing is within 1.2 kg, it still suggests the closest valid result. Entered and BB3-locked weights never move.

| Example | Brzycki | GoodLift |
|---|---|---|
| Bench 170 × 1 @ 0.5, then 2 reps @ 3.0, 2.5 kg steps | 147.5 (0.957 off) | 147.5 (1.238 off: the closest, as nothing is within 1.2) |
| The same, with a 1.25 kg secondary increment | 148.75 (0.449 off) | 148.75 (0.166 off) |
| R-1 in `wes2-cascade/DECISIONS.md`: 67.5 × 12 @ 1, then RIR 0 | 52.5 × 17 | 67.5 × 11 (0.103 off) |

## One formula on each leaderboard

`functions/leaderboard/board_formula.js` stops a board from ever mixing formulas. Nothing scores on a new formula until it is approved with an exact list of boards, and `cutover.js` is the only way an existing board changes formula. **Completed months never change, except for privacy removals.** `leaderboard_archive.js` proves that, and can repair them.

**This applies to every future scoring change**, including adding a lift, because those also change `LEADERBOARD_FORMULA_VERSION`. Each one needs [ROLLOUT.md](ROLLOUT.md).

## Coach check-ins

They always use the official formula. When it changes, an E1RM PB is praised only if its set was recorded after the rebuild began, or it was also a PB under the previous formula (`functions/coach/provenance.js`). Anything that cannot be decided is not praised. Heaviest-weight and rep PBs do not use the formula, so they are unaffected. Every formula version needs its curve in `functions/coach/e1rm_versions.js`, and a test checks this.

## Tests

| Area | Tests |
|---|---|
| Formulas, limits, inverses and Dart/JavaScript match | `test/e1rm_formula_test.dart`, `functions/test/showcase_reducer.test.js` |
| Hints when a formula does not cover a set | `test/e1rm_out_of_range_hints_test.dart` |
| Saved formulas and the picker | `test/exercise_e1rm_preferences_test.dart`, `test/exercise_formula_sync_test.dart`, `test/wes2_cog_formula_save_test.dart` |
| Bodyweight loads in BB3 hints | `test/bb3_bodyweight_load_test.dart` |
| Temporary formulas on the real screens | `test/e1rm_analysis_selector_test.dart` |
| Set 2+ with all four formulas | `test/wes2_setn_solver_test.dart` (`wes2_setn_cascade_test.dart` runs Brzycki and GoodLift) |
| Full-history Top Sets, weigh-ins and shared matching | `test/top_sets_history_test.dart` |
| Saved-workout summary | `test/saved_workout_summary_test.dart` |
| Friends list order | `test/buddy_scores_test.dart` |
| Board guard, approval and cut-over | `functions/test-emulator/leaderboard_formula_cutover.spec.js`, `functions/test/leaderboard_cutover.test.js` |
| Rebuilds while people train | `functions/test-emulator/showcase_rebuild.spec.js` |
| Recovery, and completed months | `functions/test-emulator/leaderboard_recovery.spec.js` |
| Website and app snapshots | `functions/test-emulator/leaderboard_publish.spec.js` |
| Coach praise and rebuilds | `functions/test-emulator/coach_rebaseline.spec.js`, `functions/test/coach_provenance.test.js` |

Worked examples of a training rule use Brzycki, which matches the old curve up to 25 total reps, so they keep their original numbers. `test/support/fixed_formula.dart` sets the formula for a test.
