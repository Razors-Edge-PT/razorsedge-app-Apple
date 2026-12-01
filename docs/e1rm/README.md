# E1RM: official scoring and personal formulas

GoodLift estimates a one-rep max (E1RM) for two separate purposes.

| | Official | Personal |
|---|---|---|
| **Used for** | Leaderboards, RE Points, medals, age scores, profile records, coach check-ins, the order of the friends list | Training hints, top sets, comparisons, Top Sets, Analytics |
| **Formula** | Always GoodLift | GoodLift by default. Each athlete can choose another for each exercise. |
| **Reps** | Completed reps only | Completed reps + recorded RIR |
| **Where** | `functions/showcase/e1rm_spec.js`. `officialE1rm` in `lib/e1rm.dart` matches it exactly. | `E1rmFormula` in `lib/e1rm.dart` |

Both are worked out from the recorded sets. No formula ever changes a workout.

**To release this, follow [ROLLOUT.md](ROLLOUT.md).** [LIFECYCLE.md](LIFECYCLE.md) explains who may write a leaderboard score, and when. The [managed Firestore rehearsal](MANAGED_REHEARSAL.md) is written, but has **not been run**.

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
- The first hints wait up to 2 seconds for the saved choice. A save waits up to 8 seconds for the server, and is only reported as **saved** once the server accepts it. Until then it is **queued**, and is sent again after a restart. After a restart, the server's answer can arrive before the list of queued changes has been read from the device. It is kept for the person who was signed in, and settles their change once the list is read. A cached result, or one with unsent changes, is never an answer.
- If the server refuses a queued choice, for example because a coach has lost access, the app says so and shows the formula that is really saved.
- Saving only a formula in the WES2 settings cog never changes the block, so it also works offline. If other settings changed too, the block is saved first.

### Temporary formulas

Top Sets and Analytics can show results with another formula. It changes the top sets, their order, the E1RMs and the trend line. It is kept only in that screen's state and is never saved. Closing the screen, choosing another exercise or changing athlete goes back to the saved formula.

"Sort by Top E1RM" loads the athlete's full history, because a top set can be on any page. Until every workout, and every weigh-in it needs, has loaded, it says **Partial ranking**. After a failure, **Retry** continues from where it stopped, and loads nothing twice. Changing athlete or exercise drops any results still loading, and stops reading more weigh-ins.

**Offline,** it shows what this device has saved, and still says that some is missing. A saved copy can have gaps anywhere, not only at its end. So only the server's results move the starting point for the next page, or end the history. The next one replaces every saved row, so nothing is skipped or shown twice.

- **Bodyweight exercises** use the weigh-in recorded on or before each workout's day. Weigh-ins load 200 at a time (`lib/top_sets_weigh_ins.dart`), back to the oldest workout shown and the weigh-in used that day. "BW not loaded" means it has not loaded yet. "BW not recorded" means there is none. A weight is never guessed.
- **Which rows belong to an exercise** is decided by one rule, shared with Analytics (`exerciseHistoryTarget`). IDs ignore letter case, different IDs are never merged, and a name-only row is used only when it can belong to just one exercise.
- **Reads:** each workout is read once, 50 at a time. Weigh-ins are read only for bodyweight exercises. The exercise catalogue is read only when a row has no ID, or an ID that is just its name. **Not measured yet:** real phone timings on long histories (V04 in ROLLOUT.md).

### Saved workouts

The list and its summary only read. Workouts are edited in WES2.

- **Each saved record is shown by itself,** with its own ID. WES2's record for a day comes first. Others are listed under it, with a note on how they compare. Two records for one day are never added together.
- **The same sets with the same IDs** make a record a copy, "not extra training". If an exercise can only be matched by name, or the day before or after has the same sets, it is only *possibly* a copy. Older summaries could save a copy without IDs, or of the next day.
- **A record whose date can't be read** is listed under "Unknown date", never under today.
- A match **never** means that a record can be changed or deleted. The server's inventory (`functions/showcase/saved_records.js`) compares records in exactly the same way (`lib/saved_record_match.dart`).
- In the summary, rows are grouped by recorded ID. A row without an ID is never added to an exercise that has one.

### Bodyweight exercises

The athlete types the **added** load, but an E1RM needs the **total**. BB3 and the saved-workout summary choose the best set, and work out every E1RM they show, from that same total. They use the bodyweight recorded on or before that day (`lib/set_load.dart`). At 80 kg and 0 RIR, +0 × 1 is 80 kg and +20 × 1 is 100 kg. Saved, typed and suggested weights are still shown as they are.

**With no such weigh-in,** nothing that needs one is worked out. BB3 and the summary show `—`. BB3 doesn't suggest a weight, or change the suggested reps for a typed one. The planned reps and RIR still show. An older set that saved its total load can still be scored. **WES2 is unchanged:** it shows the bodyweight it uses on its card.

## Set 2+ hints

The Set 2+ search and its **1.2 kg tolerance have not changed**. It scores with the athlete's formula. When nothing is within 1.2 kg, it still suggests the closest valid result. Entered and BB3-locked weights never move.

| Example | Brzycki | GoodLift |
|---|---|---|
| Bench 170 × 1 @ 0.5, then 2 reps @ 3.0, 2.5 kg steps | 147.5 (0.957 off) | 147.5 (1.238 off: the closest, as nothing is within 1.2) |
| The same, with a 1.25 kg secondary increment | 148.75 (0.449 off) | 148.75 (0.166 off) |
| R-1 in `wes2-cascade/DECISIONS.md`: 67.5 × 12 @ 1, then RIR 0 | 52.5 × 17 | 67.5 × 11 (0.103 off) |

## One formula on each leaderboard

`functions/leaderboard/board_formula.js` stops a board from ever mixing formulas. Nothing scores on a new formula until it is approved with an exact list of boards, and `cutover.js` is the only way an existing board changes formula. Each approval also moves one **authority** to the next generation, and a replaced release can no longer score anything.

**A month closes for good at noon, New Zealand time, on the 1st of the next month.** After that, only privacy changes it. The two exceptions are a named repair, and one interrupted switch ([LIFECYCLE.md](LIFECYCLE.md)). `leaderboard_archive.js` proves that nothing else changed it, and can repair it.

**Opting out or deleting an account** saves which boards still need cleaning up, in the same transaction that removes the athlete (`leaderboardWithdrawals`). If the clean-up stops part-way, a retry, the hourly publisher or the nightly job finishes it.

**The friends list** shows official All Time scores only after the server confirms them, never from this device's cache. Until then it shows dashes, in username order. It clears them and asks again when the friends change or the app is reopened.

**This applies to every future scoring change**, including adding a lift, because those also change `LEADERBOARD_FORMULA_VERSION`. Each one needs [ROLLOUT.md](ROLLOUT.md).

## Coach check-ins

They always use the official formula. When it changes, an E1RM PB is praised only if its set was recorded after the rebuild began, or it was also a PB under the previous formula (`functions/coach/provenance.js`). The rebuild saves which sets were PBs before, using its own weigh-ins for **both** sides of every comparison. So correcting a weigh-in later can't turn old training into a new PB. Anything that cannot be decided is not praised. That includes a set after one whose load is unknown because nothing had been weighed yet. Heaviest-weight and rep PBs do not use the formula, so they are unaffected. Every formula version needs its curve in `functions/coach/e1rm_versions.js`, and a test checks this.

## Tests

| Area | Tests |
|---|---|
| Formulas, limits, inverses and Dart/JavaScript match | `test/e1rm_formula_test.dart`, `functions/test/showcase_reducer.test.js` |
| Hints when a formula does not cover a set | `test/e1rm_out_of_range_hints_test.dart` |
| Saved formulas and the picker | `test/exercise_e1rm_preferences_test.dart`, `test/exercise_formula_sync_test.dart`, `test/wes2_cog_formula_save_test.dart` |
| Bodyweight loads in BB3 and the summary | `test/bb3_bodyweight_load_test.dart`, `test/saved_workout_summary_test.dart`. Both use `test/support/set_e1rm_cases.dart`. |
| Temporary formulas on the real screens | `test/e1rm_analysis_selector_test.dart` |
| Set 2+ with all four formulas | `test/wes2_setn_solver_test.dart` (`wes2_setn_cascade_test.dart` runs Brzycki and GoodLift) |
| Full-history Top Sets, weigh-ins and shared matching | `test/top_sets_history_test.dart` |
| Saved workouts, the summary, and proof that viewing writes nothing | `test/saved_workout_summary_test.dart` |
| How saved records compare | `test/saved_record_match_test.dart` and `functions/test/saved_records.test.js`. Both use `functions/showcase/saved_record_vectors.json`. |
| Friends list order and privacy | `test/buddy_scores_test.dart` |
| Who may score, and when months close | `functions/test/leaderboard_lifecycle.test.js`, `functions/test-emulator/leaderboard_lifecycle.spec.js` |
| 1.7.61, the guard release and GoodLift running together | `functions/test-emulator/leaderboard_mixed_release.spec.js` |
| Cleaning up after someone leaves | `functions/test-emulator/leaderboard_withdrawal.spec.js` |
| Board guard, approval and cut-over | `functions/test-emulator/leaderboard_formula_cutover.spec.js`, `functions/test/leaderboard_cutover.test.js` |
| Rebuilds while people train | `functions/test-emulator/showcase_rebuild.spec.js` |
| Recovery, and completed months | `functions/test-emulator/leaderboard_recovery.spec.js` |
| Website and app snapshots | `functions/test-emulator/leaderboard_publish.spec.js`. It shows that each publish is one commit, but **not** that its reads are from one moment. Only the [managed rehearsal](MANAGED_REHEARSAL.md) can show that. |
| Coach praise and rebuilds | `functions/test-emulator/coach_rebaseline.spec.js`, `functions/test/coach_provenance.test.js` |

Worked examples of a training rule use Brzycki, which matches the old curve up to 25 total reps, so they keep their original numbers. `test/support/fixed_formula.dart` sets the formula for a test.
