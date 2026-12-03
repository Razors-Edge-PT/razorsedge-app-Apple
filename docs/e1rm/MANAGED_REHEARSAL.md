# Managed Firestore rehearsal: do publishers read one moment?

**Status: written, NOT RUN. Nothing in this document may be created or run
without the owner's separate approval, including its cost.** It is a release gate of its
own, beside V01 to V06, and must pass before the scoring cut-over.

## Why the emulator can't answer this

Publishing has three properties. Each needs its own proof, because none of them
proves another.

| | Property | Where it is checked |
|---|---|---|
| 1 | **Source reads.** Everything one publish reads (entries, age entries, medals, silver, counts, visibility, sex and names) comes from one moment. | **Only here** |
| 2 | **Atomic output.** All ten snapshots, the counts and the publication record are written in one commit. | `leaderboard_publish.spec.js`, with two controls that must fail |
| 3 | **Correct results.** What is stored is right for the board, and names nobody who has left. | `assertRight()`, the exact-content tests, `checkPublished`, and again here |

Ten **wrong** snapshots can share one commit time. So property 2 says nothing
about property 1.

Firestore documents that a read-only transaction sees one consistent moment, and
the pinned SDK (`@google-cloud/firestore` 7.11.6) gives every read in a
transaction the first read's transaction id. The **emulator** does not always
behave that way. With no app code, its read-only transactions returned mixed
versions in 25 of 7,817 reads during transaction writes, and in 13,784 of 15,896
during batch writes. A mixed read there is not evidence of a production defect,
and a clean run there is not evidence that production has none.

## What needs approval first

1. A **new, isolated** Firebase project, or an isolated Firestore database. It
   must never be `goodlift-us-storage`, or any database that holds real athletes.
2. A spending limit and a budget alert. Estimate the cost first from the counts
   in "Steps" and the current Firestore prices. It is not zero.
3. Who runs it, and the date on which everything is deleted.

Use synthetic athletes only. Never copy, export or import production data.

## Safeguards the harness must have

- It takes the project id as an explicit argument, and has no default.
- It refuses `goodlift-us-storage`. It refuses any project id that is not on an
  allowlist written into the harness when it is approved.
- It refuses to start if `FIRESTORE_EMULATOR_HOST` is set. That run would prove
  nothing.
- It refuses a database that holds anything other than its own marked documents.
- It uses the exact committed code of the G being released (the successor G
  recorded in issue #12, not an earlier one) and its lockfile, Node 22, and the
  database location production uses. It records the commit, the lockfile hash,
  the SDK version and the location.
- It also confirms the protected copy's single read time (CR05.a): an athlete
  leaves and returns between, and inside, its two reads. The copy must describe
  the moment it started, or refuse. The emulator honours read times, but only
  managed Firestore can show it for a large copy.
- It also checks the closer's read times (R2, V03): within one hour, a
  read-only transaction and a query at a **microsecond** read time return
  exactly the versions committed at or before it, including a document deleted
  and one created a microsecond later; a read time more than an hour old (with
  point-in-time recovery off) is refused, and the error is recorded; one capture
  of a few thousand synthetic accounts, paged as the closer pages, finishes
  well inside the hour. Record the times and the exact error.
- It checks the archive's listing at one read time (R4): a board with entries
  but no document, added and removed between the copy's reads, is listed
  exactly as it was at T0.
- No production function, schedule, trigger or website points at it.
- It sets a hard limit on reads, writes and time, and stops when it reaches one.

## Two known states

Build two complete synthetic worlds, **A** and **B**, for one live month and All
Time. Every input a publish reads must differ between them:

- raw totals, with a different order;
- age-adjusted entries, with a different order;
- sex, so each filtered board has different members;
- silver, medals and both counts;
- names;
- visibility, with one athlete visible only in A and one only in B.

Each state carries a unique value in every input, so that one output built from
both can always be recognised. For each state, list **in advance** every expected
rank, all ten variants, both counts and who may be named. Calculate this list
independently of `readBoardSources`, `buildSnapshots` and `checkPublished`. Have
someone else check it by hand for at least one board.

Switching state must replace every input in **one** commit, so a correct reader
can only ever see all of A or all of B. Check that the whole state fits in one
Firestore transaction before starting.

## Steps

Run each step on both boards. Record every result, including the failures.

### 1. Controls that must fail

Run these first. If any of them passes, the rehearsal can't detect the problem,
and it stops there.

1. A copy of the reader that reads outside a transaction, in two calls, with a
   state switch forced between them. It must produce a mixture of A and B.
2. A copy of the publisher that writes in two commits. The commit times must
   expose it.
3. One missing variant, and one with a wrong value. Both must be reported.

### 2. Source reads

1. While one process switches between A and B without stopping, run the real
   `readBoardSources` through its read-only transaction at least 10,000 times.
2. Repeat with a switch forced **between** input reads: after the first read of
   each kind, hold the reader, switch, then let it continue. A pause between
   reads is a test-only change and must not alter the queries.
3. Compare every result with the lists for A and B.

**Pass:** every result is exactly A or exactly B. One mixture fails. Report how
many reads were A, how many were B, and how many overlapped a switch. With no
overlaps, the step proved nothing, so run it again.

### 3. Publishing and checking

1. Run the real `publishBoard` and `checkPublished` while the states switch, with
   several publishers at once.
2. Hold a publisher after its read. Then (a) switch state, (b) withdraw an
   athlete it would show, (c) delete such an athlete's account, and (d) change
   the board's formula. Let it continue.
3. After **every** commit, read all twelve outputs before allowing another.

**Pass:**
- a held publisher retries, reports `superseded`, or leaves the correct newer
  output. It never restores an older state or someone who has left;
- each version is all of A or all of B, matches the list made in advance, and has
  all twelve outputs with one commit time;
- once switching stops, one more publish makes `checkPublished` report nothing.

While training continues, `checkPublished` can correctly report a difference.
Only a difference that remains once everything has settled is a failure.

### 4. Damage and recovery

1. Damage, then delete, each output in turn: every variant, both counts and the
   publication record. `checkPublished` must name it every time.
2. Remove or damage each kind of **source** too. Nothing may be called clean
   while one is missing or wrong.
3. Recover, check, then recover again. The second recovery must change no score
   and no visible content.

### OLD retirement under V03

In the separately authorised synthetic managed environment, hold an unguarded invocation across route replacement. Include a tagged long-timeout revision, a timeout with work still pending and a retry delivered after replacement. Show that the manifest refuses quiet logs without terminal evidence. Qualify the actual completion audit format and fresh revision inventory used in ROLLOUT step 3f. Verify a delayed OLD write can no longer succeed, the retry reaches P, legitimate work is reconciled and the original observed archive compares correctly under current privacy. Stop if the platform cannot substantiate retirement.

## What to record

Put only totals and hashes in issue #12. Keep synthetic document contents with
the run.

- The approval, the project, the location, the dates and the **actual** cost.
- The commit, the lockfile hash, and the Node and SDK versions.
- For each step: how many attempts, results of A, results of B, mixtures, forced
  overlaps and retries.
- Every control, and proof that it failed.
- Anything that stopped early, timed out or was run again, and why.

## Afterwards

Delete the isolated project or database, and confirm in the console that it has
gone and that nothing is still being billed. Record the date.

**What a pass means:** the pinned SDK and managed Firestore gave this code one
consistent moment under these conditions. It is not proof that the triggers have
caught up with a change made seconds ago, and it says nothing about copies held
by the website, its cache or a phone. Those stay with V05 and V06.
