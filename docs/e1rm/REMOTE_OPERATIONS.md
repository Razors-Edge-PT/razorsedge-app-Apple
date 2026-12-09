# Running the accepted rollout away from the Windows desktop

Use this alongside the [accepted rollout](ROLLOUT.md), [managed rehearsal specification](MANAGED_REHEARSAL.md) and [December acceptance decision](https://github.com/Razors-Edge-PT/razorsedge-app-Apple/issues/12#issuecomment-7395710450). The client branch supplies instructions only. Deployable backend code comes from the two immutable commits below.

## Prepare the workstation

The production Firebase console for `goodlift-us-storage` exposes **Activate Cloud Shell**. It is on Blaze. Console access establishes neither CLI authorisation nor operator IAM. A Mac terminal with Git, Node 22, PowerShell 7, the Firebase CLI and Google Cloud CLI is an alternative. Use a stable session with enough storage for both dependency trees and private evidence. Cloud Shell home has a quota, the VM is disposable and sessions can time out. Keep an encrypted, independently recoverable evidence copy in owner-controlled storage before any stage that depends on it. [Cloud Shell limits](https://docs.cloud.google.com/shell/docs/quotas-limits)

These preparation commands operate on Git and local files only. Run in a new private directory in Bash. Use the public Git URL. Install Node 22 and PowerShell 7 from their official distributions if the workstation lacks them.

```bash
set -eu
umask 077
git clone https://github.com/Razors-Edge-PT/razorsedge-app-Apple.git goodlift-source
cd goodlift-source
P=bb3689111bd761ef4480ab5c0a1805ef7129a0cf
G=8e8e928217917cb30580f2823dcde2f88a86fa6c
git worktree add --detach ../goodlift-P "$P"
git worktree add --detach ../goodlift-G "$G"
test "$(node -p 'process.versions.node.split(".")[0]')" = 22
(cd ../goodlift-P && node -e 'require("./functions/scripts/release_checkout").requirePair(...process.argv.slice(1))' "$P" "$G")
(cd ../goodlift-G && node -e 'require("./functions/scripts/release_checkout").requireArtifact(process.argv[1])' "$G")
for checkout in ../goodlift-P ../goodlift-G; do
  (cd "$checkout" && git status --short && shasum -a 256 functions/package-lock.json &&
    node -p 'require("./functions/release/functions.json").functions.length')
done
```

Each checkout has 24 listed functions. Both lockfiles SHA-256 to `6cb2f6f8ba58f3aebc54d52496fdf3962a921505f0057d764c036bab706fc8e2`. P directly precedes G. The only differences are `functions/showcase/e1rm_spec.js` and `functions/showcase/re_points.js`. These exact checks passed on a Linux workstation under Node 22.23.5. For execution run `npm --prefix ../goodlift-P/functions ci` and the corresponding command for G, and record Node, SDK, Firebase CLI and gcloud versions.

For an **authorised operator session**, Google Cloud Shell prompts **Authorize** before CLI access. On the Mac use the provider's web flow via `gcloud auth login` and `firebase login` as required. The Node Admin SDK uses Application Default Credentials (ADC). Where user ADC is needed, use `gcloud auth application-default login` through the secure browser. Verify the active account privately, the selected project via `gcloud config get-value project`, and the explicit target via `firebase apps:list --project goodlift-us-storage`. A successful read-only metadata command does not prove deploy permissions. Use per-project IAM for the authorised step. Inventory requires read access to Functions, Run revisions, Scheduler, Eventarc, Firestore metadata and audit logs. Deployment and managed restore have different permissions. Keep credentials, tokens, athlete data and raw logs out of GitHub. [Firebase CLI](https://firebase.google.com/docs/cli)

Run the canonical commands in `pwsh`. Substitute actual P/G worktree paths for its Windows checkout paths. Select the specified checkout for each step. Store `$archive`, `$beforeP` and `$afterP` outside both repos, using `Join-Path` under the private evidence directory. Where the runbook copies a filter to the clipboard, print it and paste it into Logs Explorer. Preserve original archive bytes and distinct before/after directories across restarts. Hash the original file with `Get-FileHash -Algorithm SHA256`. Record only totals, hashes, dates and dispositions on issue #12.

## Authorisation and evidence

| Gate | Evidence or owner decision |
| --- | --- |
| Client and V04 | Verify the new signed AAB and IPA from one client SHA, then test the corrected People screen on actual devices. Build 132 has nine owner-reported checklist groups. The owner deferred the second device. Coach and Aurelian runtime checks and the corrected screen remain open. Record specific evidence or the owner's disposition for each outstanding case before production work. |
| Recovery (D8/V03) | Inspect actual Firestore database location, earliest restorable time and PITR state. Approve an existing usable point or a tested export, destination, retention, budget and recovery objective. Restore into a separate database and verify results and elapsed time. Include concurrent training, withdrawal and account deletion. Preserve privacy changes and training after the recovery point. A live database restore is unsuitable for rolling back scoring. |
| Managed rehearsal (V03) | Approve an isolated, synthetic, same-location project, operator, maximum spend and cleanup date. A runnable managed harness must be qualified to the specification before starting. Reject the production ID, unknown projects, emulators and unmarked datasets. Forecast from document and index reads, writes, deletes, storage, restore/export, compute, scheduler and logs at regional prices. Use mandatory request/time ceilings and a budget alert. Alerts alone cannot enforce a cap. Record actual spend and verify cleanup. [Firestore billing](https://firebase.google.com/docs/firestore/pricing) |
| Rehearsal evidence | Pin exact G, Node 22 and lockfile. Independently calculate and check the A/B outputs. On **both** month and All Time boards exercise ≥10,000 source-read iterations, forced overlaps, concurrent publishers, all 12 outputs, withdrawal/deletion, damage and recovery twice. Run negative controls first. Include microsecond read-time boundaries, expired reads, pagination, archive listing, closer timings, route/Scheduler inventory and affirmative terminal OLD-revision retirement. Quiet logs are insufficient. |
| Capacity and records | V01 measures the whole hold, concurrent training, retries, transaction sizes and total operations before G. Agree a maximum hold and cache delay. V02 needs approved production read/verification and the disposition of anomalous workouts before rebuild. Never infer permission to delete from a duplicate count. |

## December operations after the gates pass

1. Confirm both client build processes, V04 disposition, D8 recovery and V03 proofs. Authorise the production operator, target, scope and window explicitly. Read the December-specific paragraph in rollout step 3 before the ordinary monthly sequence.
2. From exact P bootstrap the authority. Inventory OLD routes, including Scheduler and Eventarc, with the December pre-installation mode. From P capture the observed November 2026 archive **before replacing any OLD writer**. Obtain owner approval for its exact SHA-256, month, project, read time and P/G pair. Bind the same file. Keep the original protected copy on interruption.
3. Under the P deployment approval, replace exactly P's 24 listed functions including the closer. Prove route ownership and affirmative OLD retirement under step 3f, including terminal successful revision deletion evidence and delayed work/retry reconciliation. Retirement operations have their own authority. Recompare the original bound archive. Qualify the step-4 V1/V2 dry runs from exact P. Any repair requires its own exact periods/hash approval.
4. Pass the managed rehearsal and V01 capacity gate, settle V02 before rebuild, approve the hold, then separately approve G's 24 functions. Verify the live revisions and protected archive. Obtain separate approvals after the dry runs for the test-account V2 rebuild, all-account V2, and V1. Standings stay held until board approval.
5. From G review the exact dry-run list: All Time, December 2026, January 2027, and every later existing board. Obtain explicit owner approval and bind exact G and the previously approved November hash while NZ is still in December. Record checks and elapsed hold. V05 checks 12 website/gym-display views and cache delay. V06 checks the live system. Public client release has its own approval.
6. If December is missed, January can use the ordinary path only if P, including the closer, is live before **1 January 2027 00:00 NZ** and December is subsequently finalised from its records. Otherwise the earliest supported activation is February, subject to its gates. Update month-dependent emulator qualification if the calendar changes.
7. For interruption, preserve evidence and inspect inventory and archive state from the specified checkout. Before any board approval, a separately approved return to P requires positive generation 0 and `not-started` with no approval attempted. Once approval may have committed, resolve forward against the recorded approval. Closed-month repairs and authority recovery require their own approvals. Never deploy from the client PR or use an unscoped Firebase deploy.

No date, expenditure, backup creation, production read of athlete records, deployment, rebuild or scoring activation is authorised by this procedure.
