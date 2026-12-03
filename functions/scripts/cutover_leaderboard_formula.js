#!/usr/bin/env node
'use strict';

// Approves the deployed scoring formula, then switches each approved
// leaderboard board to it, one whole board at a time (leaderboard/cutover.js).
// Follow docs/e1rm/ROLLOUT.md. Deploying a new formula only HOLDS the boards;
// this is the step that changes standings, so it needs its own approval.
//
// SAFETY CONTRACT
//   * Dry run by default: reads only, no writes.
//   * The first --apply must name every board in the dry run's list with
//     --periods. The list is saved before anything switches. A retry uses the
//     saved list, even after midnight on the 1st, and needs no --periods.
//   * It can never approve a month that is over, or re-score one that is closed.
//     The one exception is a switch that was interrupted (cutover.js).
//   * Once another release has been approved, every step here refuses.
//   * Each board changes in ONE transaction: its entries, age entries, silver,
//     medals and formula marker together. Nobody can read a mixed board.
//   * Every board is checked before any is switched. If one is blocked, nothing
//     is approved or switched. The same goes if any athlete's scores do not
//     match a fresh replay of their original workouts.
//   * Safe to run again: a board that is already right is left alone.
//   * Prints counts and shortened hashes, never names, IDs or birth dates.
//
// Modes:
//   (default)    dry run
//   --bootstrap  creates the legacy authority (generation 0) once, before the
//                guard release is deployed. A dry run unless --apply is given.
//                It refuses if any approval exists or any board is marked:
//                then the authority was lost, and must never be replaced.
//   --restore-authority --expect <formula>@<generation>
//                repairs a missing, damaged or rolled-back authority from the
//                verified chain of approvals (CR01.a), only with the operator's
//                separate approval of that exact result. A dry run unless
//                --apply is given. It never bootstraps.
//   --inventory  what every board holds, and how to recover from there
//   --apply      check every board, save the approval, switch the boards,
//                settle them, publish the website and app snapshots, verify
//   --verify     check that every step is done, that each approved board is
//                on this formula and matches its sources, and that every
//                stored website and app snapshot matches its board
//
// If it stops part-way, --inventory and --verify name the steps that are left,
// and running --apply again does them.
//
// Exit codes: 0 done or ready   1 not ready, not verified or unclear   2 could not run

const crypto = require('crypto');

const DEFAULT_PROJECT_ID = 'goodlift-us-storage';

function usage() {
  return [
    'Leaderboard formula cut-over (read docs/e1rm/ROLLOUT.md first)',
    '',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --bootstrap [--apply]',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --restore-authority --expect <formula>@<generation> [--apply]',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --inventory',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage            (dry run)',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --apply --periods "<the list from the dry run>"',
    '  node scripts/cutover_leaderboard_formula.js --project goodlift-us-storage --verify',
    '',
    'Options:',
    '  --periods "<a,b,c>"  the boards being approved, exactly as the dry run lists them.',
    '                       After the first --apply it is not needed. A longer list can',
    '                       only add months that are not over.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    projectId: DEFAULT_PROJECT_ID,
    periods: null,
    apply: false,
    verify: false,
    inventory: false,
    bootstrap: false,
    restore: false,
    expect: null,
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
    else if (arg === '--periods') out.periods = value().split(',').map((p) => p.trim());
    else if (arg === '--apply') out.apply = true;
    else if (arg === '--verify') out.verify = true;
    else if (arg === '--inventory') out.inventory = true;
    else if (arg === '--bootstrap') out.bootstrap = true;
    else if (arg === '--restore-authority') out.restore = true;
    else if (arg === '--reference-hash') out.referenceHash = value();
    else if (arg === '--artifact') out.artifact = value();
    else if (arg === '--expect') out.expect = value();
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  const once = out.bootstrap || out.restore;
  if ([out.apply && !once, out.verify, out.inventory, out.bootstrap, out.restore].filter(Boolean).length > 1) {
    throw new Error('Choose only one of --apply, --verify, --inventory, --bootstrap and --restore-authority');
  }
  if (once && out.periods) throw new Error('--periods does not work with --bootstrap or --restore-authority');
  if (out.restore && !out.expect) throw new Error('--restore-authority needs --expect <formula>@<generation>');
  if (out.expect && !out.restore) throw new Error('--expect only works with --restore-authority');
  if (out.periods) {
    if (!out.apply) throw new Error('--periods only works with --apply');
    for (const p of out.periods) {
      if (p !== 'all_time' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) throw new Error(`Not a board: ${p}`);
    }
    out.periods = [...new Set(out.periods)].sort();
  }
  return out;
}

/** How long something took, to plan and record the hold (V01, ROLLOUT.md). */
const took = (sinceMs) => `${((Date.now() - sinceMs) / 1000).toFixed(1)} s`;

const hash = (uid) => crypto.createHash('sha256').update(uid).digest('hex').slice(0, 8);

function report(plan, maxWrites) {
  const lines = [
    `── ${plan.periodKey}${plan.over ? ' (now over, but approved while it was current)' : ''} ──`,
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

/** The result of cutover.checkAgainstWorkouts. */
function workoutReport({ checked, problems }) {
  const lines = [`Replayed ${checked} accounts from their workouts: ${problems.length
    ? `${problems.length} PROBLEM(S)`
    : 'everything matches'}`];
  for (const p of problems.slice(0, 40)) lines.push(`  ${hash(p.uid)}: ${p.reason}`);
  if (problems.length > 40) lines.push(`  and ${problems.length - 40} more`);
  return lines.join('\n');
}

/** The result of cutover.checkLive. */
function publishedReport(problems) {
  if (problems.length) {
    return ['Published snapshots: NOT RIGHT',
      ...problems.map((x) => `  ${x.periodKey}: ${x.problem}`),
      '  They follow new training every hour. To publish them now, run --apply again.'].join('\n');
  }
  return [
    'Published snapshots: every website and app snapshot stored on the server matches its board.',
    '  Copies elsewhere can be older. A running function keeps one for up to 10 minutes, and',
    '  Cloudflare and browsers for up to an hour each. Check the website and app separately.',
  ].join('\n');
}

/** What every board holds, then anything that does not add up. */
function inventoryReport(inv, recovery) {
  const a = inv.authority;
  const lines = [
    `Scoring now: ${a ? `generation ${a.generation}, ${a.formulaVersion}` : 'UNKNOWN (the authority is damaged)'}`,
    `This release: ${inv.role}`,
    `Every board (the New Zealand month is ${inv.current}):`,
  ];
  for (const b of inv.boards) {
    const marked = b.marker ? `${b.marker} (generation ${b.generation || 'missing'})` : 'with nothing';
    lines.push(
      `  ${b.periodKey.padEnd(8)} ${b.kind.padEnd(9)} marked ${marked}`,
      `    entries ${JSON.stringify(b.entries)}  age ${JSON.stringify(b.ages)}  medals ${b.medals || 'none'}`,
    );
  }
  lines.push(`Approved: ${inv.approval
    ? `${inv.approval.periods.join(', ')} (on ${inv.approval.approvedOn})`
    : 'nothing'}`);
  if (inv.settling) {
    lines.push(`${inv.settling} is still settling. Do not deploy or approve a new formula until it closes at noon.`);
  }
  if (recovery.waiting.length) lines.push(`Still to do: ${recovery.waiting.join(', ')}`);
  if (recovery.lapsed.length) {
    lines.push(`Closed before their switch, so they keep their old results: ${recovery.lapsed.join(', ')}`);
  }
  lines.push(`State: ${recovery.state}`);
  for (const x of recovery.problems) lines.push(`  PROBLEM ${x.periodKey || 'approval'}: ${x.problem}`);
  return lines.join('\n');
}

const RECOVERY = {
  'not-started': 'Standings have not changed. Keep these functions, and fix forward before any --apply.',
  'part-way': 'Keep these functions. Fix the cause, then run --apply again. It uses the saved list.',
  switched: 'Keep these functions. If the scores are wrong, release a correction as a new formula version.',
  superseded: 'Another release has been approved since. Stop, and use that release.',
  unclear: 'STOP and treat this as switched. Keep these functions, and settle each problem above first.',
};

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
  const { LEADERBOARD_FORMULA_VERSION } = require('../leaderboard/reducer');

  if (options.bootstrap) {
    w(`Scoring authority bootstrap — mode: ${options.apply ? 'APPLY' : 'dry run'}`);
    w(`Project: ${options.projectId}
`);
    const r = await cutover.bootstrapAuthority({ apply: options.apply });
    for (const p of r.problems) w(`  PROBLEM: ${p}`);
    if (r.problems.length) {
      w('REFUSED. Nothing was changed. This is not a first installation: see Recovery in ROLLOUT.md.');
      return 1;
    }
    if (r.already) {
      w('Already bootstrapped: generation 0 exists. Nothing was changed.');
      return 0;
    }
    w(r.created ? 'CREATED the legacy authority, generation 0.'
      : 'READY. This was a dry run and changed nothing. Add --apply to create it.');
    return 0;
  }

  if (options.restore) {
    w(`Scoring authority restore — mode: ${options.apply ? 'APPLY' : 'dry run'}`);
    w(`Project: ${options.projectId}
`);
    try {
      const r = await cutover.restoreAuthority({ apply: options.apply, expect: options.expect });
      w(`Authority from the verified approvals: ${r.authority.formulaVersion}, generation ${r.authority.generation}`);
      w(r.restored ? 'RESTORED. Run --inventory, and check every board before anything else.'
        : 'READY. This was a dry run and changed nothing. Add --apply, with the owner approval.');
      return 0;
    } catch (err) {
      if (!err.refused) throw err;
      w(`REFUSED. Nothing was changed: ${err.message}`);
      return 1;
    }
  }

  // No fixed time: each step, and each transaction attempt in it, reads the
  // clock again (CR02.b). A run that crosses midnight or noon on the 1st then
  // decides every write with the time it commits at.
  const opts = {};
  if (options.artifact || options.referenceHash) {
    if (!/^[0-9a-f]{64}$/.test(options.referenceHash)) throw new Error('--reference-hash needs the approved SHA-256');
    require('./release_checkout').requireArtifact(options.artifact);
    opts.referenceHash = options.referenceHash;
    opts.artifact = options.artifact;
  }
  let mode = 'dry run';
  if (options.apply) mode = 'APPLY';
  else if (options.verify) mode = 'verify';
  else if (options.inventory) mode = 'inventory';
  w(`Leaderboard formula cut-over — mode: ${mode}`);
  w(`Project: ${options.projectId}   To: ${LEADERBOARD_FORMULA_VERSION}\n`);

  const inv = await cutover.inventory(opts);
  const recovery = cutover.recoveryState(inv);
  w(`${inventoryReport(inv, recovery)}\n`);
  if (options.inventory) {
    w('Putting back functions from before the formula guard: REFUSED');
    for (const r of recovery.refusals) w(`  ${r}`);
    w(`\nTo recover: ${RECOVERY[recovery.state]}`);
    return recovery.state === 'unclear' || recovery.state === 'superseded' ? 1 : 0;
  }
  if (recovery.state === 'superseded') {
    w(`REFUSED. Nothing was changed. ${RECOVERY.superseded}`);
    return 1;
  }
  if (options.verify && !inv.approval) {
    w('Verification: NOT CLEAN (this formula is not approved)');
    return 1;
  }

  const saved = inv.approval && inv.approval.periods;
  const periods = options.periods || saved || cutover.proposedPeriods(inv);
  // Switching a board puts right whatever is wrong on it. Nothing here can put
  // right a problem anywhere else, so one of those stops everything.
  const elsewhere = recovery.problems.filter((x) => !periods.includes(x.periodKey));
  if (elsewhere.length && !options.verify) {
    w('NOT READY. Nothing was changed. Settle the problems above first.');
    return 1;
  }

  w(`Boards to switch: ${periods.join(', ')}\n`);
  // A closed month is final, unless its switch was interrupted. It is never
  // compared with training saved since.
  const markerOf = new Map(inv.boards.map((b) => [b.periodKey, b.marker]));
  const isFinal = (p) => ['done', 'lapsed'].includes(inv.closedSteps[p]) ||
    (inv.closedSteps[p] === 'interrupted' && markerOf.get(p) === LEADERBOARD_FORMULA_VERSION);
  const toScore = periods.filter((p) => !isFinal(p));
  for (const p of periods.filter(isFinal)) w(`${p}: closed, so it is left alone\n`);
  const previewAll = async (list) => {
    const plans = [];
    for (const p of list) {
      const started = Date.now();
      const plan = await cutover.previewBoard(p, opts);
      w(report(plan, cutover.MAX_WRITES));
      w(`  time to check:      ${took(started)}\n`);
      plans.push(plan);
    }
    return plans;
  };

  const plans = await previewAll(toScore);
  const replayStarted = Date.now();
  const workouts = await cutover.checkAgainstWorkouts(toScore, opts);
  w(workoutReport(workouts));
  w(`  time to replay:     ${took(replayStarted)}\n`);
  if (options.verify) {
    const published = await cutover.checkLive(opts);
    w(`${publishedReport(published)}\n`);
    const failed = [
      recovery.state !== 'switched' && `the state is ${recovery.state}`,
      ...recovery.waiting.map((step) => `still to do: ${step}`),
      ...plans.filter((p) => !cutover.isSettled(p)).map((p) => `${p.periodKey} does not match its sources`),
      workouts.problems.length && 'some scores do not match the workouts',
      published.length && 'some published snapshots are not right',
    ].filter(Boolean);
    for (const why of failed) w(`  ${why}`);
    w(`Verification: ${failed.length ? 'NOT CLEAN' : 'CLEAN'}`);
    return failed.length ? 1 : 0;
  }
  const ready = plans.every((p) => p.blockers.length === 0 && p.writes <= cutover.MAX_WRITES);
  if (!ready) {
    w('NOT READY. Nothing was changed. Clear the blockers above, then run the dry run again.');
    return 1;
  }
  if (workouts.problems.length) {
    w('NOT READY. Nothing was changed. Rebuild the athletes above, then run the dry run again.');
    return 1;
  }
  const command = `--apply${saved ? '' : ` --periods "${periods.join(',')}"`}`;
  if (!options.apply) {
    w('READY. This was a dry run and changed nothing.');
    w(`To approve and switch exactly these boards: ${command}`);
    return 0;
  }
  if (!saved && !options.periods) {
    w(`NOT APPROVED. Nothing was changed. The first run must name the boards: ${command}`);
    return 1;
  }

  let approved;
  try {
    approved = await cutover.approve(periods, opts);
  } catch (err) {
    // Anything else may have been saved, even though its reply was lost.
    if (!err.refused) throw err;
    w(`NOT APPROVED. Nothing was changed: ${err.message}`);
    return 1;
  }
  if (approved.created) w(`APPROVED ${periods.join(', ')}. A retry uses this saved list.`);
  else if (approved.added.length) w(`APPROVED ${approved.added.join(', ')} as well.`);
  else w(`Using the list approved on ${approved.approval.approvedOn}.`);

  const applyStarted = Date.now();
  for (const p of periods.filter((x) => !recovery.lapsed.includes(x))) {
    const started = Date.now();
    const plan = await cutover.switchBoard(p, opts);
    if (plan.closed) {
      w(`${p}: closed, so it was left alone`);
    } else if (plan.applied) {
      w(`${p}: SWITCHED (${plan.writes} writes in one transaction). It took ${took(started)}, with any retries`);
    } else if (cutover.isSettled(plan)) {
      w(`${p}: already on this formula, nothing to change`);
    } else {
      w(`${report(plan, cutover.MAX_WRITES)}\n`);
      w(`${p}: changed since it was checked, so it was NOT switched. Boards above this line are done.`);
      w('Each board is still on one formula. Fix the cause, then run --apply again.');
      return 1;
    }
  }
  for (const p of toScore) {
    const s = await cutover.settleBoard(p, opts);
    w(s.closed ? `${p}: closed, so its switch was its last step`
      : `${p}: refreshed ${s.refreshed} of ${s.checked} athletes`);
  }
  await cutover.publishLive(opts);
  w('Website and app snapshots published');
  w(`Switching, settling and publishing took ${took(applyStarted)}`);
  w('\nChecking the result…\n');
  const closed = (p) => cutover.closedStep(p, approved.approval, Date.now()) !== null;
  const settled = (await previewAll(toScore.filter((p) => !closed(p)))).every(cutover.isSettled);
  const published = await cutover.checkLive(opts);
  w(`${publishedReport(published)}\n`);
  const clean = settled && published.length === 0;
  w(`Verification: ${clean ? 'CLEAN' : 'NOT CLEAN. Athletes may be training: run --apply again, which is safe.'}`);
  return clean ? 0 : 1;
}

module.exports = {
  parseArgs, report, workoutReport, publishedReport, inventoryReport, RECOVERY, main,
};

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`\nCut-over failed: ${err && err.message}\n`);
      process.stderr.write('Run --inventory to see what was saved. It is safe to run --apply again.\n');
      process.exit(2);
    });
}
