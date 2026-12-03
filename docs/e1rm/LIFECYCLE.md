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
leaderboardActivation/authority         { generation, formulaVersion, previousFormula }
leaderboardActivation/{formulaVersion}  { generation, previousFormula, firstMonth, periods, phases, ... }
leaderboards/{periodKey}                { entryFormulaVersion, entryGeneration, final, ... }
```

All three are written only by the server. Clients cannot read the first two, and can only read the third. **The existing rules already cover this.**

- **The authority** names the one release that may score. Only an approval changes it, in the same transaction that saves the approval. The generation only ever goes up, and a formula can be approved only once. Each approval records the formula it replaced (`previousFormula`).
- **Generation 0** is `lb2-agg2-re4-e1rm1`, the formula 1.7.61 used. It was never approved, and it never marked its boards. It exists only as an **explicit document** that `cutover_leaderboard_formula.js --bootstrap --apply` creates once, before the guard release is deployed. That command refuses if any approval exists or any board is marked. 1.7.61 never reads the document.
- **The whole history decides (CR01.a).** Every decision reads the whole `leaderboardActivation` collection with **one bounded query**, in the transaction that acts on it (`verifyHistory`). The authority is **positive** only if:
  - it and every approval are well formed, whatever their formula;
  - the approvals have generations exactly 1..n, and each replaced the one before (generation 1 the base formula), and is newer than it;
  - with no approval, the authority is the bootstrapped generation 0; with n, it is generation n and names approval n's formula, and the formula it replaced;
  - the query could not have been cut short (33 documents at most; `approve` stops at generation 30).
- **Anything else is unknown, for every release:** a missing or damaged authority, one rolled back to an older, self-consistent state, a deleted or damaged approval, a gap or a duplicate. Then:
  - every board is held;
  - no release writes private scoring data, hands an athlete over, advances a rebuild job or closes a month;
  - privacy removals still run.

  The event is retried. The workouts themselves are never touched, so a rebuild after the authority is repaired loses nothing. Nothing guesses, and nothing bootstraps or repairs by itself. Only `--restore-authority --expect <formula>@<generation>`, with the operator's approval of that exact result, rebuilds the authority, and only from a verified chain of approvals.
- **A board marked by a generation the history never approved,** or with a formula other than that generation's, is held and logged.

| Role | When | What it may do |
|---|---|---|
| **Active** | The history is positive, and the authority names its formula | Score, close months, and write private data |
| **Candidate** | The history is positive, it has never been approved, and its version is **newer** than the authority's | Prepare private data. Score nothing. |
| **Superseded** | Any other release, under a positive history. The authority has moved on from it, or a later release was approved before it was. | Score nothing and rebuild nothing. Hand training over (below). |
| **Unknown** | The history is not positive | Score nothing, write nothing private, hand nothing over |

**Newer** means that no version number in the formula is lower, and at least one is higher. Version numbers are never reused, so a release that was passed over can never be approved. If it stayed a candidate, it would keep taking training that the active release never sees.

**A board belongs to a release only if its formula and generation both match the authority.** The two are always written together. A marker left behind, or copied from another board, never opens one. A board marked by another release is held, even when it is empty.

**Removals.** Privacy removals (opting out, a deleted account, an excluded account), checked in the same transaction, need no authority. Any other removal, such as "nothing left to score", is a change of score: only the active release makes it, and only on a board open to it.

### Handing over
A superseded release must not write private scoring data either, because that would put back an old formula. Its triggers do two things instead:
1. **Start the whole rebuild again** as a new job. A normal request would join a job that is already running, and that job may have read past the new workout. **The restart proves "superseded" again in its own transaction.** If the history has become unknown meanwhile, it writes nothing, and the event is retried.
2. **Fail,** so their event is retried until it reaches the current release. This also updates V1.

A superseded worker leaves the job exactly as it is. If nothing else starts it, the current release's nightly job does.

## 2. When a month closes

This uses the New Zealand clock and **nothing that is stored**, so nothing can keep a month open. **What counts is when a change was saved**, not when it is processed (CR02.a). A change saved before noon on the 1st counts, even if its trigger arrives after noon, or never. A change saved at or after noon never counts. **Who takes part is decided by their choice when the month ended**, at midnight, and their choice now.

| Phase | When | What can change it |
|---|---|---|
| **Live** | Until the month ends, at E (midnight on the 1st). Later months count as live. | The active release |
| **Settling** | E to **noon on the 1st** (C) | The active release (provisional). A change saved just before midnight can be processed late, or retried. |
| **Closing** | From C until its closer has finished | **Nothing but privacy.** The board stays as it was at noon. |
| **Final** | Once its closer has finalised it, **permanently** | Privacy, a return (re-derived from the closing records), or a named repair |
| **Unprovable** | The capture could not be completed within its read-time window | Privacy only. It keeps its result, marked unresolved, and the owner decides (OD2). Nothing is guessed. |

**The owner approved noon, New Zealand time, as the permanent closing time on 2 December 2026** (`CLOSING_HOUR`). Never change it without their approval.

- **It is always noon on the clock,** even when daylight saving ends on the 1st. Noon is then 13 hours after midnight (next on 1 April 2029).
- **While a month settles,** its age scores, silver and medals still follow its entries.
- **After noon,** nothing incremental writes the month again: not a trigger, a rebuild, a retry, the queue or the cut-over. Later changes still count for the athlete's profile, personal analytics and All Time.

### The closer: the database as it was committed
Firestore keeps every committed version of a document, and serves the database as it was at a **read time**: for every document and query, the last version committed at or before it, deletions included. That is the owner's rule itself, for every kind of input at once, whatever order its events arrive in. So the closer (`functions/leaderboard/closer.js`, every five minutes through the 1st, New Zealand time) reads:

| Capture | Read time | What it reads | What it saves |
|---|---|---|---|
| **End** | E − 1 µs | Every account's `leaderboardVisible` | `users/{uid}/showcase/monthEnd-{M}` `{ visible: false }`, only for someone hidden then |
| **Close** | C − 1 µs | Every account: its sex, birth date and creation time; every workout dated in M; for each date, the weigh-ins the live scorer reads | `users/{uid}/showcase/closing-{M}`, the closing record (schema 2): day scores, every workout's commit time, the weigh-ins and bodyweights, sex, birth date, the account's creation time, the formula and generation, and a digest of all of it |

- **One microsecond before** the deadline, so a change committed exactly at it belongs to the next month.
- **Day scores use exactly the live scorer and bodyweight lookup,** so a month closed this way equals the same month scored live from the same saved versions (`leaderboard_closer.spec.js` proves it with a second world scored live).
- **Each capture is paged,** one read-only transaction per page at the pinned read time, and each page is saved in one transaction with its cursor, after proving positive authority, the same generation, its lease and that the cursor has not moved. The pages form a chained completion manifest in `leaderboardClosing/{M}` (server-only). A record is create-only: a second capture must be identical, or the month is refused.
- **Read times are kept to the microsecond for one hour.** A capture that cannot finish within it, or whose read time has gone, makes the month **unprovable** and logs an error. Point-in-time recovery keeps whole minutes only, which can never prove a microsecond boundary, so it is never used for this. The nightly job finishes a captured month, marks one that can no longer be captured, and logs an error for any month that is not final.

**Finalising** is one transaction (`closer.finalise`). It re-reads the manifest, every record (each against its digest), every athlete's account, choice, month-end evidence, identity and saved copy, and the whole board, and replaces together: the entries, age entries (ages on the last day of the month, with the birth date as it was), silver and counts, medals, the copies saved for anyone hidden now, and the `final` stamp. Someone takes part only if their uid is eligible, **their account exists now and is the one that existed at noon** (its creation time), they are shown now, and they were not hidden at the end of the month. An orphan (an entry whose account is gone now and was gone at noon) is left as it is and reported, as the archive leaves one. If it would need more than 450 writes, it writes nothing.

**Approvals** refuse from midnight on the 1st until the month that ended is final, and while it is unprovable. So the formula that owns a month at noon is the one that captures and finalises it.

**Workouts, not events.** Every incremental transaction still derives V1 and V2 from the workout **as stored now**, read inside it (CR04.a). A duplicate, delayed or reordered delivery then always converges on the latest saved workout, and a deleted workout can never come back. V2 contributions record `sourceMs`, the commit time of the workout version they came from. It is private, and never decides anything.

**Time is read again by every attempt (CR02.b).** `approve`, `switchBoard`, `settleBoard`, `publishLive` and every trigger transaction read the clock inside each attempt. An approval retried after midnight on the 1st sees the new month and refuses.

### A switch that was interrupted
If an approved month closes before its switch, its board is missing the training saved while it was held. **Its closer switches and finalises it in the same single transaction,** from the closing records, with the marker, and records it as settled. Nobody ever sees a half-switched board. The cut-over command refuses to touch it. If the closer could not prove it, it has **lapsed**: it keeps its old result, marked unresolved, and the other boards can still finish. A month that switched before it closed is final by its closer, and only recorded by the cut-over.

## 3. Privacy

| Action | Result |
|---|---|
| **Opting out** | Removes the athlete from every board, in any phase and from any release. For months that are over, including one still settling, it saves the exact entry, age entry and silver first, in the same transaction. |
| **Opting back in** | Puts the saved copies back **unchanged**, whichever release closed the month. Live boards are rebuilt. A month that has since moved to another formula is left alone. A month finalised by its closer while the athlete was hidden has its copy replaced by the final result from its closing records, so a return gets exactly that. |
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
| Workout, weigh-in and sex triggers, the rebuild worker and the retry queue | `leaderboardStore.setEntry` and `deleteEntry` check the history and month phase. Every private write needs positive authority (`assertMayWritePrivate`). The workout transactions read the stored workout. A closed month is never written. |
| Shown accounts | Every writer of a public score or identity uses `eligibility.shownNow` in its own transaction: an eligible uid, an account (`users/{uid}`) that exists, and no opt-out. A missing account is never shown, even if its public profile or showcase outlives it (CR05.b). |
| The closer (`closer.js`) | Active release only, proved in every capture page and in the finalisation. The only writer of a closed month apart from privacy and named repairs. |
| Opting out, deletion and excluded accounts (`archive.js`) | Always allowed, because they only remove |
| Opting back in (`archive.js`) | Restores exact copies. It never re-scores. |
| Names and photos | Live boards only, and never scores |
| Age trigger and nightly age job | Live and settling months, and All Time. On a closed month they can only remove someone who may no longer be shown. Removing an age entry for any other reason needs a positive history. |
| Medals | Worked out only from the entries. A board this release cannot score keeps its formula. A closed month that had no medals never gains any. |
| Nightly job | Finishes any clean-up that was left part-way, and the closer's safety net. Then it does nothing more if its release has been replaced. Opens only boards the active release may open. |
| Cleaning up after a removal (the trigger, and the hourly and nightly jobs) | Always allowed. Works only from the current entries, and never scores. See above. |
| Publishers | Copy stored entries and never score. They have their own fence (`age_firestore.js`). |
| Cut-over (`cutover.js`) | Every step checks the history, in the same transaction as its write, with the time of that attempt. It never touches a closed month: its closer finishes an interrupted one. |
| Visibility trigger | Privacy runs first. Nothing is recorded for a month that ended: the closer reads the choice as it was then. |
| Archive compare and repair | The account is `users/{uid}`. A deleted account is never restored. A final month is compared with, and repaired from, its closing records. A legacy month is compared with the copy. A provisional month is never judged or repaired. An orphan (an entry whose account was already gone when the copy was made) is left as it is and reported. A repair refuses while one is listed, until `--orphans remove`. |
| 10 coach functions | Never claim, rebuild, apply to or report from analytics that a newer analytics or formula version owns or has claimed (`coach/enrollment.isNewerState`, CR04.c). **Every analytics write proves, in its own transaction, that the workout (its update time, or its absence) and, on a bodyweight day, the weigh-ins it read are still what is stored** (CR04.a); otherwise it is worked out again. **A report is created only in a transaction that finds the analytics ready, not newer, and its state, baseline, settings, PB events and weigh-ins unchanged since its draft was composed** (CR04.c). |
| Archive copy and repair (`archive_baseline.js`) | The copy reads everything, **including which months exist**, at one read time, twice, and starts again if anything changed. |
| `backfill_profile_showcase(_v2).js --verify` and repairs | Refuse unless this checkout's formula is the active one (CR04.b/replay) |
| `backfill_leaderboard_medals.js`, `backfill_month_exercise_breakdown.js` | Change only boards that are open to the active release |

**A new writer must use `boardStateOf` in its own transaction,** and must be added to this table. If it writes private scoring data, it must also call `assertMayWritePrivate`.

## 6. Deploying safely: guard release first

The rules protect a board only if **every** function that writes to it follows them. 1.7.61 does not, and each of its functions contains its own copy of the leaderboard code. **No deploy order can fix that,** because any order leaves an old writer running beside a new one. Its workout trigger alone can rescore a closed month. So there are two releases:

| | Guard release (P) | GoodLift release (G) |
|---|---|---|
| Scoring | Exactly 1.7.61's | GoodLift |
| These rules | All of them | All of them |
| Functions | The list in `functions/release/functions.json`: the 14 that write to a board, publish one or close a month, and the 10 for coaches | The same list |
| Once deployed | **Active** (generation 0). Nothing is held, and nothing is rebuilt. | **Candidate.** Boards are held until it is approved. |

1. **Bootstrap the authority, and deploy P's closer before a month ends.** Once that month is final from its closing records, **record every live revision and trigger route as evidence, and save the protected copy, before the rest of P.** P cannot stop 1.7.61, so the copy is made while only 1.7.61 (and the closer) is live. A copy made later could bless a change made while P was being deployed (CR04.b). A copy whose latest closed month is not final is refused.
2. **P replaces every old writer, and 1.7.61's coach functions.** 1.7.61 and P score identically, so running both is safe. Until the last old function stops, 1.7.61 can still change a closed month, or put its formula back over coach analytics.
3. **Prove that no revision recorded before P is still running. Then compare closed months with the copy, and replay private data.** Only privacy may differ. Anything else stops the release, and the named repair puts it back from that copy.
4. **G replaces P, in any order.** P's coach functions never touch analytics that G has rebuilt. Before approval, a failed deployment can be repeated, or P can be deployed again.
5. **Approving G replaces P.** After that, recovery only goes forward, with a new formula and generation. If P were deployed by mistake, boards would stop updating, but nothing would be mixed or rescored.

**Functions from before these rules (1.7.61 or earlier) must never be deployed again.**

The only scoring differences between P and G are the curve and its two version numbers. P is the commit just before G. It changes only `showcase/e1rm_spec.js` and `showcase/re_points.js`, and G undoes it. So G's files are exactly the ones that were tested.

## Tests

| What | Where |
|---|---|
| Phases, roles, board ownership and handing over | `functions/test/leaderboard_lifecycle.test.js` |
| The whole activation history: the literal truth table for P and G, rollbacks, deleted or damaged approvals, marked boards, and `--restore-authority` (CR01.a) | `functions/test/leaderboard_authority.test.js`, and with the exact P and G in `leaderboard_transition.spec.js` |
| Closing records, read times and finalisation (pure) | `functions/test/leaderboard_closing.test.js` |
| **The closer against a second world scored live,** late and held saves, a combined profile save after noon, post-noon edits, deletions and weigh-ins, an account deleted and created again, interrupted, repeated and concurrent captures, a read time that has gone, approvals while closing, a withdrawal racing the finalisation, and an interrupted switch (CR02.a) | `functions/test-emulator/leaderboard_closer.spec.js` |
| Delivery order, duplicates and deletions (CR04.a) | `functions/test-emulator/showcase_event_order.spec.js` |
| Coach analytics bound to their workout and weigh-ins, and reports bound to their draft's inputs (CR04.a, CR04.c) | `functions/test-emulator/coach_source_revision.spec.js` |
| Shown accounts: the rule, and a static check of every writer (CR05.b) | `functions/test/leaderboard_shown_now.test.js`, and the emulator withdrawal spec |
| The release's functions, and the drain manifest (CR04.b) | `functions/test/release_functions.test.js` |
| The rules with real writes, across several month ends | `functions/test-emulator/leaderboard_lifecycle.spec.js` |
| **The real 1.7.61, P and G running together,** with every board checked after each step | `functions/test-emulator/leaderboard_mixed_release.spec.js` (needs the full git history) |
| **The exact artifacts:** P's full outputs against 1.7.61, the activation history under P and G, the hand-over, late deliveries across releases, the copy made before P, verifiers from P and G, coach analytics with every release, and going back to P | `functions/test-emulator/leaderboard_transition.spec.js`, with `GOODLIFT_P_REF` and `GOODLIFT_G_REF` set to the commits |
| Archive capture at one read time (membership included), finality classes, and accounts that are gone (CR05.a) | `leaderboard_archive_privacy.spec.js` |
| Cleaning up after someone leaves, stopped at every step, and slow publishers | `functions/test-emulator/leaderboard_withdrawal.spec.js` |
| Switching, recovery and publishing | `leaderboard_formula_cutover.spec.js`, `leaderboard_recovery.spec.js` and `leaderboard_publish.spec.js`, in the same folder |

These run on the emulator. **They do not replace the V03 rehearsal.** The emulator serves historical read times, locally; whether managed Firestore serves microsecond read times within the hour, and refuses older ones, is V03. They also can't prove that a publisher reads one consistent moment, because the emulator's read-only transactions without a read time can mix versions. Only the [managed Firestore rehearsal](MANAGED_REHEARSAL.md) can, and it has not been run.
