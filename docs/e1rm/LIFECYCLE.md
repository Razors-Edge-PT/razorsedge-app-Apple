# The scoring lifecycle

This explains who may write a leaderboard score, and when. Every scoring release must follow it. [ROLLOUT.md](ROLLOUT.md) has the steps for releasing one. The rules are in `functions/leaderboard/board_formula.js`, and every writer checks them **in the same transaction as its write**.

## The rules

1. **Nothing scores without authority.** Deploying a new formula activates nothing.
2. **A replaced release changes nothing.** That includes its functions, its worker and its commands.
3. **A closed month is never rescored**, whatever anyone edits, rebuilds, deploys or recovers.
4. **Privacy always works.** Anyone can leave every board at any time.
5. **No training is lost.**
6. **No board or total mixes formulas.**

## 1. Who may score

```
leaderboardActivation/authority         { generation, formulaVersion }
leaderboardActivation/{formulaVersion}  { generation, firstMonth, periods, phases, ... }
leaderboards/{periodKey}                { entryFormulaVersion, entryGeneration, ... }
```

All three are written only by the server. Clients cannot read the first two, and can only read the third. **The existing rules already cover this.**

- **The authority** names the one release that may score. Only an approval changes it, in the same transaction that saves the approval. The generation only ever goes up, and a formula can be approved only once.
- **Generation 0** is `lb2-agg2-re4-e1rm1`, the formula 1.7.61 used. It was never approved, and it never marked its boards. It exists only as an **explicit document** that `cutover_leaderboard_formula.js --bootstrap --apply` creates once, before the guard release is deployed. That command refuses if any approval exists or any board is marked. 1.7.61 never reads the document.
- **A missing authority is never generation 0.** It means the authority was lost. A damaged one, or one whose own approval is missing or carries another generation, means the same. All of them are **indeterminate** (CR01.a):
  - every board is held;
  - no release writes private scoring data, hands an athlete over, or advances a rebuild job;
  - privacy removals still run.

  The event is retried. The workouts themselves are never touched, so a rebuild after the authority is repaired loses nothing. Nothing guesses.

| Role | When | What it may do |
|---|---|---|
| **Active** | The authority names its formula. From generation 1, the approval must have the same generation. | Score, and write private data |
| **Candidate** | It has never been approved, its version is **newer** than the authority's, and the authority is confirmed (generation 0, or its own approval agrees with it) | Prepare private data. Score nothing. |
| **Superseded** | Any other release, under a confirmed authority. The authority has moved on from it, or a later release was approved before it was. | Score nothing and rebuild nothing. Hand training over (below). |
| **Unknown** | The authority is missing or damaged, or it and an approval disagree | Score nothing, write nothing private, hand nothing over |

**Newer** means that no version number in the formula is lower, and at least one is higher. Version numbers are never reused, so a release that was passed over can never be approved. If it stayed a candidate, it would keep taking training that the active release never sees.

**A board belongs to a release only if its formula and generation both match the authority.** The two are always written together. A marker left behind, or copied from another board, never opens one. A board marked by another release is held, even when it is empty.

### Handing over
A superseded release must not write private scoring data either, because that would put back an old formula. Its triggers do two things instead:
1. **Start the whole rebuild again** as a new job. A normal request would join a job that is already running, and that job may have read past the new workout.
2. **Fail,** so their event is retried until it reaches the current release. This also updates V1.

A superseded worker leaves the job exactly as it is. If nothing else starts it, the current release's nightly job does.

## 2. When a month closes

This uses the New Zealand clock and **nothing that is stored**, so nothing can keep a month open. **What counts is when a change was saved**, not when it is processed (CR02.a). A change saved before noon on the 1st counts, even if its trigger arrives after noon. A change saved at or after noon never counts.

| Phase | When | What can change it |
|---|---|---|
| **Live** | Until the month ends. Later months count as live. | The active release |
| **Settling** | Midnight to **noon on the 1st** | The active release. A change saved just before midnight can be processed late, or retried. |
| **Closed** | From noon on the 1st, **permanently** | Privacy, or a named repair |

**The owner approved noon, New Zealand time, as the permanent closing time on 2 December 2026** (`CLOSING_HOUR`). Never change it without their approval.

- **It is always noon on the clock,** even when daylight saving ends on the 1st. Noon is then 13 hours after midnight (next on 1 April 2029).
- **While a month settles,** its age scores, silver and medals still follow its entries. Ages are taken on **the last day of the month**. At 3:30 am, the nightly job retries waiting work, and logs an error if anything is left. That leaves hours to fix it before noon.
- **After a month closes,** later changes to its training never change its result. They still count for the athlete's profile, personal analytics and All Time.

### The closing window and the eligible state
A month's **closing window** runs from its noon deadline until the end of the next month (`closingWindowMonth`). In the window, the month's board can still take an entry, age entry and medals, but **only ones worked out from each athlete's eligible state**, in the same transaction (`boardStateOf(…, { eligible: true })`). That is how a change saved at 11:59 and delivered at 12:01 is still placed. Nothing else writes to the board. After the window, the month is final.

**An athlete's eligible state.** Until something they save at or after the deadline would change their scores for that month, their stored day scores **are** their eligible state. The first such change creates

```
users/{uid}/showcase/closing-{periodKey}
```

in the same transaction, **before** that change is applied. Only the active release creates it, and only for a month whose board is its own: switched to it, or approved and waiting for its switch. It is server-only, the owner can read it, and the existing rules already cover it. It holds:
- the day score of each date's last version saved before the deadline, on the writer's formula;
- the bodyweight used for every date;
- sex and birth date as they were before that change.

**Visibility counts as it was when the month ENDED** (midnight), not at noon. Someone hidden then was never in that month. Someone shown then, who opts out during the settling morning and returns later, gets their saved result back. The first visibility change after a month ends records the choice from before it:

```
users/{uid}/showcase/monthEnd-{periodKey}   { periodKey, visible, atMs }
```

An earlier change, delivered late, replaces it. No marker means nothing has changed since the month ended. Privacy always wins: anyone hidden now is never shown.

Every writer of a scoring input creates it: the workout trigger, the weigh-in and sex triggers, the birth-date and visibility triggers, and the rebuild worker.

**Commit times decide.** Every Firestore update time and event time is read through `board_formula.clock`. A date's version is replaced only by **newer** evidence:

| Evidence | Final? |
|---|---|
| The workout as stored now, when it was saved before the deadline | Yes |
| The before-image of the first change after the deadline, when that image was saved before it | Yes |
| A pre-close save or deletion delivered late, newer than the version held | No |
| What was processed when the record was created | No |

A final version is never replaced. Two final versions that disagree, a weigh-in edited after the deadline, or a late pre-close weigh-in, sex, birth-date or visibility change after the record exists all mark the record **`unresolved`**, log an error, and are reported. A switch then refuses the month. Nothing is guessed, and nothing falls back to current data.

V2 contributions record `sourceMs`, the commit time of the workout version they came from. It is private. It never decides whether a day changed, and the replay check ignores it.

**Workouts, not events.** Every workout transaction derives V1 and V2 from the workout **as stored now**, read inside it (CR04.a). The event only says when the change was saved and what it replaced. A duplicate, delayed or reordered delivery then always converges on the latest saved workout, and a deleted workout can never come back.

**Time is read again by every attempt (CR02.b).** `approve`, `switchBoard`, `settleBoard`, `publishLive` and every trigger transaction read the clock inside each attempt. An approval retried after midnight on the 1st sees the new month and refuses. A switch retried after noon uses the eligible state.

### A switch that was interrupted
This is the **only** exception. If an approved month closes before its switch, its board is missing the training saved while it was held. The cut-over command can still switch it, **from each athlete's eligible state** (hidden when the month ended, or now, means not listed), but:
- **only while it is the month before the current one.** After that it has **lapsed**. It keeps its old result for good, and is reported. The other boards can still finish.
- **only once.** The transaction that switches it also records it as settled.
- **only when every change around the deadline is placed.** It refuses the whole board, and reports how many athletes are affected, if:
  - a record is `unresolved` or on another formula;
  - a workout in the month was saved after the deadline and is still waiting to be processed;
  - a recalculation is queued.

Triggers and rebuilds can never use this exception. A month that switched before it closed is already final, so it is only recorded. None of these months is ever compared with later training.

An approval also refuses while a month is settling, because that month is still being scored on the old formula.

## 3. Privacy

| Action | Result |
|---|---|
| **Opting out** | Removes the athlete from every board, in any phase and from any release. For months that are over, including one still settling, it saves the exact entry, age entry and silver first, in the same transaction. |
| **Opting back in** | Puts the saved copies back **unchanged**, whichever release closed the month. Live boards are rebuilt. A month that has since moved to another formula is left alone. |
| **Deleting the account** | Removes the athlete from every board, and keeps no copy. |

A month that ended while someone was hidden never included them.

### Cleaning up after someone leaves
Removing someone's entries is one transaction. Their medals, and the published snapshots that still name them, are cleaned up after it, and that can stop part-way. By then their entries have gone, so a retry could not tell which boards are left. So **the same transaction also saves them:**

```
leaderboardWithdrawals/{uid}   { uid, periods, token, updatedAt }
```

Only the server can read or write it. Everything else is denied by the existing rules.

- **It is deleted only when every step has worked,** and only if its `token` is still the same. Each removal sets a new token and adds to the list, so finishing one can never drop what a later one needs.
- **If a step fails, the others still run.** The record stays, so the trigger's retry, the hourly publisher or the nightly job can finish it. One that keeps failing goes to the back, so it never holds up anyone else. A damaged list means every board is cleaned.
- **Any release can finish it,** whatever its role, because it only works from the current entries and never scores. The nightly job does this before it checks whether its release has been replaced. The hourly job publishes **first**, because it has only 15 seconds.
- **If someone returns first,** their results are restored, and the clean-up still finishes, because the old snapshots show a ranking that is no longer right.
- **A slow publisher can't bring anyone back.** Deleting a finished month's snapshots also counts as its last publish, so anything read earlier is superseded. A publisher also starts again if an account it would show has been deleted since its read. A deleted account has no privacy choice left to check.

## 4. One formula per total

A monthly total is published only when **every** day score in it is on this release's formula. Otherwise its transaction writes nothing, and a full rebuild is requested. This can happen while two releases run side by side. All Time checks its source in the same way.

The marker decides a board's formula, not its entries. So one late entry from an old function cannot hold a board that has already switched. The nightly job scores it again.

## 5. Every writer

| Writer | How it follows the rules |
|---|---|
| Workout, weigh-in and sex triggers, the rebuild worker and the retry queue | `leaderboardStore.setEntry` and `deleteEntry` check the authority and month phase. Every private write needs positive authority (`assertMayWritePrivate`). The workout transactions read the stored workout. Each writer creates the closing record before applying a change saved after a deadline. During a closing window, entries come only from the eligible state (`writeEligible`). |
| Opting out, deletion and excluded accounts (`archive.js`) | Always allowed, because they only remove |
| Opting back in (`archive.js`) | Restores exact copies. It never re-scores. |
| Names and photos | Live boards only, and never scores |
| Age trigger and nightly age job | Live and settling months, and All Time. In a closing window, from the eligible state only (days, birth date and visibility at the deadline). Otherwise, on a closed month, they can only remove. |
| Medals | Worked out only from the entries. A board this release cannot score keeps its formula. In its closing window, a board that is this release's follows its eligible entries. After that, a closed month that had no medals never gains any. |
| Nightly job | Finishes any clean-up that was left part-way. Then it does nothing more if its release has been replaced. Opens only boards the active release may open. |
| Cleaning up after a removal (the trigger, and the hourly and nightly jobs) | Always allowed. Works only from the current entries, and never scores. See above. |
| Publishers | Copy stored entries and never score. They have their own fence (`age_firestore.js`). |
| Cut-over (`cutover.js`) | Every step checks the authority, in the same transaction as its write, with the time of that attempt. An interrupted month is switched only from eligible states. |
| Visibility trigger | Privacy runs first. It then records the choice from before the first change after a month ends (`closing.noteMonthEndVisibility`), whatever release it is. |
| Birth-date trigger | After a deadline, it first records the eligible state with the birth date from before the change (`closing.noteInputChange`). |
| Archive compare and repair | The account is `users/{uid}`. A deleted account is never restored. An orphan (an entry whose account was already gone when the copy was made) is left as it is and reported. A repair refuses while one is listed, until `--orphans remove`. |
| 10 coach functions | Never claim, rebuild, apply to or report from analytics that a newer analytics or formula version owns or has claimed (`coach/enrollment.isNewerState`, CR04.c). A workout event that reaches older code fails and is retried. |
| Archive copy and repair (`archive_baseline.js`) | The copy reads everything **twice**, and starts again if anything changed. The repair works on any closed month in the file. It refuses a replaced release, and a board that was switched after the copy was made. |
| `backfill_leaderboard_medals.js`, `backfill_month_exercise_breakdown.js` | Change only boards that are open to the active release |

**A new writer must use `boardStateOf` in its own transaction,** and must be added to this table. If it writes private scoring data, it must also call `assertNotSuperseded`.

## 6. Deploying safely: guard release first

The rules protect a board only if **every** function that writes to it follows them. 1.7.61 does not, and each of its functions contains its own copy of the leaderboard code. **No deploy order can fix that,** because any order leaves an old writer running beside a new one. Its workout trigger alone can rescore a closed month. So there are two releases:

| | Guard release (P) | GoodLift release (G) |
|---|---|---|
| Scoring | Exactly 1.7.61's | GoodLift |
| These rules | All of them | All of them |
| Functions | 23: the 13 that write to a board or publish one, and the 10 for coaches | The same 23 |
| Once deployed | **Active** (generation 0). Nothing is held, and nothing is rebuilt. | **Candidate.** Boards are held until it is approved. |

1. **Bootstrap the authority, record every live revision and trigger route, and save the protected copy, all before P.** P cannot stop 1.7.61, so the copy is made while only 1.7.61 is live. A copy made later could bless a change made while P was being deployed (CR04.b).
2. **P replaces every old writer, and 1.7.61's coach functions.** 1.7.61 and P score identically, so running both is safe. Until the last old function stops, 1.7.61 can still change a closed month, or put its formula back over coach analytics.
3. **Prove that no revision recorded before P is still running. Then compare closed months with the copy, and replay private data.** Only privacy may differ. Anything else stops the release, and the named repair puts it back from that copy.
4. **G replaces P, in any order.** P's coach functions never touch analytics that G has rebuilt. Before approval, a failed deployment can be repeated, or P can be deployed again.
5. **Approving G replaces P.** After that, recovery only goes forward, with a new formula and generation. If P were deployed by mistake, boards would stop updating, but nothing would be mixed or rescored.

**Functions from before these rules (1.7.61 or earlier) must never be deployed again.**

The only scoring differences between P and G are the curve and its two version numbers. P is the commit just before G. It changes only `showcase/e1rm_spec.js` and `showcase/re_points.js`, and G undoes it. So G's files are exactly the ones that were tested.

## Tests

| What | Where |
|---|---|
| Phases, roles, board ownership, interrupted switches and handing over | `functions/test/leaderboard_lifecycle.test.js` |
| Positive authority: lost, damaged and disagreeing documents (CR01.a) | `functions/test/leaderboard_authority.test.js`, and the emulator lifecycle spec |
| Closing by save time: evidence, final versions, unresolved (CR02.a) | `functions/test/leaderboard_closing.test.js` |
| Interrupted switch, late pre-close saves, ordinary closing window and retried attempts (CR02.a, CR02.b) | `functions/test-emulator/leaderboard_closing.spec.js` |
| Delivery order, duplicates and deletions (CR04.a) | `functions/test-emulator/showcase_event_order.spec.js` |
| The rules with real writes, across several month ends | `functions/test-emulator/leaderboard_lifecycle.spec.js` |
| **The real 1.7.61, P and G running together,** with every board checked after each step | `functions/test-emulator/leaderboard_mixed_release.spec.js` (needs the full git history) |
| **The exact artifacts:** P's full outputs against 1.7.61, lost authority under P and G, late deliveries across releases, the copy made before P, coach analytics with every release, and going back to P | `functions/test-emulator/leaderboard_transition.spec.js`, with `GOODLIFT_P_REF` and `GOODLIFT_G_REF` set to the commits |
| Closing records, archive capture at one read time, and accounts that are gone | `leaderboard_closing.spec.js` and `leaderboard_archive_privacy.spec.js` |
| Cleaning up after someone leaves, stopped at every step, and slow publishers | `functions/test-emulator/leaderboard_withdrawal.spec.js` |
| Switching, recovery and publishing | `leaderboard_formula_cutover.spec.js`, `leaderboard_recovery.spec.js` and `leaderboard_publish.spec.js`, in the same folder |

These run on the emulator. **They do not replace the V03 rehearsal.** They also can't prove that a publisher reads one consistent moment, because the emulator's read-only transactions can mix versions. Only the [managed Firestore rehearsal](MANAGED_REHEARSAL.md) can, and it has not been run.
