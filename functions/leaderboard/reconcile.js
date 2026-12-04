// Daily leaderboard reconciliation — the pure control loop. Firestore access is
// injected (see firestore_store.js), so the bounds and the idempotence are
// unit-tested without an emulator.
//
// One run:
//   1. closes every open MONTH period older than the current one. Closing only
//      stamps the period document; its entries are kept as the historical
//      snapshot. The visible month never depends on this having run: clients
//      select the period by its key, so a late scheduler changes nothing.
//      Then it opens the current and next month if they are approved, empty
//      and not open yet (board_formula.js). Scoring never waits for this.
//   2. enqueues athletes whose visible entries (current month, all time) were
//      written under another formula version — bounded by staleScanLimit.
//   3. nudges stalled profile rebuild jobs and re-queues failed ones (bounded)
//   4. works the queue in pages, oldest first, up to maxUsers items: each item
//      is recomputed from its sources (idempotent), then removed; a failure
//      increments its attempt count and leaves it for the next run. Items that
//      exhausted maxAttempts are skipped (and counted) so they cannot starve
//      the rest.
//   5. moves the monthly profile snapshots still on an earlier month on to the
//      current one — up to maxMonthlyRolls, and none on an ordinary day. A
//      failure is reported and left for the next run.
//   6. refreshes the category medals (medals_firestore.js) of every board left
//      dirty by a failed refresh — bounded by maxMedalBoards — and, as a
//      safety net, of the current month and all time. Each refresh is one
//      idempotent transaction; a dirty marker is cleared only if nothing
//      re-marked the board meanwhile.
// The queue itself is the checkpoint, so an interrupted run simply resumes.

'use strict';

const { isMonthPeriod } = require('./reducer');

const DEFAULT_LIMITS = {
  maxUsers: 200,
  pageSize: 50,
  maxAttempts: 5,
  staleScanLimit: 100,
  maxMedalBoards: 50,
  maxMonthlyRolls: 500,
};

/**
 * deps:
 *   currentPeriodKey()                 → 'YYYY-MM'
 *   listOpenPeriods()                  → [periodKey]
 *   closePeriod(periodKey)
 *   listStaleUids(limit)               → [uid]
 *   enqueue(uid, request, reason)
 *   listQueue(pageSize, afterItem)     → [{ uid, attempts, ... }] oldest first
 *   processItem(item)                  throws on failure
 *   markDone(item)
 *   markFailed(item, error)
 */
async function runReconciliation(deps, limits) {
  const L = Object.assign({}, DEFAULT_LIMITS, limits || {});
  const counts = {
    periodsClosed: 0,
    staleEnqueued: 0,
    processed: 0,
    succeeded: 0,
    failed: 0,
    skippedExhausted: 0,
    pages: 0,
  };
  const failures = [];

  const current = deps.currentPeriodKey();
  for (const p of await deps.listOpenPeriods()) {
    const closed = deps.isClosed ? deps.isClosed(p) : p < current;
    if (isMonthPeriod(p) && closed) {
      await deps.closePeriod(p);
      counts.periodsClosed += 1;
    }
  }

  if (typeof deps.openLiveBoards === 'function') {
    try {
      counts.boardsOpened = await deps.openLiveBoards();
    } catch (err) {
      failures.push({ step: 'open-boards', error: String(err && err.message) });
    }
  }

  const stale = await deps.listStaleUids(L.staleScanLimit);
  for (const uid of stale) {
    await deps.enqueue(uid, { full: true }, 'stale-formula');
    counts.staleEnqueued += 1;
  }

  // Rebuild jobs (showcase/rebuild_job.js) that stopped advancing are nudged,
  // and jobs in error are re-queued — bounded, never a scan of every athlete.
  if (typeof deps.kickStalledJobs === 'function') {
    const k = await deps.kickStalledJobs(L.staleScanLimit);
    counts.jobsKicked = (k && k.kicked) || 0;
    counts.jobsRequeued = (k && k.requeued) || 0;
  }

  let after = null;
  let seen = 0;
  while (seen < L.maxUsers) {
    const page = await deps.listQueue(L.pageSize, after);
    counts.pages += 1;
    if (!page || page.length === 0) break;
    for (const item of page) {
      if (seen >= L.maxUsers) break;
      seen += 1;
      after = item;
      if ((item.attempts || 0) >= L.maxAttempts) {
        counts.skippedExhausted += 1;
        continue;
      }
      counts.processed += 1;
      try {
        await deps.processItem(item);
        await deps.markDone(item);
        counts.succeeded += 1;
      } catch (err) {
        counts.failed += 1;
        if (failures.length < 20) failures.push({ uid: item.uid, error: String(err && err.message) });
        await deps.markFailed(item, err);
      }
    }
    if (page.length < L.pageSize) break;
  }

  if (typeof deps.rollMonthlySnapshots === 'function') {
    let roll;
    try {
      roll = await deps.rollMonthlySnapshots(L.maxMonthlyRolls);
    } catch (err) {
      roll = { rolled: 0, failures: [{ step: 'monthly-roll', error: String(err && err.message) }] };
    }
    counts.monthlyRolled = roll.rolled;
    counts.monthlyRollFailed = roll.failures.length;
    failures.push(...roll.failures.slice(0, Math.max(0, 20 - failures.length)));
  }

  // Medals last, so they see the entries the queue just recomputed.
  if (typeof deps.refreshMedals === 'function') {
    counts.medalBoardsRefreshed = 0;
    counts.medalBoardsFailed = 0;
    const done = new Set();
    const refresh = async (periodKey) => {
      done.add(periodKey);
      await deps.refreshMedals(periodKey);
      counts.medalBoardsRefreshed += 1;
    };
    for (const item of await deps.listDirtyMedalBoards(L.maxMedalBoards)) {
      try {
        await refresh(item.periodKey);
        await deps.clearMedalBoard(item);
      } catch (err) {
        counts.medalBoardsFailed += 1;
        if (failures.length < 20) failures.push({ periodKey: item.periodKey, error: String(err && err.message) });
      }
    }
    const settling = deps.settlingMonth ? deps.settlingMonth() : null;
    for (const p of [settling, current, deps.allTimePeriodKey || 'all_time']) {
      if (!p || done.has(p)) continue;
      try {
        await refresh(p);
      } catch (err) {
        counts.medalBoardsFailed += 1;
        if (failures.length < 20) failures.push({ periodKey: p, error: String(err && err.message) });
      }
    }
  }
  return { counts, failures };
}

/**
 * The request(s) a queue item stands for. `full` wins; otherwise the range —
 * kept BOUNDED when it was queued bounded (untilDateKey) — and the explicit
 * dates.
 */
function requestsOfItem(item) {
  if (!item || item.full) return [{ full: true }];
  const out = [];
  if (typeof item.sinceDateKey === 'string') {
    const r = { sinceDateKey: item.sinceDateKey };
    if (typeof item.untilDateKey === 'string') r.untilDateKey = item.untilDateKey;
    out.push(r);
  }
  const dates = Array.isArray(item.dates) ? item.dates.filter((d) => typeof d === 'string') : [];
  if (dates.length) out.push({ dateKeys: dates });
  return out.length ? out : [{ full: true }];
}

/** A range as { since, until } — until null means open-ended. */
function rangeOf(x) {
  if (!x || typeof x.sinceDateKey !== 'string') return null;
  return { since: x.sinceDateKey, until: typeof x.untilDateKey === 'string' ? x.untilDateKey : null };
}

/**
 * The smallest single range covering both (pure). Open-ended only if either
 * input is open-ended; two bounded ranges — overlapping or disjoint — give
 * their bounded hull (the gap between disjoint ones is recomputed too, which
 * is always safe: every recomputation is idempotent).
 */
function mergeRanges(a, b) {
  if (!a) return b;
  if (!b) return a;
  return {
    since: a.since < b.since ? a.since : b.since,
    until: a.until === null || b.until === null ? null : a.until > b.until ? a.until : b.until,
  };
}

/**
 * Merges a new request into a queue item (pure). Too many dates collapse into
 * a full rebuild, which is cheaper than tracking them.
 */
function mergeQueueItem(existing, request, reason, maxDates) {
  const cap = maxDates || 60;
  const prev = existing || {};
  const next = {
    full: !!(prev.full || (request && request.full)),
    dates: [...new Set([...(prev.dates || []), ...((request && request.dateKeys) || [])])].sort(),
    reasons: [...new Set([...(prev.reasons || []), reason].filter(Boolean))].slice(-10),
    attempts: 0,
  };
  const range = mergeRanges(rangeOf(prev), rangeOf(request));
  if (range) {
    next.sinceDateKey = range.since;
    next.untilDateKey = range.until;
  }
  if (next.full || next.dates.length > cap) {
    next.full = true;
    next.dates = [];
    delete next.sinceDateKey;
    delete next.untilDateKey;
  }
  return next;
}

module.exports = { DEFAULT_LIMITS, runReconciliation, requestsOfItem, mergeQueueItem, mergeRanges };
