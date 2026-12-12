# Releasing the GoodLift E1RM: activation, checks and recovery

**Nothing in this guide has been run on production.** Each step marked 🔑 needs Richard's approval at the time, and no approval covers a later step. See [README.md](README.md) for how the formulas work, and [LIFECYCLE.md](LIFECYCLE.md) for the rules that every release follows.

> **Once the guard release (P) is live, never deploy functions from before it** (1.7.61, `f37da5d5`, or earlier), in any state. They publish scores without an approval, they can mix formulas on a board, and **they can change closed months**. No deploy order makes them safe. Before GoodLift is approved, the way back is P. After that, recover with [a correction release](#correction-release) instead.

## Two releases

| | Guard release (**P**) | GoodLift (**G**) |
|---|---|---|
| Scores | Exactly the same as 1.7.61's | GoodLift |
| Rules that protect the boards | All of them | All of them |
| When it is deployed | **Nothing is held, and nothing is rebuilt** | Boards are **held** until its approval |
| Functions | The 24 in `functions/release/functions.json`: the 14 that write to a board, publish one or close a month, and the 10 for coaches | The same list |

P is the commit just before G. It differs from G in only two files, `functions/showcase/e1rm_spec.js` and `functions/showcase/re_points.js`. Issue #12 records both exact commits.

**Why two?** Each 1.7.61 function holds its own copy of the old leaderboard code, and its workout trigger can rescore a closed month by itself. P scores exactly as 1.7.61 does, so the two can safely run together while P takes over. P cannot stop 1.7.61, though. So a protected copy is made **before** P is deployed. It is compared again after the old code has drained, and any change to a closed month in between stops the release (CR04.b).

1.7.61's coach functions are the same: they would put their formula back over GoodLift analytics (CR04.c). P's coach functions never touch analytics that a newer release owns, so they replace 1.7.61's in step 3. After that, every function that writes to a board, or to coach analytics, follows the rules, and G can be deployed **in any order**.

## In short

1. **Test the app** on Internal Testing, before anything changes on the server (D7).
2. **Prove recovery works** (D8).
3. **Bootstrap the scoring authority and deploy P's closer before a month ends. Once that month is final, save the protected copy, deploy the rest of P** (every function in `functions/release/functions.json`), and **prove from evidence that no old code is still running**. Scores do not change.
4. **Compare closed months with that copy, and replay private data,** before going on.
5. **Deploy G** (the same list). Standings do not change, but every live board is now **held**.
6. **Rebuild every athlete's private data** from their workouts. Standings still do not change.
7. **Approve the exact boards, then switch them.** This is the activation, and the only step that changes standings.
8. **Check everything,** then release the app to production.

**Deploying activates nothing.** GoodLift scoring starts only in step 7, with each board named. During the hold, new training is saved but not shown on the boards. It appears after the switch. **Do steps 5 to 7 in one sitting, within the agreed hold time.** P has no hold, so step 3 can be done on an earlier day.

**A month closes for good at noon, New Zealand time, on the 1st of the next month.** Its result is what was **saved** before noon, and who takes part is decided by their choice at midnight. The closer (`leaderboard/closer.js`, LIFECYCLE.md) reads exactly that from the database, as it was committed one microsecond before midnight and noon, and finalises the month once. Approval is refused from midnight until that month is final.

## Approved decisions

Richard approved all of these on 1 December 2026 ([full record](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7303609737)). **They approve the design only. They do not authorise any step below.**

| # | Decision |
|---|---|
| **D1** | **Completed months keep their original points, rankings and awards permanently,** including during a rebuild, rollback or recovery. Only privacy removals change them. At activation, the whole current New Zealand month and All Time are re-scored with GoodLift. Later months use GoodLift. |
| **D2** | No date in the code. Activate only when every gate below has passed, preferably **early in a New Zealand month**. Avoid the end of a month, the whole morning of the 1st, and the 3:30 am job. The approved list is All Time, the current month, the next month, and every later month that already has a board. |
| **D3** | Above 100 completed reps, the same curve continues. |
| **D4** | When a personal formula does not cover a set, there is no estimate and no suggested weight. Planned reps and RIR stay, including 0 RIR. Another formula is never used instead. |
| **D5** | Coach check-ins always use the official formula. A PB that only the formula change created is never praised. A real one is, even later the same day. |
| **D6** | Friends are ranked by **official All Time RE Points**. See [below](#the-friends-list-d6). |
| **D7** | Internal Testing comes before the server is deployed. Official scores are checked again after the switch. |
| **D8** | Approved in principle: a restorable point, or a tested export, must be proved before any live change. The method and any cost still need approval. |
| **Closing time** | **A month closes permanently at noon, New Zealand time, on the 1st of the next month.** Approved on 2 December 2026 ([record](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7321770167)). |

## Approvals still needed 🔑

Record each one on [issue #12](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12) with its date and exact commit. **Keep names, IDs, scores and backup files out of GitHub, because the repository is public.**

| # | Approval | Needed before |
|---|---|---|
| 1 | The independent review passes at the exact commits being released, P and G | Step 1 |
| 2 | The merge, the version and build number, and the Internal Testing upload | Step 1 |
| 3 | The recovery method, and any cost (D8) | Step 2 |
| 4 | The [managed Firestore rehearsal](MANAGED_REHEARSAL.md), and its cost | Before it runs. It must pass before step 7. |
| 5 | **Bootstrapping the authority, deploying P's closer, and then the rest of P's functions** (`functions/release/functions.json`). This approval does not cover G. | Step 3 |
| 5a | Any repair that the comparison in step 4 needs: the months, and the file's SHA-256 | Step 4 |
| 6 | The longest acceptable hold, and the longest acceptable delay for old copies of the website (V01, V05) | Step 5 |
| 7 | **Deploying G's functions** (the same list) | Step 5 |
| 8 | Each rebuild `--apply`: V2 for a test account, V2 for everyone, then V1 | Step 6 |
| 9 | **The exact list of boards,** after their dry run | Step 7 |
| 10 | An early coach rebuild, if wanted | Step 8 |
| 11 | Releasing the app to production | Step 9 |
| – | Going back to P after G has been deployed | Any time before step 7 |
| – | Repairing a closed month: the months, and the file's SHA-256 | Any `--restore --apply` |
| – | Restoring a damaged or rolled-back authority from its verified approvals: the exact `--expect` | Any `--restore-authority --apply` |
| – | What to do with a month the closer could not prove (OD2) | Before anything relies on it |
| – | Turning on point-in-time recovery, and its cost (OD1: recommended, not authorised) | Step 2 |

## Checks that need evidence

The review set these checks, and **all six are still open**. Each is a separate release gate, and passing one never covers another. So is the [managed Firestore rehearsal](MANAGED_REHEARSAL.md), which is the only way to prove that publishers read one consistent moment. The emulator can't show that. [Full details](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7294161494) · [test cases for phones and live checks](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7294114659) · [recovery cases](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7294080778)

| Check | What to record | Before |
|---|---|---|
| **V01** Capacity and hold time | In a rehearsal, with people training at the same time: how many accounts were checked, the writes and time for each board, the replay time, retries, documents read, the size of the largest transaction, and the **whole hold**. The cut-over script prints the writes and times. Read the rest from Google Cloud monitoring. The script refuses a board that needs more than 450 writes. Stop if a rehearsal takes longer than the agreed hold. | Step 5 |
| **V02** Existing workouts | How many workouts are not saved under a date, and what to do with each group. V2 `--verify` counts them by how **all** their sets compare with the athlete's other records: `exact`, `ambiguous`, `wrongDay`, `similar`, `unique`, `noDate` or `nonScoring` (`functions/showcase/saved_records.js`). Scoring does not use them. Before this release, the saved-workout summary could create copies without exercise IDs, or of the next day. **A count is never evidence that one can be deleted, not even an `exact` one.** Running this on production data, and any repair, each need separate approval. | Step 6 |
| **V03** Recovery, and what is live | The restore test; the live function revisions; and P, G, going back to P, and a correction release, all rehearsed. Include training and opt-outs since the recovery point, and an interrupted opt-out. **Also:** that managed Firestore serves read-only transactions and queries at a microsecond read time within the last hour, including deleted and later-created documents; that a read time that has gone is refused (and how); the closer's E and C captures and timings on real data; the archive's collection-group listing at one read time; the drain manifest from real `gcloud` output. The emulator shows each of these locally; it proves none of them. | Step 3 |
| **V04** Phones | An upgrade from 1.7.61+131; two devices; an athlete with their coach; and Aurelian. Offline: saved formula changes after a restart, Top Sets from an incomplete cache and then reconnected, and the friends list after someone opts out on another device. Time Top Sets on a long history, and leave it while weigh-ins load. | Step 3 |
| **V05** Website and gym display | All 12 views (2 periods × original or age-adjusted × everyone, men or women), both directly and through the website, and how long old copies last. | Step 9 |
| **V06** Live checks | The live checks in step 8. | Step 9 |

## Why deploying is safe

Nothing can add to a board, or change it, until that board is **open**. This is read in the same transaction as every score, and never cached. [LIFECYCLE.md](LIFECYCLE.md) has every rule, and lists everything that can write to a board.

- **One release may score: the one the authority names, and only if it agrees with the WHOLE activation history.** Before any approval, the authority is generation 0: 1.7.61's formula, which P uses too. It is an explicit document, bootstrapped once in step 3. Every decision reads the whole `leaderboardActivation` collection with one query, in its own transaction, and checks that the approvals form one chain (generation 1 replacing the base formula, each later one replacing the one before) and that the authority names the latest. **A missing, damaged, rolled-back or disagreeing authority is never positive:** every board is held, and no release writes private scores, advances a rebuild or hands anything over (CR01.a). Only an approval can change the authority. The same transaction saves the approval, with the formula it replaced, and moves the authority on by one generation, so the release it replaces can't score anything after that.
- **A board is open** only if its formula **and** generation both match the authority. A marker on its own opens nothing.
- **A release that was passed over can never be approved.** If the documents are damaged, every board is held.

| Board, once G is deployed | What happens to it |
|---|---|
| **Open**: after approval, a board that has switched. An empty later month that is not on the approved list also opens, and its first score marks it. | Updated normally |
| **Held**: every live board until its switch, and any board marked by another release | Nothing is added or changed. Opting out and deleting an account still work at once. |
| **Closed**: every month from noon on the 1st of the next one, whatever is approved | **Only privacy changes it,** apart from a named repair or the one exception below |

| | After step 3 (P) | After step 5 (G) | After step 6 | After step 7 |
|---|---|---|---|---|
| This Month and All Time, in **every** app version and on the website | Old formula | Old formula | Old formula | **GoodLift** |
| Closed months | Original | Original | Original | **Original** |
| New training on the live boards | **Shown** | Saved, not shown | Saved, not shown | Shown |
| Profile records | Old formula | Change as athletes train | GoodLift for everyone | GoodLift |

- **Inactive athletes:** step 6 rebuilds every account. Before approving anything, the cut-over replays the original workouts of every account with training or an entry, and **stops if one does not match**.
- **Older app versions:** the server scores the workouts itself, so the app version makes no difference. Only older apps' *personal* estimates stay on the old formula.
- **During the hold,** a profile can show GoodLift points beside an old-formula leaderboard.
- **If a month closes before approval,** it stays on the old formula **without the training saved during the hold**. This is why the timing in D2 matters.
- **If an approved month closes before it switches,** its closer switches and finalises it, in one transaction, from what was saved before noon, including the training saved during the hold. The cut-over command refuses to touch it. If the closer could not prove the month, it has **lapsed**: it keeps its old result, marked unresolved, and the other boards can still finish.
- **Late changes count by when they were saved.** A change saved before noon on the 1st counts for that month even if its trigger arrives later, or never: the closer reads the database as it was committed before noon. A change saved at or after noon never changes the month. It still counts for the athlete's profile, analytics and All Time.
- **Opting out and back in:** opting out removes the athlete from every board. For every month that is over, including one still settling, it saves their exact entries privately. If they opt back in, those return unchanged. Deleting the account removes them permanently.
- **An interrupted opt-out or deletion:** the boards that still need cleaning up are saved in the same transaction that removes the athlete. A retry, the hourly publisher or the nightly job finishes the work, whichever release is live.

## The friends list (D6)

"Your Gym Buddies" was sorted by `users_public.rePoints`. That adds up each lift's best score *ever*, as worked out by older app versions, so it was an **All Time** ranking. Current versions no longer update it.

It now uses each friend's entry on the server's All Time leaderboard (`lib/social/buddy_scores.dart`), so it changes with that board at step 7. Equal scores are still sorted by username.

- Anyone who has chosen not to appear on leaderboards, or has no points, shows `—` and comes last. This respects the choice they made.
- **Only the server's answer is used, never this device's cache,** which can still hold someone who has since opted out. Until the server answers, or if any part fails, everyone shows `—` in username order. Scores are cleared and read again when the friends change or the app is reopened. The old field is never used instead.
- Friendships, requests and who can see what have not changed. Any signed-in user could already read that board, so **no rules, index or function changes are needed**.
- Older app versions keep their old list until they are updated.

## Before you start

Run everything in PowerShell. **Use G's commit for everything except bootstrapping the authority, deploying P, and the verifiers and replays of step 4, which run from P** (they compare with P's formula while P is the active release). Read-only comparisons and candidate inventories may run from G. Apply an archive repair only from the positively active full commit.

**Paste the full 40-character commits from issue #12. A short or abbreviated hash is never enough.**

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production"
git fetch origin
$P = "<the approved P commit: all 40 characters, from issue #12>"
$G = "<the approved G commit: all 40 characters, from issue #12>"
foreach ($c in @($P, $G)) {
  if ($c -notmatch '^[0-9a-f]{40}$') { throw "Not a full commit: $c" }
  if ((git rev-parse --verify "$c^{commit}") -ne $c) { throw "Not this commit: $c" }
}
git status --short                # must print nothing
git merge-base --is-ancestor $P $G; "exit $LASTEXITCODE"    # 0
git diff --stat $P $G -- functions    # exactly e1rm_spec.js and re_points.js
if ((git rev-parse "${P}:functions/package-lock.json") -ne (git rev-parse "${G}:functions/package-lock.json")) { throw "The lockfiles differ" }
git switch --detach $G
if ((git rev-parse HEAD) -ne $G) { throw "This is not G" }
$names = (Get-Content functions\release\functions.json -Raw | ConvertFrom-Json).functions.name
"$($names.Count) functions"       # the release list, from the commit itself
gcloud config get-value project   # must be goodlift-us-storage
node --version                    # must be v22
```

- **Merge with a merge commit. Never squash or rebase.** Either would replace P and G with commits that were never tested, and P could be lost.
- **Merging deploys nothing,** but once this is merged, `main` contains G's functions. **Until step 7 is finished, deploy functions only by following this guide.** An ordinary deploy that includes any function in `functions/release/functions.json` would start the hold. Before P is live, it would also leave 1.7.61 and G running together, which P exists to prevent.
- **Do not run any other leaderboard or profile script** during the release, and **never run one from an older checkout**. A local script does not show up in the checks of what is live. In particular, do not run `backfill_leaderboard_medals.js` or `backfill_month_exercise_breakdown.js` with `--apply` before step 7. Until then, their checks and the monthly check also report expected differences.
- **Remove emulator logs.** Git ignores `functions/firestore-debug.log`, but a deploy would upload it. This must list nothing: `Get-ChildItem functions -Filter *.log`

**No Firestore rules, indexes or Storage rules change.**

## Step 1: Internal Testing 🔑

Follow the GoodLift release workflow, but **leave out its Firebase deploy**. Use the next unused version: 1.7.62+132 is expected, but check Play Console first. Keep every existing signed AAB. Complete V04 before going on.

The app works safely with the current server, which works out every official score. Until step 7, some profile figures the app works out itself can differ slightly from the server's.

## Step 2: recovery point 🔑 (D8)

```powershell
gcloud firestore databases describe --database="(default)" --project=goodlift-us-storage --format="value(pointInTimeRecoveryEnablement,versionRetentionPeriod,earliestVersionTime)"
```

This only shows the setting. **It does not prove that a restore works.** If it is off, or does not go back far enough, choose an option with Richard: turn it on, or make and test an export. Both can cost money. Then restore some standings **into a separate database, never over the live one**. Compare them, and record the recovery time and the earliest time you can restore to (V03).

**Restoring the live database is never the way to undo a release.** It would also undo training, opt-outs and account deletions since that time.

## Step 3: deploy the guard release (P) 🔑

**Never run `npm run deploy`, and never use `--force`.** Avoid the whole morning of the 1st, and the 3:30 am job. Do 3a to 3g in order, and record each result.

For the first December 2026 activation the owner accepts the recorded results through November as observed. Complete approvals, V04 and the D8 recovery proof first. Bootstrap from P (3a), inventory OLD routes (3c), then capture and bind the reference below **before replacing any OLD writer**. On this path skip the advance deployment in 3b and the ordinary capture in 3d. Deploy the entire P list in 3e, including the closer for December's future midnight/noon. Keep the existing safe operating window. If it is missed, qualify the next normal open period. No November replay or reconstruction is required.

From the clean repository root, use the full P/G commits already verified above. The file is private. Keep the same file on interruption.
```powershell
git switch --detach $P
Set-Location functions
$archive = "$HOME\Documents\goodlift-observed-November-2026.json"
node scripts/leaderboard_archive.js --project goodlift-us-storage --capture --observed-legacy 2026-11 --p $P --g $G --file "$archive"
if ($LASTEXITCODE -ne 0) { throw "Capture failed; recover the original reference if it already exists" }
(Get-FileHash -Algorithm SHA256 $archive).Hash.ToLower()
```
Obtain approval for that exact hash, month, project, T0 and pair. Set `$approvedHash` to the independently recorded approved value. Binding writes one create-only receipt. On retry the same binding is idempotent.
```powershell
node scripts/leaderboard_archive.js --project goodlift-us-storage --bind-reference --observed-legacy 2026-11 --p $P --g $G --sha256 $approvedHash --file "$archive"
if ($LASTEXITCODE -ne 0) { throw "Stop before replacing any writer" }
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"
if ($LASTEXITCODE -ne 0) { throw "Reconcile changes to the observed reference" }
Set-Location ..
```
After positive OLD retirement, before G and after cutover, repeat the comparison against this same receipt. Separately approve any exact-period repair from the active artifact with the original hash. Respect current consent, deletion and the originating account. At step 7 include `--artifact $G --reference-hash $approvedHash` on the first December approval. Rebuild historical All Time and the full open December under GoodLift, plus the normal D2 future boards. November and earlier stay outside that manifest. Subsequent closings use ordinary E/C snapshots.

For ordinary releases, the latest preceding month must qualify under the standard closer rules. Steps 3a and 3b precede that month end, with 3c–3g in the next safe window.

### 3a. Bootstrap the scoring authority (from P)

P scores nothing until the authority exists. 1.7.61 never reads it.

```powershell
git switch --detach $P
Set-Location functions
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --bootstrap            # dry run
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --bootstrap --apply    # must say CREATED
Set-Location ..
git switch --detach $G
```

It refuses if any approval exists or any board is marked. **That means the authority was lost after an activation. Never bootstrap then:** stop, and see [Recovery](#recovery).

### 3b. Deploy P's closer, before the month ends

The closer is the only function that finalises a month (LIFECYCLE.md). The protected copy in 3d must have its **latest closed month final from its closing records**, never a month whose late, earned changes could still arrive. So the closer runs before P's other functions, for one whole month end. It only reads at fixed read times, writes server-only closing records, and finalises the month once, from them.

Deploy it at least a day before the month ends, never on the 1st:

```powershell
git switch --detach $P
if ((git rev-parse HEAD) -ne $P) { throw "This is not P" }
if (git status --short) { throw "The checkout is not clean" }
firebase deploy --only functions:leaderboardMonthCloser --project goodlift-us-storage
git switch --detach $G
```

On the 1st, check the logs from 00:00 and from 12:00 New Zealand time. After 13:00, the month must be **final**:

```powershell
Set-Location functions
node scripts/leaderboard_closer.js --project goodlift-us-storage --status    # FINAL
Set-Location ..
```

- **`unprovable`** means a capture could not finish within its read-time window (one hour without point-in-time recovery). That month keeps its result, marked unresolved, and the owner decides (OD2). **Do not go on with this month:** repeat 3b at the next month end.
- While 1.7.61 is still live it can change the final month again. That is found in step 4, and repaired from the closing records, which keep every result earned before noon.

### 3c. Record everything that is live, as evidence

Save these files in a new folder outside the repository, with the date in its name. **Every** revision with traffic or a tag counts, with **its own** timeout. So does every trigger route.

```powershell
$live = "$HOME\Documents\goodlift-live-before-P-$(Get-Date -Format yyyyMMdd-HHmm)"
New-Item -ItemType Directory $live | Out-Null
gcloud projects describe goodlift-us-storage --format=json | Out-File -Encoding utf8 "$live\project.json"
gcloud firestore databases describe --database="(default)" --project=goodlift-us-storage --format=json | Out-File -Encoding utf8 "$live\database.json"
gcloud run services list --project=goodlift-us-storage --region=us-central1 --format=json | Out-File -Encoding utf8 "$live\run-services.json"
gcloud run revisions list --project=goodlift-us-storage --region=us-central1 --format=json | Out-File -Encoding utf8 "$live\run-revisions.json"
gcloud scheduler jobs list --project=goodlift-us-storage --location=us-central1 --format=json | Out-File -Encoding utf8 "$live\scheduler-jobs.json"
# Firestore triggers live in the database's location, which can differ from the functions'.
$db = gcloud firestore databases describe --database="(default)" --project=goodlift-us-storage --format="value(locationId)"
foreach ($loc in @('us-central1', $db) | Select-Object -Unique) {
  gcloud eventarc triggers list --project=goodlift-us-storage --location=$loc --format=json | Out-File -Encoding utf8 "$live\eventarc-$loc.json"
}
Set-Location functions
# Set this only for the pre-P inventory of the approved December transition.
$phase = @()
if ($beforeFirstDecemberInstallation) { $phase = @('--before-observed') }
node scripts/release_drain_manifest.js --dir "$live" --out "$live\manifest.json" @phase
if ($LASTEXITCODE -ne 0) { throw "Incomplete release inventory" }
Set-Location ..
```

- `release_drain_manifest.js` lists, for every function in `functions/release/functions.json`, each routed revision (traffic **or a tag**) with **that revision's own `timeoutSeconds`**, each Eventarc trigger with its region, destination and filters, and each scheduler job. **It stops if any of them is missing.** Its wait is the longest routed timeout plus five minutes.
- In the Firestore console, `profileRebuildJobs` must have no document whose `status` is `queued`, `running` or `error`.

### 3d. Save the protected copy, before P (from G)

**This copy is the protected result of every closed month.** It is made while only 1.7.61 and the closer are live.

```powershell
Set-Location functions
$archive = "$HOME\Documents\goodlift-archive-before-P-$(Get-Date -Format yyyyMMdd-HHmm).json"
node scripts/leaderboard_archive.js --project goodlift-us-storage --capture --file "$archive"
Get-FileHash -Algorithm SHA256 $archive    # record only this hash
Set-Location ..
```

- It reads everything in **one** read-only transaction at one moment: **which months exist** (board documents, and boards that only have entries), their contents, every saved copy, everyone's choice and every month's closing status. It checks that nothing it read was written after that moment, and refuses while a withdrawal is being cleaned up.
- Each month is labelled: **final-records** (finalised by its closer: its reference is its closing records), **legacy** (closed before the closer's first month: its reference is the result observed in this copy) or **provisional** (closing, unprovable, or never closed: never judged or repaired). **It refuses to save a copy whose latest closed month is not final-records.**
- **The file holds names, IDs and scores.** Keep it private, and outside the repository. Record only its SHA-256.

### 3e. Deploy the rest of P's functions

```powershell
git switch --detach $P
if ((git rev-parse HEAD) -ne $P) { throw "This is not P" }
if (git status --short) { throw "The checkout is not clean" }
if (Get-ChildItem functions -Filter *.log) { throw "Remove the emulator logs first" }
$names = (Get-Content functions\release\functions.json -Raw | ConvertFrom-Json).functions.name
$only = ($names | ForEach-Object { "functions:$_" }) -join ','
Get-Date
firebase deploy --only $only --project goodlift-us-storage
Write-Output "exit: $LASTEXITCODE"
git switch --detach $G            # every other command runs from G, except step 4's verifiers
```

- The known `publicLeaderboard` IAM warning can make it exit 2. Accept it only if every function in the list updated, that function has 100% of its traffic on the new revision, and the website feed still works without signing in.
- **If it fails part-way, deploy P again from the same commit.** P and 1.7.61 score identically, so scores stay right while both run. But until the last old function stops, 1.7.61 can still change a closed month. 3d's copy and the closing records catch that in step 4. **Do not go on to step 5.**

### 3f. Prove that no old code is running

Do all of this, in order, and record the results. **A successful deploy does not prove it.**

1. Make a new evidence folder as in 3c, named `after-P`, and run the manifest on it. Every function must have **a new revision with 100% of the traffic**, and **no revision listed in the 3c manifest** may keep any traffic or a tag. Every trigger route must lead to the new revisions.
2. **Wait the 3c manifest's wait** (its longest routed timeout, plus five minutes) after the last revision got all its traffic. Event retries go to the new revision.
3. Write down the time the wait ended, in UTC. Check that **none of the revisions in the 3c manifest** has logged anything since:
   ```powershell
   $since = "<that time, for example 2026-12-10T01:30:00Z>"
   $old = (Get-Content "$live\manifest.json" -Raw | ConvertFrom-Json).rows.revisions.revision
   $names = ($old | ForEach-Object { 'resource.labels.revision_name="' + $_ + '"' }) -join ' OR '
   $filter = 'resource.type="cloud_run_revision" AND timestamp>="' + $since + '" AND (' + $names + ')'
   $filter | Set-Clipboard
   $filter
   ```
   Paste it into **Logs Explorer** for `goodlift-us-storage`, with a time range that covers it. It must find nothing. **Don't pass this filter to `gcloud` from PowerShell 5.1.** It removes the quotes. Then change only the time, to one **before** the deployment, and run it again. It **must** find entries, or the filter is wrong and proves nothing.
4. In the Firestore console, `profileRebuildJobs` must have nothing `queued`, `running` or `error`.
5. Confirm that nobody is running a script from an older checkout.

6. For the unguarded OLD → P transition, also require **affirmative retirement**. Preserve the before-P manifest. Under separate operational authority, collect successful terminal Cloud Run revision deletion operations for every revision in its inventory, including zero-traffic revisions. Use the V03-qualified method in the intended runtime. A failed operation, an initial audit entry, a timeout, and an empty log search cannot establish retirement. Keep the release commits and recovery artifacts. Any required revision retirement is a separately authorised operator action. This procedure never deletes a service.
7. Prove the retirement with the **four-part rule** (owner, 2026-12-12). Cloud Run writes its `DeleteRevision` audit entries with no `operation` field, so a query for `operation.last=true` never matches them (qualified in V03 part 2). Under the separate approval of step 6, `tool/e1rm_recovery/retire_revisions.js` (dry run, then `--apply --confirm-before-sha256 <the before-P manifest's SHA-256>`) deletes the revisions and writes `retirement-operations.json`, `retirement-audit.json` and `retirement-quiet.json` into its new `--evidence` folder, `$retire`. If it stops after its deletions, run it again with `--complete "$retire"` and a new `--evidence` folder: that deletes nothing and collects the evidence again. If Cloud Run refused some deletions (HTTP 429 is its per-minute write quota), add `--apply`: it deletes only what remains, and proves all of them together. A refused request is recorded with its own failed audit entry, and does not count. An OLD revision is retired only when **all four** hold, each for this project, service and revision:
   1. its deletion operation, read back from Cloud Run, is done with no error, and its response is that revision's deletion, with a `deleteTime`;
   2. the Admin Activity log holds **exactly one** `google.cloud.run.v2.Revisions.DeleteRevision` entry for exactly that revision, with OK status, within 60 s of that `deleteTime`;
   3. a GET of the revision returns exactly HTTP 404, and the fresh inventory below no longer lists it;
   4. nothing but audit entries has logged for it since its `deleteTime`, read at least 300 s later, and the same filter finds entries from before the deletions.

   A failed or missing API response never counts. Then collect the Run, Scheduler and Eventarc inventories again into a new folder, `$afterRetired`, as in 3c. Reset the pre-installation switch to false. Keep the before-P directory and this one distinct. Run from the repository root:

   ```powershell
   Copy-Item "$retire\retirement-operations.json","$retire\retirement-audit.json","$retire\retirement-quiet.json" "$afterRetired"
   node tool/e1rm_recovery/release_routes.js --g <exact G worktree> --dir "$afterRetired" --out "$afterRetired\manifest.json" --retirement-from "$beforeP\manifest.json"
   if ($LASTEXITCODE -ne 0) { throw "OLD retirement proof incomplete" }
   ```

   The manifest keeps G's checks: complete manifests, each revision gone from the fresh inventory, and one 100% successor route. It replaces only G's `operation.last` audit clause with the rule above, and the evidence must name this before-P manifest's SHA-256.
   Reconcile any dropped or outstanding invocation, retry and queued job. Compare the original protected reference again. If the managed platform cannot supply or qualify this evidence, hold activation at V03. The guarded P → G transition retains its positive authority and handoff checks.

### 3g. Check P

With a test account, log, edit and delete a set. Its board must follow each time, on the old formula. **If P's scores differ from 1.7.61's in any way, stop.**

## Step 4: compare closed months, and replay private data

**Only after step 3 is proved.** Everything here only reads.

The archive comparison does not depend on the formula, so it runs from G. **The two replays compare private data with P's formula, which is the active one, so they run from exact P.** They refuse to run from a release that is not active (CR04.b/replay).

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production"
git switch --detach $P
if ((git rev-parse HEAD) -ne $P) { throw "This is not P" }
Set-Location functions
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --verify              # must be CLEAN
node scripts/backfill_profile_showcase.js --project goodlift-us-storage --verify                 # must be clean
Set-Location ..
git switch --detach $G
if ((git rev-parse HEAD) -ne $G) { throw "This is not G" }
Set-Location functions
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"   # must be UNCHANGED
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --inventory            # must be State: not-started
```

- **`UNCHANGED` means only privacy has changed a closed month since the copy.** Opting out, returning and deleted accounts are listed separately, and are allowed. A final month is compared with what its **closing records** and everyone's current choice give. A legacy month is compared with the copy.
- **`PROVISIONAL` means a month is still closing, or could not be proved.** It is never judged, and never repaired from a copy. Stop until its closer has finished it, or the owner has decided (OD2).
- **`DIFFERENT` means something else changed a completed result while P was being deployed.** Usually it was a 1.7.61 function. **Stop.** Find the cause. Then 🔑 switch to the positively active P commit, verify HEAD, and repair exactly those months with `--artifact $P` and the dry run's `--apply --periods "<months>" --sha256 <hash>`. A final month is finalised again from its closing records: a result earned before noon is kept, and anything saved after it is removed. A legacy month is put back to the copy. The repair keeps everyone's **current** privacy choice, and refuses an entry whose account had already gone (add `--orphans remove` only after deciding it). Then `--compare` again.
- **The replays** compare every athlete's private data with their workouts. A 1.7.61 function that handled a late event after P had taken over can leave old training there. Rebuild each athlete reported, **from P's commit** (🔑, as in step 6), then replay again from P.

## Step 5: deploy GoodLift (G) 🔑

**The hold starts now.** Do steps 5 to 7 in one sitting. Before starting, check that the time left before the month ends is comfortably longer than the agreed hold. Never start on the morning of the 1st.

Check again, from G, that the archive is `UNCHANGED`, the inventory says `State: not-started`, and every function in the list is still on P's revisions. Save a new evidence folder and manifest, as in 3c, with a name that says `before-G`.

A trace of every deployed function found 39 that load a changed file. The ones in `functions/release/functions.json` can behave differently (its test, `test/release_functions.test.js`, fails if an export of a scoring module is missing from it). The other 15 are in `coach/coach_mode.js`. They only call `reevaluateEnrollment`, which has not changed, so they are not deployed. **They can be deployed in any order**, because P and G both follow the same rules. P's coach functions never claim, rebuild, apply to or report from analytics that G has rebuilt. A workout event that reaches one fails, and is retried until it reaches G.

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production"
$all = (Get-Content functions\release\functions.json -Raw | ConvertFrom-Json).functions.name   # G's own list
if (Compare-Object $all $names) { throw "G's list differs from P's: stop and trace it" }
if ((git rev-parse HEAD) -ne $G) { throw "This is not G" }
if (git status --short) { throw "The checkout is not clean" }
if (Get-ChildItem functions -Filter *.log) { throw "Remove the emulator logs first" }
$only = ($all | ForEach-Object { "functions:$_" }) -join ','
Get-Date   # the hold starts now
firebase deploy --only $only --project goodlift-us-storage
Write-Output "exit: $LASTEXITCODE"
```

- **Prove that every function is on G, as in 3f,** for the whole list: a new revision with 100% of the traffic, the `before-G` manifest's wait, and the logs of **every** revision in the `before-G` manifest. Until every function is on G, do not start step 6. A rebuild could be handed between P and G.
- **If it fails part-way, deploy G again from the same commit.** Any mixture of P and G keeps closed months, privacy and training safe. Boards can be held while both run.
- If the 3:30 am job runs during the hold, *"leaderboard boards need their formula cut-over"* is **expected**.
- **To give up on G before step 7** 🔑, see [Going back to P](#going-back-to-p-only-before-approval).

Then run these. They must say `UNCHANGED` and `State: not-started`. Privacy changes are listed separately, and are allowed. Anything else means **stop**: see [Recovery](#recovery).

```powershell
Set-Location "C:\Projects\goodlift_app\GoodLift_production\functions"
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --inventory
```

## Step 6: rebuild private data 🔑

Both rebuilds only read workouts. They stay correct while people train, and can be run again. **Get each `--apply` approved after its dry run.**

```powershell
# V2: profile records, day scores and monthly profiles. Held boards do not change.
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --uid <one test account> --apply --force
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --apply --force
node scripts/backfill_profile_showcase_v2.js --project goodlift-us-storage --verify --candidate   # must be CLEAN

# V1: still used for proof videos and as a fallback
node scripts/backfill_profile_showcase.js --project goodlift-us-storage
node scripts/backfill_profile_showcase.js --project goodlift-us-storage --apply --force
node scripts/backfill_profile_showcase.js --project goodlift-us-storage --verify --candidate      # must be clean
```

- **`--verify` replays the original workouts** and compares every saved day, not only the final records. It refuses from a release that is not active, because it would compare with the wrong formula (CR04.b). Here G is still a candidate, checking **its own** rebuild, so `--candidate` says so. Never add it in step 4. Someone training during the check can look like a mismatch, so it waits and checks again before reporting one. V2 also counts workouts not saved under a date (V02). It prints only counts, and changes none of them.
- **Do not skip V1.** Most saved V1 days keep only their heaviest set and the best set *under the old formula*. GoodLift can rank a different set first, and only a replay of the workouts can find it. `--force` matters because some athletes can already look up to date.
- In 1.7.61, V2 took about 3¼ minutes for 77 accounts. V1, the checks and any retries take longer, so use the times from V01.

## Step 7: approve and switch the boards 🔑 (this changes standings)

**This is the point of no return.** The approval replaces P in the same transaction. Once it succeeds, even if no board has switched yet, **never go back to P or 1.7.61**.

The [managed Firestore rehearsal](MANAGED_REHEARSAL.md) must have passed first.

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage
```

The dry run changes nothing. It shows counts and shortened hashes, never names. Check that:

- it ends with **`READY`**, and says `everything matches`
- **`Boards to switch`** lists exactly these: All Time, the current month, the next month (even if it has no board yet), and any later month that already has one (D2). `--apply` refuses any other list.
- `entries after`, and the changes and removals, are what you expect ([Expected changes](#expected-changes))
- the time used so far, plus the rehearsed switch time, is **within the agreed hold**, and finishes well before the month ends
- it is not between midnight on the 1st and the moment the month that ended is final. Approval is refused then, and while that month is unprovable.

**After approval of that exact list,** copy it into `--periods`. **The quotes are needed,** because PowerShell splits a list with commas. For example:

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --apply --periods "2026-12,2027-01,all_time"
Get-Date   # the hold ends when every board has switched
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --verify    # must be CLEAN
node scripts/backfill_profile_monthly.js --project goodlift-us-storage --verify       # must be CLEAN
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"   # must be UNCHANGED
```

- `--apply` checks every board and replays every workout again. It then lists the boards **once more, inside the approval's own transaction**, so one that has just appeared is never missed. That transaction saves the approved list and moves the authority to the next generation. Each board then switches in **one transaction** with its age scores, silver and medals. Finally, it refreshes every athlete once, publishes the website and app snapshots, and checks them. **A blocker or mismatch found by its checks stops it before anything is approved.**
- **A single board is never mixed.** The boards switch one after the other, so for a moment they can be on different formulas.
- **If it stops, run `--apply` again without `--periods`.** It uses the saved list even after midnight on the 1st, and never adds a board. **If an approved month closes before it switches, its closer switches and finalises it** from what was saved before noon, in one transaction, and records it as settled. If the closer could not prove it, it has lapsed, and keeps its old result, marked unresolved. `--inventory` and `--verify` both list the steps that are left, and any month that has lapsed.
- `--verify` also checks every snapshot stored on the server. It cannot see copies kept elsewhere: up to 10 minutes in a running function, and up to an hour each at Cloudflare and in browsers ([PUBLIC_FEED.md](../../functions/leaderboard/PUBLIC_FEED.md)).

## Step 8: check the live system (V05, V06)

- Every function in `functions/release/functions.json` is active on its new revision with no new errors. `leaderboard boards need their formula cut-over` no longer appears in the logs.
- All 12 views match in 1.7.61, the new app, the website and the gym display: order, ties, totals, medals, silver and age counts. Record how long each takes to update.
- With a test account: log, edit and delete a set, and the score follows each time. Changing only its RIR, or the personal formula, never changes it. Opt out and back in, and check each place. `leaderboardWithdrawals` must be empty once each one finishes.
- The friends list matches the All Time board. Anyone hidden shows `—`.
- **Completed months** have not changed, by the archive comparison and in the app.
- **Coach check-ins:** there is nothing to run. Before an athlete's next report, the server rebuilds their analytics. At the moment it starts, it also saves every set from the last 42 days. An E1RM PB is praised only if its set was recorded after that, or it was also a PB under the old formula (`functions/coach/provenance.js`). The rebuild saves which sets were PBs, so correcting a weigh-in later can't create one. Check one set from before the rebuild, and a real improvement later that same day.
  - **To rebuild sooner** 🔑, check the dry run of `node rebootstrap_coach_analytics.js`, then add `--apply`. It uses the server's own rebuild, which keeps anything saved while it runs. It never replaces a rebuild that is already running, and it exits 1 if any athlete was not rebuilt. **Never use a version of this script from before this release.**

## Step 9: release the app to production 🔑

Release it after step 8, with V05 and V06 recorded, following the GoodLift release workflow. If the app goes out first, scores are still safe, because the server works out every official score.

## Recovery

**First, stop. Do not run any more `--apply` steps.** No board is ever half-switched, so there is no need to rush. Then run these two commands, which only read:

```powershell
node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --inventory
node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "$archive"
```

| What you find | What it means | What to do |
|---|---|---|
| **P** is only partly deployed, or you can't prove that 1.7.61 has stopped | 1.7.61 may still be changing closed months | **Do not rebuild or switch anything.** Deploy P again from the same commit, and repeat the whole proof in 3e. Then step 4 compares with the copy made before P. |
| The comparison in step 4 is `DIFFERENT` | Something other than privacy changed a closed month after the copy | **Stop.** Find the cause, then repair exactly those months from the copy made before P (step 4). A copy made after P is never the reference. |
| The inventory reports that the activation history is not positive (a missing, damaged or rolled-back authority, or a damaged approval) | The authority does not agree with every approval. Every board is held, nobody scores or hands over, privacy still works | **Treat it as switched.** Never bootstrap it again: `--bootstrap` refuses. Find out how it happened. Then 🔑 run `--restore-authority --expect <formula>@<generation>` as a dry run: it rebuilds the authority **only** from a verified chain of approvals, and names the result. Get that exact result approved, then add `--apply`. If the approvals themselves are damaged, it refuses: that needs its own review, never a hand edit. |
| **G** is only partly deployed, or you can't tell which code is live | P and G may both be running. Both follow the rules. | **Do not rebuild or switch anything.** Deploy G again, or [go back to P](#going-back-to-p-only-before-approval). Prove which code is live, then run both commands again. |
| A rebuild stopped or failed | Boards have not changed | Fix the cause and run the same rebuild again. Then run its `--verify`. |
| `not-started` | Nothing is approved, and standings have not changed | Deploy G again, or [go back to P](#going-back-to-p-only-before-approval). A fix to G can keep its version numbers **only if its scores are exactly the same**. Otherwise, use a correction release. |
| `part-way` | Some steps after the approval are left. Every board is still on one formula. | Fix the cause, then run `--apply` again without `--periods`. Check with `--verify`. This includes a failure while publishing. If a month has lapsed, it keeps its old result, and the rest can still finish. |
| `superseded` | A newer release has been approved. This one can't score. | Use **that** release for everything. Never deploy this one again. |
| `switched`, but scores are wrong | The boards are complete, but the formula or data is wrong | Use a correction release. Restoring old documents is not enough, because training and privacy choices have changed since. |
| `unclear` | Something does not add up. If the authority or an approval is damaged, every board is held. | **Treat it as switched.** Settle each `PROBLEM` listed first. Never edit the authority or an approval by hand to open a board. |
| `leaderboardWithdrawals` still has documents after the next hourly and nightly jobs | Someone's removal is committed, but part of its clean-up keeps failing | **This is a privacy problem, so act quickly.** Find and fix the failing step in the logs. Never delete the document, because it lists what still needs cleaning up. The next hourly job tries again. |
| A closed month is `DIFFERENT` | Something changed a permanent result | Follow [Repair a closed month](#repair-a-closed-month). |
| The app has a problem, but the server is fine | Scores are not affected | Use the normal app release process. Leave the saved personal formulas alone, because older versions ignore them. |

### Going back to P (only before approval)

🔑 This needs its own approval. **It is safe only if the inventory, run from G, says `State: not-started`: the activation history is positive, at generation 0 (the bootstrapped authority and no approval at all), and no approval has been tried.** A missing, damaged or rolled-back authority is `unclear`, never `not-started`, and is no proof that nothing was approved. If an approval may have succeeded, or the state is anything else, **do not do this: recover forward only**.

1. Deploy every function in the list from **P**, with the commands in 3e. Prove which code is live, as in 3f, from a new manifest.
2. P's coach functions never take back analytics that G has rebuilt. Those athletes' reports wait until G is deployed again. **Never put 1.7.61's back.**
3. 🔑 Some private data may already be on GoodLift. P rebuilds it when an athlete trains. To finish everyone now, run the V2 and V1 rebuilds **from P's commit**, with the same dry runs, approvals and checks as step 6. Then go back to G's commit.
4. From G, the archive must be `UNCHANGED`, and the inventory must say `not-started`. Check that the live boards update again.

P and G running together were tested in every order on the emulator (`leaderboard_mixed_release.spec.js`). **Rehearse it under V03 before relying on it.**

### Repair a closed month

```powershell
node scripts/leaderboard_archive.js --project goodlift-us-storage --restore --file "$archive"   # dry run
```

1. Find out why it changed, and **stop whatever changed it first**.
2. 🔑 Get approval for the exact months and the file's SHA-256.
3. Switch to the owner-approved full active SHA, check HEAD, and add `--artifact <full-active-SHA>` to the dry run's suggested options: `--apply --periods "<months>" --sha256 <hash>`. Then run `--compare` again.

Run it from the release that is **active** now. A **final** month is finalised again from its closing records, with everyone's current choice: it keeps every result earned before noon and removes anything saved after it. A **legacy** month is put back to the copy. A **provisional** month is refused. It refuses a replaced release, a month that has not closed, and a legacy board that was switched after the copy was made. Each month is repaired in one transaction, using everyone's **current** choice. Nobody who has opted out or deleted their account comes back. It never changes a live board. It refuses a month if the medals cannot be worked out again after someone has left. Someone must decide those. Opt-outs handled by 1.7.61, before P, have no private copy to bring back, so check `--compare` if one of those athletes opts back in.

### Correction release

Once G is approved, this is the only way back to the old curve, or to any other scoring change. **Recovery only ever goes forward:** it is a new formula with a new generation. Deploying P by mistake would stop the boards updating, but nothing would be mixed or rescored. Deploy the active release again.

1. Create a branch from the **released** commit. **Keep the guard, the approval, the cut-over, the archive tools and the separate personal formulas.**
2. Change the curve in `functions/showcase/e1rm_spec.js` and in the official part of `lib/e1rm.dart`.
3. **Use version numbers that have never been used:** `SHOWCASE_FORMULA_VERSION = 3`, `kE1rmFormulaVersion = 3` and `RE_POINTS_FORMULA_VERSION = 6`. The board formula becomes `lb2-agg2-re6-e1rm3`. With an old number, old records would look up to date. Every number must be **at least as high** as in every release so far, and at least one must be higher. A release that isn't newer is refused, and so is one that was passed over.
4. Add version 3 to `functions/coach/e1rm_versions.js`, or the coach tests fail. Without it, coach check-ins could not tell which PBs the next change created.
5. Regenerate the fixtures, check them independently, run every test suite, and get an independent review.
6. Follow this guide again **from the start, without step 3**. G already follows the rules, so no guard release is needed. Make a new archive copy, and get new approvals and a new board list. Trace which functions changed again. Update `functions/release/functions.json`: its test fails if an export of a scoring module is missing. Boards stay on their current formula until they switch. **Every month that is closed by then keeps the formula it has,** including any closed on GoodLift.

This was rehearsed on the emulator for every state, with closed months unchanged (`functions/test-emulator/leaderboard_recovery.spec.js`). **It has not been rehearsed with production data (V03).**

## Known limits

- **Read times (OD1).** The closer reads at one microsecond before midnight and noon. Firestore keeps microsecond read times for one hour. Point-in-time recovery keeps whole minutes for seven days, which can never prove a microsecond boundary, so the closer never uses them. If a capture can't finish within its hour, the month is **unprovable**: it keeps its result, marked unresolved, and the owner decides (OD2). Point-in-time recovery is still recommended, for restores and D8. Whether managed Firestore serves these read times as documented is V03. The emulator does, locally.
- **A month the closer could not prove (OD2)** keeps its existing result, subject to current privacy, and is reported as provisional by the archive. Approval is refused until the next month is final. Nothing is guessed or rescored.
- **Legacy months** (closed before the closer's first month) have no closing records. Their reference is the result **observed** in the protected copy. It is not claimed to be exactly the pre-noon result, and it is never recomputed. An earned pre-noon save of such a month delivered after the copy would be reported as a difference, like damage. This is why the latest closed month must be final from its records before the copy (3b).
- **The activation history** is read with one bounded query. `approve` refuses beyond generation 30, so the history can always be verified. A 31st formula change needs a reviewed history format first: recovery still only goes forward.
- **Commits at exactly a deadline.** A change committed exactly at midnight or noon belongs to the next month. The read time is one microsecond earlier, so it is excluded.
- **Coach analytics** are checked against the workout and weigh-ins they were worked out from, and a report against the analytics, baseline, settings, events and weigh-ins its draft used. A change to the exercise catalogue itself has no trigger: an analytics day reflects the catalogue when it was written.
- **Emulator reads:** the emulator's read-only transactions at no read time can mix versions, even with no app code. So its tests can't prove that a publisher reads one moment. Only the [managed rehearsal](MANAGED_REHEARSAL.md) can.
- **Hidden when a month ended:** someone hidden at that moment never takes part in it, so opting back in later does not add them.
- **Size:** a board, or a closer's finalisation, that needs more than 450 writes is refused, and nothing is written. At 77 athletes, a board needs up to about 160. Much larger boards need a new design first.
- **Bodyweight sets:** BB3 and the saved-workout summary use the total load, or show `—` when there is no weigh-in. **WES2 has not changed:** its set E1RMs use the load as typed, and its hints can assume a bodyweight, which its card shows.
- **The R-3 hint figures** in `docs/wes2-cascade/DECISIONS.md` were measured on the previous curve, as that document says. They must be measured again before anyone changes the 1.2 kg tolerance.

## Expected changes

GoodLift compared with the old formula (Brzycki up to 25 reps, then Epley with 0.0333):

| Completed reps | 1 | 2 | 3 | 5 | 8 | 10 | 12 | 15 | 20 | 25 | 26 | 30 | 40 | 60 | 100 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Change in E1RM | 0% | 0% | −0.02% | −0.17% | −0.96% | −2.1% | −3.9% | −8.0% | −19.4% | −36.9% | +3.3% | +2.9% | −0.8% | −12.8% | −34.4% |

RE Points change by the same percentage for a given set. Singles do not change. Higher-rep sets lose the most, so **athletes who score mostly from higher reps can drop in the rankings, and a different set can become the best.** Around 26–30 reps, some sets score slightly more. Sex, bodyweight, exercise and age adjustments do not change.

**Proof videos** stay with the exact set they show, and the server never deletes them. If another set becomes the record, the old video is not shown on it, and the athlete can add a new one.

## Future scoring changes

The guard covers **every** change to `LEADERBOARD_FORMULA_VERSION`, including a new lift or factor. Each one needs this whole guide (without step 3, once every live function follows these rules), its own approval and its own list of boards. Boards stay held until they switch. If that is missed, the nightly job logs an error each day until it is done.
