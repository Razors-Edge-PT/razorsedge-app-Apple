# Releasing the GoodLift E1RM: activation, migration and rollback

> **Do not follow this guide yet.** The independent review found problems in its activation, rebuild and rollback steps. It will be rewritten once the corrections are finished (batch G on issue #12). Until then, some commands below no longer match the code. **Never put back functions from before the formula guard.** They can change completed months.

**Nothing here has been run on production.** Deploying, each step with `--apply`, and the app release all need Richard's approval at the time. See [README.md](README.md) for how the formulas work.

## In short

1. **Deploy the functions.** Standings do not change. Every existing board is **held** on its current formula.
2. **Rebuild every athlete's private data** from their workouts, including inactive athletes. Standings still do not change.
3. **Cut over.** This is the activation. Each live board switches to GoodLift in one transaction, with its age scores, silver and medals.
4. **Release the app** (expected to be 1.7.62+132).

There is no activation date in the code: GoodLift scoring starts when step 3 runs. From step 1 to step 3, live boards do not show new training. It is saved, and appears at the cut-over. **Run steps 1–3 in one sitting.** Rebuilding V2 for 77 accounts took about 3¼ minutes in the 1.7.61 release. V1 and the checks take extra time.

## Decisions for Richard

| # | Decision | Built to do now | Recommendation |
|---|---|---|---|
| **D1** | Completed months | **Keep their original results** | **Keep them.** They were won under the published rules. All time and the current month move to GoodLift. Re-scoring one later is possible but changes past results (step 7). |
| **D2** | Release timing | Any time. The cut-over re-scores the whole current month. | **Early in a month**, so it changes as little of a running competition as possible. **Avoid the last two days of a month** (see below). |
| **D3** | Above 100 completed reps | The same curve continues | Keep. Stopping at 100 would let a harder set score no more. |
| **D4** | A personal set its formula does not cover, such as 37 Brzycki reps | No estimate or suggested weight. Planned reps and RIR stay. | Keep. Switching formulas would rank one exercise on two scales. |
| **D5** | Coach check-in E1RMs | The official GoodLift formula | Keep one formula on the server. |
| **D6** | Friends list order | **Not changed.** It sorts by the old `users_public.rePoints`, which only older app versions still update, using points worked out on the phone. | Remove or replace it in a separate change. It is not a leaderboard, but it does rank people by old scores. |

## Why deploying alone is safe

Without the guard, deploying would have started an uncontrolled migration. Training could trigger an athlete's full rebuild, which re-sums **every month they have, including completed ones**. The nightly job would add up to 100 more athletes. Installed apps cannot tell the formulas apart, so boards would have ranked athletes on two scales.

A board is now **held** while it still has entries from another formula and `leaderboards/{period}.entryFormulaVersion` is not the deployed one. Nothing can add a new-formula entry to it. See `functions/leaderboard/board_formula.js`.

| | After step 1 | After step 2 | After step 3 |
|---|---|---|---|
| This Month and All Time, in **every** app version | Old formula | Old formula | **GoodLift** |
| Website boards | Old formula | Old formula | **GoodLift** |
| Completed months | Original results | Original results | **Original results** (D1) |
| New training on the live boards | Saved, not shown yet | Saved, not shown yet | Shown |
| Profile records and the profile's monthly tab | Change as athletes train | GoodLift for everyone | GoodLift |
| Opting out or deleting an account | Works at once | Works at once | Works at once |

- **Inactive athletes:** step 2 rebuilds every account, whether or not they train. The cut-over checks every account again and **changes nothing** if any visible athlete who has trained or is on that board is not ready.
- **Older app versions:** scores come from workouts on the server, so everyone is scored the same way. Older versions keep their old *personal* estimates and hints until updated, and never read the saved formulas.
- **Between steps 1 and 3,** a profile can show GoodLift points beside an old-formula leaderboard.
- **The end of a month:** if a month ends before the cut-over, it becomes a completed month on the old formula. Training saved since step 1 would then be **missing from its result**. Avoid the last two days of a month, New Zealand time.
- **Completed boards:** after step 1, later edits do not change a completed old-formula result. Removals still do. Someone who opts out of one and opts back in does not return to it.

## Before you start

Run everything from the release checkout, in PowerShell. Use the exact commit that passed review.

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production"
git fetch origin
git status
git rev-parse HEAD
gcloud config get-value project   # must be goodlift-us-storage
node --version                    # must be v22
```

1. Get the approvals above, and an independent review.
2. Check that the live functions still match the last release. Stop if anything is unexpected.
3. **Take a backup.** Every score can be rebuilt from workouts, but restoring an *old* standing exactly also needs the old code. Check that point-in-time recovery is on:
   ```powershell
   gcloud firestore databases describe --database="(default)" --project=goodlift-us-storage --format="value(pointInTimeRecoveryEnablement,versionRetentionPeriod)"
   ```
   If it is off, decide whether to turn it on or export the data before you continue. Both can cost money.
4. Check that no rebuild is running or has failed: in the Firestore console, look in `profileRebuildJobs` for a `status` of `queued`, `running` or `error`. Any of them blocks the cut-over, whose dry run also lists them.
5. **Remove emulator logs.** Running the emulator tests creates `functions/firestore-debug.log`. Git ignores it, but `firebase.json` does not, so a deploy would upload it. This should list nothing:
   ```powershell
   Get-ChildItem functions -Filter *.log
   ```
   If it lists a log, delete it: `Remove-Item functions\firestore-debug.log`

**No Firestore rules, indexes or Storage rules change.**

## Step 1: deploy 23 functions

These are every function that can behave differently: 13 for profiles and leaderboards, and 10 for coach check-ins. The 15 functions in `coach/coach_mode.js` (13 `coachMode*` functions, `coachOnCoachAthleteLinkWritten` and `coachOnAccountEntitlementWritten`) can load a changed file. They only use it to clean up enrolments, never its E1RM code, so they do not need deploying. Deploy all 10 coach functions together: they share one version check.

**Never run `npm run deploy`, and never use `--force`.**

```powershell
$names = @(
  'showcaseOnWorkoutWrite','showcaseOnWeightWrite','showcaseOnSexChange','showcaseRebuildWorker',
  'showcaseOnExerciseUnitWrite','leaderboardOnPublicProfileWrite','leaderboardOnShowcaseWrite',
  'leaderboardOnVisibilityWrite','leaderboardReconcileDaily','leaderboardMedalsOnEntryWrite',
  'leaderboardAgeOnEntryWrite','leaderboardPublicPublisher','publicLeaderboard',
  'coachAnalyticsOnWorkoutWrite','coachAnalyticsOnWeightWrite','coachOnAthleteSettingsWritten',
  'coachOnAthleteAssignmentsWritten','coachOnCoachAssignmentsWritten','coachCheckpointScheduler',
  'coachReviewContext','coachPrepareCheckInCopy','coachUndoCheckIn','coachSkipCheckIn'
)
if ($names.Count -ne 23) { throw "Expected 23 functions" }
$only = ($names | ForEach-Object { "functions:$_" }) -join ','
firebase deploy --only $only --project goodlift-us-storage
Write-Output "exit: $LASTEXITCODE"
```

- The known `publicLeaderboard` IAM warning can make this exit 2. Accept it only after checking that all 23 functions updated, that revision has 100% of its traffic, and the website feed still works. Treat anything else as a failure.
- **Wait at least 10 minutes** after the last function updates, so no old instance can still write. If an old-formula score arrives late after the cut-over, it cannot hold the board again. The nightly job queues that athlete for a rebuild.
- If the 3:30 am job runs before the cut-over, an error saying *"leaderboard boards need their formula cut-over"* is **expected**. After the cut-over, it means something is wrong.

## Step 2: rebuild private data

Both rebuilds read the original workouts and never change them. **Review each dry run before its `--apply`.**

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production\functions"

# V2: profile records, day scores and monthly profiles. Held boards are skipped.
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --uid <one test account> --apply --force
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --apply --force
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --verify   # must be CLEAN

# V1: still used for proof videos and as a fallback
node scripts/backfill_profile_showcase.js --project goodlift-us-storage
node scripts/backfill_profile_showcase.js --project goodlift-us-storage --apply --force
node scripts/backfill_profile_showcase.js --project goodlift-us-storage --verify      # must be clean
```

**Do not skip V1.** On most lifts, a V1 day keeps only its heaviest set and its best set *under the old formula*. The first save after the deploy ranks those saved sets, not the full workout, and marks the result up to date. A set GoodLift ranks higher can be missing until this rebuild reads the workouts. `--force` matters because those athletes already look up to date.

Run the monthly `--verify` after step 3. It compares profiles with the leaderboards, so it reports expected differences until then. The same applies to `backfill_leaderboard_medals.js` and `backfill_month_exercise_breakdown.js`. Do not run those two with `--apply` before the cut-over.

## Step 3: cut over (this changes standings)

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage
```

The dry run reads each board consistently and writes nothing. For This Month and All Time it shows how many entries change, rank changes, the largest change, medals and any blockers. It prints counts and shortened hashes, never names or IDs. Check that:

- it ends with **`READY`**
- `entries after` is the number of athletes you expect
- `to change / remove` removes no one unexpected
- the changes are believable (see [Expected changes](#expected-changes))

**With Richard's approval of that dry run:**

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --apply
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --verify
```

`--apply` checks every board before it switches any. Each board then changes in **one transaction**. Finally, it refreshes each athlete once, republishes the website and checks the result.

- The two boards switch one after the other, so for a moment one can be on GoodLift and the other not. **A single board is never mixed.**
- If it stops part-way, each board is still on one formula. Fix the cause and run it again. Finished boards are left alone.
- A board that needs more than 450 writes is refused. At 77 athletes a board needs fewer than 160. Much larger boards need a new design first.

**Then check the monthly profiles:**

```powershell
node scripts/backfill_profile_monthly.js --project goodlift-us-storage --verify   # must be CLEAN
```

## Step 4: coach check-ins

**Nothing to run.** Before an athlete's next report (Monday or Thursday), the server rebuilds their analytics from their workouts. It also saves the date of the change (`e1rmRebaselinedAtKey`), so an E1RM PB from before that date is never added to a client message. A PB caused only by the new formula therefore cannot be praised.

Until then, analytics can briefly compare new results with old bests. The rebuild replaces anything that produces.

To rebuild sooner, review the dry run and then use `--apply`:

```powershell
node rebootstrap_coach_analytics.js
```

> **Use only the version of this script from this release or later.** Earlier versions do not save that date, so the first reports could praise PBs created only by the formula change.

## Step 5: check the live system

- All 23 functions are active, with no new errors in their logs. Look for `leaderboard boards need their formula cut-over`, which should no longer appear.
- The app and website show the same top 20 for This Month and All Time. The website updates at the cut-over and then every hour.
- Age-adjusted boards, male and female boards, medals and silver all load.
- With a test account: log a set, edit it, then delete it. The score should follow each time. Opt out of leaderboards, check that you disappear from both boards, then opt back in and check that you return.
- A completed month has not changed.

## Step 6: release the app

Release it **after** the cut-over, following the GoodLift release workflow. Use the next unused version (1.7.62+132 is expected, but check Play Console). Keep every existing signed AAB. If the app has to go out first, nothing breaks, because the server works out every official score. Some profile E1RMs the app works out itself, such as those for bodyweight lifts, can differ slightly from the server's until the cut-over.

For the same reason, an **Internal Testing** build can safely go out before step 1. It lets hints, saved formulas and temporary formulas be tested on a phone before standings change. Test official scores after the cut-over.

## Step 7 (optional): re-score a completed month

**Only if Richard chooses this for D1. It changes a past result.** Each month is named and checked separately:

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --period 2026-10 --include-closed
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --period 2026-10 --include-closed --apply
```

- An entry whose account has been deleted cannot be re-scored, so it blocks the month. `--drop-unscorable` removes it and everyone below moves up. Decide that for each month.
- Silver uses each athlete's age on the last day of that month.
- Someone who opted out of that month and has since opted back in is **added back**, because the whole month is rebuilt.
- This cannot be undone without a backup.

## Expected changes

GoodLift compared with the old formula (Brzycki up to 25 reps, then Epley with 0.0333):

| Completed reps | 1 | 2 | 3 | 5 | 8 | 10 | 12 | 15 | 20 | 25 | 26 | 30 | 40 | 60 | 100 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Change in E1RM | 0% | 0% | −0.02% | −0.17% | −0.96% | −2.1% | −3.9% | −8.0% | −19.4% | −36.9% | +3.3% | +2.9% | −0.8% | −12.8% | −34.4% |

RE Points change by the same percentage for a given set. Singles do not change. Higher-rep sets lose the most, so **athletes who score mostly from higher reps can drop in the rankings, and a different set can become the best.** Around 26–30 reps, some sets score slightly more. Sex, bodyweight, exercise and age adjustments do not change.

**Proof videos** stay with the exact set they show, and the server never deletes them. If another set becomes the record, the old video is not shown on it, and the athlete can add a new one.

## Rollback

| When | What to do |
|---|---|
| **After step 1 or 2, before the cut-over** | Standings on held boards have not changed. Go back to the previous release's functions, as described below. |
| **After the cut-over** | **Do not put the old functions back.** The old code has no guard, so it would mix formulas on every board. Release the old curve as a **new** version instead. |
| **App only** | Use the normal release process. Older versions ignore the saved formulas, so leave those documents alone. |

### Before the cut-over

1. Check whether any board was **created** after step 1, such as a new month. In the Firestore console, look in `leaderboards` for a document whose `entryFormulaVersion` is the new formula. Its scores are on the new formula too. If there is one, **do not put the old functions back**, because that board would become mixed. Use the next section instead.
2. Otherwise, deploy the same 23 functions from the previous release's commit (`f37da5d5`, 1.7.61).
3. Still on that commit, rebuild V2, V1 and the monthly profiles with their dry run, `--apply --force` and `--verify` steps. (The monthly script has no `--force`.) The old nightly job will not find inactive athletes, because their leaderboard entries still look current.
4. If any coach analytics were rebuilt on GoodLift, the old server sees them as out of date and rebuilds them before that athlete's next report. **Do not use the old re-bootstrap script.**

### After the cut-over: restore the old curve as a new version

1. On a new branch from the released commit, restore the old curve in `functions/showcase/e1rm_spec.js` and in the official part of `lib/e1rm.dart`. **Keep the guard, the cut-over and the separate personal formulas.**
2. Use version numbers that have never been used: `SHOWCASE_FORMULA_VERSION = 3`, `kE1rmFormulaVersion = 3` and `RE_POINTS_FORMULA_VERSION = 6`. Never go back to an old number, or its old records would look up to date.
3. Regenerate the fixtures, check each change independently, and run every test suite.
4. Follow this guide again from the start. Boards stay on GoodLift until the new cut-over, so they never mix.

### If something looks wrong part-way

Stop, and do not run any more `--apply` steps. No board is ever half-switched, so there is no need to rush a fix. Before the cut-over, live boards stay as they are. After it, they keep updating on GoodLift.

## Future scoring changes

The guard covers **every** change to `LEADERBOARD_FORMULA_VERSION`, including a new lift or factor. Boards stay held after any such deploy until someone runs the cut-over, so **include steps 2 and 3 in every scoring release**. If one is missed, the nightly job logs an error each day until it is done.
