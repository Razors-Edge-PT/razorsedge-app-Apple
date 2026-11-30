#!/usr/bin/env node
'use strict';

// Switches leaderboard boards to the deployed scoring formula, one whole board
// at a time (leaderboard/cutover.js). Follow docs/e1rm/ROLLOUT.md. Deploying a
// new formula only HOLDS the boards; this is the step that changes standings,
// so it needs its own approval.
//
// SAFETY CONTRACT
//   * Dry run by default: one consistent read per board, no writes.
//   * Each board changes in ONE transaction: its entries, age entries, silver,
//     medals and formula marker together. Nobody can read a mixed board.
//   * Every board is checked before any is switched. If one is blocked, nothing
//     is switched.
//   * Only the current month and all time, unless a board is named. A completed
//     month also needs --include-closed, because it changes a past result.
//   * Safe to run again: a board that is already right is left alone.
//   * Prints counts and shortened hashes, never names, IDs or birth dates.
//
// Modes:
//   (default)  dry run
//   --apply    check every board, switch them, refresh the website, verify
//   --verify   check that each board is on this formula and matches its sources
//
// Exit codes: 0 done or ready   1 not ready, or not verified   2 could not run

const crypto = require('crypto');

const DEFAULT_PROJECT_ID = 'goodlift-us-storage';

function usage() {
  return [
    'Leaderboard formula cut-over (read docs/e1rm/ROLLOUT.md first)',
    '',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage            (dry run)',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --apply',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --verify',
    '',
    'Options:',
    '  --period <YYYY-MM|all_time>  a board to use instead of the two live ones (repeatable)',
    '  --include-closed             allow completed months named with --period',
    '  --drop-unscorable            on completed months, remove entries whose account is gone',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    projectId: DEFAULT_PROJECT_ID,
    periods: [],
    apply: false,
    verify: false,
    includeClosed: false,
    dropUnscorable: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      const v = argv[i];
      if (!v || v.startsWith('--')) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--project') out.projectId = value();
    else if (arg === '--period') out.periods.push(value());
    else if (arg === '--apply') out.apply = true;
    else if (arg === '--verify') out.verify = true;
    else if (arg === '--include-closed') out.includeClosed = true;
    else if (arg === '--drop-unscorable') out.dropUnscorable = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (out.apply && out.verify) throw new Error('Choose either --apply or --verify, not both');
  for (const p of out.periods) {
    if (p !== 'all_time' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) throw new Error(`Not a board: ${p}`);
  }
  out.periods = [...new Set(out.periods)];
  return out;
}

const hash = (uid) => crypto.createHash('sha256').update(uid).digest('hex').slice(0, 8);

function report(plan, maxWrites) {
  const lines = [
    `── ${plan.periodKey}${plan.closed ? ' (COMPLETED MONTH)' : ''} ──`,
    `  on this formula:    ${plan.open ? 'yes' : 'no'}`,
    `  entries now:        ${JSON.stringify(plan.from)}`,
    `  entries after:      ${plan.athletes}`,
    `  to change / remove: ${plan.changed.length} / ${plan.removed.length}`,
    `  age entries:        ${plan.ageChanged.length} / ${plan.ageRemoved.length}`,
    `  medals:             ${plan.medals ? 'will change' : 'no change'}`,
    `  rank changes:       ${plan.rankChanges}`,
    `  largest change:     ${plan.largestChangePct.toFixed(2)}%`,
    `  not on the board:   ${JSON.stringify(plan.none)}`,
    `  writes:             ${plan.writes}${plan.writes > maxWrites ? ` — MORE THAN ${maxWrites}` : ''}`,
  ];
  if (plan.blockers.length) {
    lines.push(`  BLOCKED by ${plan.blockers.length}:`);
    for (const b of plan.blockers.slice(0, 20)) lines.push(`    ${hash(b.uid)}: ${b.reason}`);
    if (plan.blockers.length > 20) lines.push(`    and ${plan.blockers.length - 20} more`);
  }
  return lines.join('\n');
}

async function main(argv) {
  const options = parseArgs(argv);
  const w = (s) => process.stdout.write(`${s}\n`);
  if (options.help) {
    w(usage());
    return 0;
  }
  const admin = require('firebase-admin');
  if (!admin.apps.length) admin.initializeApp({ projectId: options.projectId });
  const cutover = require('../leaderboard/cutover');
  const ageFs = require('../leaderboard/age_firestore');
  const { LEADERBOARD_FORMULA_VERSION } = require('../leaderboard/reducer');

  const nowMs = Date.now();
  const periods = options.periods.length ? options.periods : ageFs.liveBoards(nowMs);
  const closed = periods.filter((p) => cutover.isClosedMonth(p, nowMs));
  const mode = options.apply ? 'APPLY' : options.verify ? 'verify' : 'dry run';
  w(`Leaderboard formula cut-over — mode: ${mode}`);
  w(`Project: ${options.projectId}   To: ${LEADERBOARD_FORMULA_VERSION}   Boards: ${periods.join(', ')}\n`);
  if (closed.length && !options.includeClosed && !options.verify) {
    w(`Completed months need --include-closed, because this changes their results: ${closed.join(', ')}`);
    return 1;
  }

  const opts = { nowMs, dropUnscorable: options.dropUnscorable };
  const previewAll = async () => {
    const plans = [];
    for (const p of periods) {
      const plan = await cutover.previewBoard(p, opts);
      w(`${report(plan, cutover.MAX_WRITES)}\n`);
      plans.push(plan);
    }
    return plans;
  };

  const plans = await previewAll();
  if (options.verify) {
    const clean = plans.every(cutover.isSettled);
    w(`Verification: ${clean ? 'CLEAN' : 'NOT CLEAN'}`);
    return clean ? 0 : 1;
  }
  const ready = plans.every((p) => p.blockers.length === 0 && p.writes <= cutover.MAX_WRITES);
  if (!ready) {
    w('NOT READY. Nothing was changed. Clear the blockers above, then run the dry run again.');
    return 1;
  }
  if (!options.apply) {
    w('READY. This was a dry run and changed nothing.');
    return 0;
  }

  for (const p of periods) {
    const plan = await cutover.switchBoard(p, opts);
    if (plan.applied) {
      w(`${p}: SWITCHED (${plan.writes} writes in one transaction)`);
    } else if (cutover.isSettled(plan)) {
      w(`${p}: already on this formula, nothing to change`);
    } else {
      w(`${report(plan, cutover.MAX_WRITES)}\n`);
      w(`${p}: changed since it was checked, so it was NOT switched. Boards above this line are done.`);
      w('Each board is still on one formula. Fix the cause, then run this again.');
      return 1;
    }
  }
  for (const p of periods) {
    const s = await cutover.settleBoard(p, opts);
    w(`${p}: refreshed ${s.refreshed} of ${s.checked} athletes`);
  }
  if (periods.some((p) => ageFs.liveBoards(nowMs).includes(p))) {
    await ageFs.publishAll(nowMs);
    w('Website and sex-filtered boards republished');
  }
  w('\nChecking the result…\n');
  const clean = (await previewAll()).every(cutover.isSettled);
  w(`Verification: ${clean ? 'CLEAN' : 'NOT CLEAN. Run --verify again in a minute, as athletes may be training.'}`);
  return clean ? 0 : 1;
}

module.exports = { parseArgs, report };

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`\nCut-over failed: ${err && err.message}\n`);
      process.exit(2);
    });
}
