# Releasing the GoodLift E1RM: activation, checks and recovery

**Nothing in this guide has been run on production.** Each step marked 🔑 needs Richard's approval at the time, and no approval covers a later step. See [README.md](README.md) for how the formulas work.

> **Never put back functions from before the formula guard** (1.7.61, `f37da5d5`, or earlier), in any state, even before anything has switched. They publish scores without an approval, they can mix formulas on a board, and **they can change completed months**. Recover with [a correction release](#correction-release) instead.

## In short

1. **Test the app** on Internal Testing, before anything changes on the server (D7).
2. **Prove recovery works,** and save a copy of every completed month (D8).
3. **Deploy 23 functions in three parts, worker first.** Standings do not change. Every live board is **held**.
4. **Rebuild every athlete's private data** from their workouts. Standings still do not change.
5. **Approve the exact boards, then switch them.** This is the activation, and the only step that changes standings.
6. **Check everything,** then release the app to production.

**Deploying activates nothing.** GoodLift scoring starts only when step 5 runs, with each board named. Until then the boards do not show new training. It is saved, and appears after the switch. **Do steps 3 to 5 in one sitting, within the agreed hold time.**

## Approved decisions

Richard approved all of these on 1 December 2026 ([full record](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7303609737)). **They approve the design only. They do not authorise any step below.**

| # | Decision |
|---|---|
| **D1** | **Completed months keep their original points, rankings and awards permanently,** including during a rebuild, rollback or recovery. Only privacy removals change them. At activation, the whole current New Zealand month and All Time are re-scored with GoodLift. Later months use GoodLift. |
| **D2** | No date in the code. Activate only when every gate below has passed, preferably **early in a New Zealand month**. Avoid the end of a month, midnight on the 1st, and the 3:30 am job. The approved list is All Time, the current month, the next month, and every later month that already has a board. |
| **D3** | Above 100 completed reps, the same curve continues. |
| **D4** | When a personal formula does not cover a set, there is no estimate and no suggested weight. Planned reps and RIR stay, including 0 RIR. Another formula is never used instead. |
| **D5** | Coach check-ins always use the official formula. A PB that only the formula change created is never praised. A real one is, even later the same day. |
| **D6** | Friends are ranked by **official All Time RE Points**. See [below](#the-friends-list-d6). |
| **D7** | Internal Testing comes before the server is deployed. Official scores are checked again after the switch. |
| **D8** | Approved in principle: a restorable point, or a tested export, must be proved before any live change. The method and any cost still need approval. |

## Approvals still needed 🔑

Record each one on [issue #12](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12) with its date and exact commit. **Keep names, IDs, scores and backup files out of GitHub, because the repository is public.**

| # | Approval | Needed before |
|---|---|---|
| 1 | The independent review passes at the exact commit being released | Step 1 |
| 2 | The merge, the version and build number, and the Internal Testing upload | Step 1 |
| 3 | The recovery method, and any cost (D8) | Step 2 |
| 4 | The longest acceptable hold, and the longest acceptable delay for old copies of the website (V01, V05) | Step 3 |
| 5 | Deploying the 23 functions | Step 3 |
| 6 | Each rebuild `--apply`: V2 for a test account, V2 for everyone, then V1 | Step 4 |
| 7 | **The exact list of boards,** after their dry run | Step 5 |
| 8 | An early coach rebuild, if wanted | Step 6 |
| 9 | Releasing the app to production | Step 7 |
| – | Repairing a completed month: the months, and the file's SHA-256 | Any `--restore --apply` |

## Checks that need evidence

The review set these checks, and **all six are still open**. [Full details](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7294161494) · [test cases for phones and live checks](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7294114659) · [recovery cases](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7294080778)

| Check | What to record | Before |
|---|---|---|
| **V01** Capacity and hold time | In a rehearsal, with people training at the same time: how many accounts were checked, the writes and time for each board, the replay time, retries, documents read, the size of the largest transaction, and the **whole hold**. The cut-over script prints the writes and times. Read the rest from Google Cloud monitoring. The script refuses a board that needs more than 450 writes. Stop if a rehearsal takes longer than the agreed hold. | Step 3 |
| **V02** Existing workouts | How many workouts are not saved under a date (V2 `--verify` counts them), how many of those are duplicates, and what to do with each group. Scoring does not use them. Before this release, the saved-workout summary could create them as duplicates. **Never delete any without separate approval.** | Step 4 |
| **V03** Recovery, and what is live | The restore test, the live function revisions, and the correction release rehearsed, with training and opt-outs since the recovery point. | Step 3 |
| **V04** Phones | An upgrade from 1.7.61+131, two devices, an athlete with their coach, offline changes, and Aurelian. | Step 3 |
| **V05** Website and gym display | All 12 views (2 periods × original or age-adjusted × everyone, men or women), both directly and through the website, and how long old copies last. | Step 7 |
| **V06** Live checks | The live checks in step 6. | Step 7 |

## Why deploying is safe

Nothing can add to a board, or change it, until that board is **open** (`functions/leaderboard/board_formula.js`). This is read in the same transaction as every score, and never cached.

| Board | What happens to it |
|---|---|
| **Open**: marked with this formula. Once the formula is approved, this also means any later month that is not on the approved list and has nothing on it. | Updated normally. The first score on an empty month also marks it. |
| **Held**: waiting for its approved switch, not approved, or a month off the list that already has entries | Nothing is added or changed. Opting out and deleting an account still work at once. |
| **Completed**: before the first approved month. Before any approval, this means every month before the current one. | **Only privacy removals change it.** |

| | After step 3 | After step 4 | After step 5 |
|---|---|---|---|
| This Month and All Time, in **every** app version and on the website | Old formula | Old formula | **GoodLift** |
| Completed months | Original | Original | **Original** |
| New training on the live boards | Saved, not shown | Saved, not shown | Shown |
| Profile records | Change as athletes train | GoodLift for everyone | GoodLift |

- **Inactive athletes:** step 4 rebuilds every account. Before approving anything, the cut-over replays the original workouts of every account with training or an entry, and **stops if one does not match**.
- **Older app versions:** the server scores the workouts itself, so the app version makes no difference. Only older apps' *personal* estimates stay on the old formula.
- **During the hold,** a profile can show GoodLift points beside an old-formula leaderboard.
- **If a month ends during the hold,** it is completed on the old formula **without the training saved since step 3**. This is why the timing in D2 matters.
- **Opting out and back in:** opting out removes the athlete from completed months and saves their exact entries privately. If they opt back in, those return unchanged. Deleting the account removes them permanently.

## The friends list (D6)

"Your Gym Buddies" was sorted by `users_public.rePoints`. That adds up each lift's best score *ever*, as worked out by older app versions, so it was an **All Time** ranking. Current versions no longer update it.

It now uses each friend's entry on the server's All Time leaderboard (`lib/social/buddy_scores.dart`), so it changes with that board at step 5. Equal scores are still sorted by username.

- Anyone who has chosen not to appear on leaderboards, or has no points, shows `—` and comes last. This respects the choice they made.
- If any scores cannot be read, none are shown. The old field is never used instead.
- Friendships, requests and who can see what have not changed. Any signed-in user could already read that board, so **no rules, index or function changes are needed**.
- Older app versions keep their old list until they are updated.

## Before you start

Run everything in PowerShell, from the release checkout, on the approved commit.

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production"
git fetch origin
git status                        # nothing uncommitted
git rev-parse HEAD                # the approved commit
gcloud config get-value project   # must be goodlift-us-storage
node --version                    # must be v22
```

- **Merging deploys nothing,** but once this is merged, `main` contains the new functions. **Until step 5 is finished, deploy functions only by following this guide.** An ordinary deploy that includes any of these 23 would start the hold, or leave old and new code running together.
- **Do not run any other leaderboard or profile script** during the release. In particular, do not run `backfill_leaderboard_medals.js` or `backfill_month_exercise_breakdown.js` with `--apply` before step 5. Until then, their checks and the monthly check also report expected differences.
- **Remove emulator logs.** Git ignores `functions/firestore-debug.log`, but a deploy would upload it. This must list nothing: `Get-ChildItem functions -Filter *.log`

**No Firestore rules, indexes or Storage rules change.**

## Step 1: Internal Testing 🔑

Follow the GoodLift release workflow, but **leave out its Firebase deploy**. Use the next unused version: 1.7.62+132 is expected, but check Play Console first. Keep every existing signed AAB. Complete V04 before going on.

The app works safely with the current server, which works out every official score. Until step 5, some profile figures the app works out itself can differ slightly from the server's.

## Step 2: recovery point and completed months 🔑

### Recovery point (D8)

```powershell
gcloud firestore databases describe --database="(default)" --project=goodlift-us-storage --format="value(pointInTimeRecoveryEnablement,versionRetentionPeriod,earliestVersionTime)"
```

This only shows the setting. **It does not prove that a restore works.** If it is off, or does not go back far enough, choose an option with Richard: turn it on, or make and test an export. Both can cost money. Then restore some standings **into a separate database, never over the live one**. Compare them, and record the recovery time and the earliest time you can restore to (V03).

### A copy of every completed month

Take this shortly **before** step 3. It is how you prove that completed months never changed.

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production\functions"
$archive = "$HOME\Documents\goodlift-archive-$(Get-Date -Format yyyyMMdd-HHmm).json"
node scripts/leaderboard_archive.js --project goodlift-us-storage --capture --file "$archive"
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"   # must be UNCHANGED
```

- **The file holds names, IDs and scores.** Keep it private, and outside the repository. Record only its SHA-256, and any month marked `NOTE`.
- Keep using this same PowerShell window, or write down the file's path. You will need it again.

### Nothing else running

- In the Firestore console, `profileRebuildJobs` must have no document whose `status` is `queued`, `running` or `error`. **This matters because an old rebuild can change completed months.** Check again just before step 3.
- Save the live revisions, so that you can tell old code from new:
  ```powershell
  gcloud run services list --project=goodlift-us-storage --format="table(metadata.name,status.latestReadyRevisionName,status.traffic)"
  ```
- Run the inventory. It only reads. Before step 3 it must say `State: not-started`.
  ```powershell
  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --inventory
  ```

## Step 3: deploy 23 functions in three parts 🔑

**Never run `npm run deploy`, and never use `--force`.**

A trace of every deployed function found 38 that load a changed file. These 23 can behave differently. The other 15 are in `coach/coach_mode.js`. They only call `reevaluateEnrollment`, which has not changed, so they are not deployed. The 23 do not all update at the same moment, so **the order matters**:

- **The old rebuild worker rewrites every month an athlete has, including completed ones.** Any formula mismatch starts a rebuild. If another function updated first, the old worker could pick up its rebuild. **So the new worker goes first, on its own.**
- The old functions for workouts, weigh-ins and leaderboards compare formula versions, and leave a mismatch to the worker. This comes from reading the code, so **rehearse it (V03)**. The archive comparison at the end of this step checks the result.

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production"
$parts = @(
  @('showcaseRebuildWorker'),
  @('leaderboardOnPublicProfileWrite','leaderboardOnShowcaseWrite','leaderboardOnVisibilityWrite',
    'leaderboardReconcileDaily','leaderboardMedalsOnEntryWrite','leaderboardAgeOnEntryWrite',
    'leaderboardPublicPublisher','publicLeaderboard'),
  @('showcaseOnWorkoutWrite','showcaseOnWeightWrite','showcaseOnSexChange','showcaseOnExerciseUnitWrite',
    'coachAnalyticsOnWorkoutWrite','coachAnalyticsOnWeightWrite','coachOnAthleteSettingsWritten',
    'coachOnAthleteAssignmentsWritten','coachOnCoachAssignmentsWritten','coachCheckpointScheduler',
    'coachReviewContext','coachPrepareCheckInCopy','coachUndoCheckIn','coachSkipCheckIn')
)
if (($parts | ForEach-Object { $_ }).Count -ne 23) { throw "Expected 23 functions" }
Get-Date   # the hold starts now
```

Deploy **one part at a time**. Change `0` to `1`, and then to `2`:

```powershell
$only = ($parts[0] | ForEach-Object { "functions:$_" }) -join ','
firebase deploy --only $only --project goodlift-us-storage
Write-Output "exit: $LASTEXITCODE"
```

**After each part,** before you start the next:

1. Run the `gcloud run services list` command again. Every function in that part must have a **new revision with 100% of the traffic**. The exit code alone does not prove this. Service names are in lower case.
2. **Then wait 10 minutes.** Old code that is still running can finish during that time (the longest limit is 9 minutes). Event retries go to the new revision.
3. Check the logs for errors, and check `profileRebuildJobs` again.

- The known `publicLeaderboard` IAM warning can make part 2 exit 2. Accept it only if all 8 functions updated, that function has 100% of its traffic on the new revision, and the website feed still works without signing in.
- **If a part fails, deploy that same part again from the same commit.** Do not go on, start a rebuild or put anything back. The boards stay as they are.
- If the 3:30 am job runs during the hold, *"leaderboard boards need their formula cut-over"* is **expected**.

**When all three parts are finished:**

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production\functions"
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --inventory
```

They must say `UNCHANGED` and `State: not-started`. Privacy removals are listed separately, and are allowed. Anything else means **stop**: see [Recovery](#recovery).

## Step 4: rebuild private data 🔑

Both rebuilds only read workouts. They stay correct while people train, and can be run again. **Get each `--apply` approved after its dry run.**

```powershell
# V2: profile records, day scores and monthly profiles. Held boards do not change.
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --uid <one test account> --apply --force
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --apply --force
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --verify   # must be CLEAN

# V1: still used for proof videos and as a fallback
node scripts/backfill_profile_showcase.js --project goodlift-us-storage
node scripts/backfill_profile_showcase.js --project goodlift-us-storage --apply --force
node scripts/backfill_profile_showcase.js --project goodlift-us-storage --verify      # must be clean
```

- **`--verify` replays the original workouts** and compares every saved day, not only the final records. Someone training during the check can look like a mismatch, so it waits and checks again before reporting one. V2 also counts workouts not saved under a date (V02).
- **Do not skip V1.** Most saved V1 days keep only their heaviest set and the best set *under the old formula*. GoodLift can rank a different set first, and only a replay of the workouts can find it. `--force` matters because some athletes can already look up to date.
- In 1.7.61, V2 took about 3¼ minutes for 77 accounts. V1, the checks and any retries take longer, so use the times from V01.

## Step 5: approve and switch the boards 🔑 (this changes standings)

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage
```

The dry run changes nothing. It shows counts and shortened hashes, never names. Check that:

- it ends with **`READY`**, and says `everything matches`
- **`Boards to switch`** lists exactly these: All Time, the current month, the next month (even if it has no board yet), and any later month that already has one (D2). `--apply` refuses any other list.
- `entries after`, and the changes and removals, are what you expect ([Expected changes](#expected-changes))
- the time used so far, plus the rehearsed switch time, is **within the agreed hold**

**After approval of that exact list,** copy it into `--periods`. **The quotes are needed,** because PowerShell splits a list with commas. For example:

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --apply --periods "2026-12,2027-01,all_time"
Get-Date   # the hold ends when every board has switched
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --verify    # must be CLEAN
node scripts/backfill_profile_monthly.js --project goodlift-us-storage --verify       # must be CLEAN
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"   # must be UNCHANGED
```

- `--apply` checks every board and replays every workout again. It then saves the approved list, and switches each board in **one transaction** with its age scores, silver and medals. Finally, it refreshes every athlete once, publishes the website and app snapshots, and checks them. **A blocker or mismatch found by its checks stops it before anything is approved.**
- **A single board is never mixed.** The boards switch one after the other, so for a moment they can be on different formulas.
- **If it stops, run `--apply` again without `--periods`.** It uses the saved list even after midnight on the 1st, and never adds a completed month. `--inventory` and `--verify` both list the steps that are left.
- `--verify` also checks every snapshot stored on the server. It cannot see copies kept elsewhere: up to 10 minutes in a running function, and up to an hour each at Cloudflare and in browsers ([PUBLIC_FEED.md](../../functions/leaderboard/PUBLIC_FEED.md)).

## Step 6: check the live system (V05, V06)

- All 23 functions are active on their new revisions with no new errors. `leaderboard boards need their formula cut-over` no longer appears in the logs.
- All 12 views match in 1.7.61, the new app, the website and the gym display: order, ties, totals, medals, silver and age counts. Record how long each takes to update.
- With a test account: log, edit and delete a set, and the score follows each time. Changing only its RIR, or the personal formula, never changes it. Opt out and back in, and check each place.
- The friends list matches the All Time board. Anyone hidden shows `—`.
- **Completed months** have not changed, by the archive comparison and in the app.
- **Coach check-ins:** there is nothing to run. Before an athlete's next report, the server rebuilds their analytics. At the moment it starts, it also saves every set from the last 42 days. An E1RM PB is praised only if its set was recorded after that, or it was also a PB under the old formula (`functions/coach/provenance.js`). Check one set from before the rebuild, and a real improvement later that same day.
  - **To rebuild sooner** 🔑, check the dry run of `node rebootstrap_coach_analytics.js`, then add `--apply`. It uses the server's own rebuild, which keeps anything saved while it runs. It never replaces a rebuild that is already running, and it exits 1 if any athlete was not rebuilt. **Never use a version of this script from before this release.**

## Step 7: release the app to production 🔑

Release it after step 6, with V05 and V06 recorded, following the GoodLift release workflow. If the app goes out first, scores are still safe, because the server works out every official score.

## Recovery

**First, stop. Do not run any more `--apply` steps.** No board is ever half-switched, so there is no need to rush. Then run these two commands, which only read:

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --inventory
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"
```

| What you find | What it means | What to do |
|---|---|---|
| A deploy part failed, or you cannot tell which code is live | Old and new code may both be running | **Do not rebuild or switch anything.** Compare the revisions and traffic with your saved list, and deploy that part again from the same commit. Then run both commands again. |
| A rebuild stopped or failed | Boards have not changed | Fix the cause and run the same rebuild again. Then run its `--verify`. |
| `not-started` | Standings have not changed | Keep these functions. Fix the problem in a new guarded commit. It can keep these version numbers **only if its scores are exactly the same**. Otherwise, use a correction release. |
| `part-way` | Some steps after the approval are left. Every board is still on one formula. | Fix the cause, then run `--apply` again without `--periods`. Check with `--verify`. This includes a failure while publishing. |
| `switched`, but scores are wrong | The boards are complete, but the formula or data is wrong | Use a correction release. Restoring old documents is not enough, because training and privacy choices have changed since. |
| `unclear` | Something does not add up | **Treat it as switched.** Settle each `PROBLEM` listed first. |
| A completed month is `DIFFERENT` | Something changed a permanent result | Follow [Repair a completed month](#repair-a-completed-month). |
| The app has a problem, but the server is fine | Scores are not affected | Use the normal app release process. Leave the saved personal formulas alone, because older versions ignore them. |

### Repair a completed month

```powershell
node scripts/leaderboard_archive.js --project goodlift-us-storage --restore --file "$archive"   # dry run
```

1. Find out why it changed, and **stop whatever changed it first**.
2. 🔑 Get approval for the exact months and the file's SHA-256.
3. Run the dry run's suggested options: `--apply --periods "<months>" --sha256 <hash>`. Then run `--compare` again.

Each month is repaired in one transaction, using everyone's **current** choice. Nobody who has opted out or deleted their account comes back. It never changes a live board. It refuses a month if the medals cannot be worked out again after someone has left. Someone must decide those. Opt-outs handled by the old functions, before step 3, have no private copy to bring back, so check `--compare` if one of those athletes opts back in.

### Correction release

This is the only way back to the old curve, or to any other scoring change.

1. Create a branch from the **released** commit. **Keep the guard, the approval, the cut-over, the archive tools and the separate personal formulas.**
2. Change the curve in `functions/showcase/e1rm_spec.js` and in the official part of `lib/e1rm.dart`.
3. **Use version numbers that have never been used:** `SHOWCASE_FORMULA_VERSION = 3`, `kE1rmFormulaVersion = 3` and `RE_POINTS_FORMULA_VERSION = 6`. The board formula becomes `lb2-agg2-re6-e1rm3`. With an old number, old records would look up to date.
4. Add version 3 to `functions/coach/e1rm_versions.js`, or the coach tests fail. Without it, coach check-ins could not tell which PBs the next change created.
5. Regenerate the fixtures, check them independently, run every test suite, and get an independent review.
6. Follow this guide again **from the start**, with a new archive copy, new approvals and a new board list. Boards stay on their current formula until they switch. **Every month that is complete by then stays on the formula it has,** including any completed on GoodLift.

This was rehearsed on the emulator for every state, with completed months frozen (`functions/test-emulator/leaderboard_recovery.spec.js`). **It has not been rehearsed with production data (V03).**

## Known limits

- **Late corrections:** a month that ends **after** activation still accepts late corrections on the same formula, as months do today. It freezes at the next formula change. Please confirm this is what you want.
- **Hidden when a month ended:** someone hidden at that time has no entry in it, so opting back in later does not add one.
- **Size:** a board that needs more than 450 writes is refused. At 77 athletes, a board needs up to about 160. Much larger boards need a new design first.
- **Bodyweight sets:** the E1RM beside each set in WES2 and BB3 uses the load as typed, so it uses only the added weight. This has not changed. BB3's hint comparison now uses the total load.

## Expected changes

GoodLift compared with the old formula (Brzycki up to 25 reps, then Epley with 0.0333):

| Completed reps | 1 | 2 | 3 | 5 | 8 | 10 | 12 | 15 | 20 | 25 | 26 | 30 | 40 | 60 | 100 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Change in E1RM | 0% | 0% | −0.02% | −0.17% | −0.96% | −2.1% | −3.9% | −8.0% | −19.4% | −36.9% | +3.3% | +2.9% | −0.8% | −12.8% | −34.4% |

RE Points change by the same percentage for a given set. Singles do not change. Higher-rep sets lose the most, so **athletes who score mostly from higher reps can drop in the rankings, and a different set can become the best.** Around 26–30 reps, some sets score slightly more. Sex, bodyweight, exercise and age adjustments do not change.

**Proof videos** stay with the exact set they show, and the server never deletes them. If another set becomes the record, the old video is not shown on it, and the athlete can add a new one.

## Future scoring changes

The guard covers **every** change to `LEADERBOARD_FORMULA_VERSION`, including a new lift or factor. Each one needs this whole guide, its own approval and its own list of boards. Boards stay held until they switch. If that is missed, the nightly job logs an error each day until it is done.
