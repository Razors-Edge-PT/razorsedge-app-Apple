#!/usr/bin/env node
'use strict';

// The month closer, from the command line (leaderboard/closer.js). Follow
// docs/e1rm/ROLLOUT.md.
//
//   --status    what the closer has done for a month (read-only). The default
//               month is the one that ended most recently.
//   --preview   what finalising the month again would change (read-only).
//   --advance   does what the scheduled closer does now: captures what is due
//               within its read-time windows, then finalises. Needs --apply.
//
// It never reads at a time other than one microsecond before the month's end
// or deadline, and never writes a board except through the finalisation.
// Output shows counts, never who.
//
// Exit codes: 0 final (or nothing to do)   1 not final, or refused   2 could not run

const DEFAULT_PROJECT_ID = 'goodlift-us-storage';

function parseArgs(argv) {
  const out = { projectId: DEFAULT_PROJECT_ID, mode: null, month: null, apply: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (!argv[i] || argv[i].startsWith('--')) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    if (arg === '--project') out.projectId = value();
    else if (arg === '--month') out.month = value();
    else if (arg === '--apply') out.apply = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (['--status', '--preview', '--advance'].includes(arg)) {
      if (out.mode) throw new Error('Choose only one of --status, --preview and --advance');
      out.mode = arg.slice(2);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (out.help) return out;
  if (!out.mode) throw new Error('Choose --status, --preview or --advance');
  if (out.month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(out.month)) throw new Error(`Not a month: ${out.month}`);
  if (out.mode === 'advance' && !out.apply) throw new Error('--advance writes: add --apply, with approval');
  if (out.apply && out.mode !== 'advance') throw new Error('--apply only works with --advance');
  return out;
}

async function main(argv) {
  const options = parseArgs(argv);
  const w = (s) => process.stdout.write(`${s}\n`);
  if (options.help) {
    w('node scripts/leaderboard_closer.js --project goodlift-us-storage --status [--month YYYY-MM]');
    w('node scripts/leaderboard_closer.js --project goodlift-us-storage --preview [--month YYYY-MM]');
    w('node scripts/leaderboard_closer.js --project goodlift-us-storage --advance [--month YYYY-MM] --apply');
    return 0;
  }
  const admin = require('firebase-admin');
  if (!admin.apps.length) admin.initializeApp({ projectId: options.projectId });
  const closer = require('../leaderboard/closer');
  const guard = require('../leaderboard/board_formula');
  const month = options.month || closer.monthToClose(guard.clock.now());
  w(`Leaderboard closer — ${options.mode} — ${month} — project ${options.projectId}\n`);
  if (options.mode === 'advance') {
    const r = await closer.advance(month);
    w(`Status: ${r.status}${r.why ? ` (${r.why})` : ''}`);
    return r.status === closer.Status.FINAL ? 0 : 1;
  }
  if (options.mode === 'preview') {
    try {
      const r = await closer.finalise(month, { repair: true, dryRun: true });
      const p = r.plan;
      w(`Entries: ${p.next.size}. Would change ${p.changed.length}, remove ${p.removed.length}, `
        + `age entries ${p.ageChanged.length + p.ageRemoved.length}, saved copies ${p.savedChanged.length}, `
        + `medals ${p.medals ? 'yes' : 'no'}. Writes: ${r.writes}.`);
      w(`Not taking part: ${JSON.stringify(p.none)}`);
      return r.writes > 1 ? 1 : 0;
    } catch (err) {
      if (!err.refused) throw err;
      w(`REFUSED: ${err.message}`);
      return 1;
    }
  }
  const snap = await closer.docRef(month).get();
  if (!snap.exists) {
    w('No closing has started for this month.');
    return 1;
  }
  const d = snap.data();
  w(`Status: ${d.status.toUpperCase()}`);
  w(`Release: ${d.formulaVersion}, generation ${d.generation}`);
  w(`Month end:  ${d.end.complete ? 'captured' : 'NOT captured'} (${d.end.pages} pages, ${d.end.hidden} hidden)`);
  w(`Deadline:   ${d.close.complete ? 'captured' : 'NOT captured'} (${d.close.pages} pages, ${d.close.users} accounts, `
    + `${d.close.athletes} with training)`);
  if (d.unprovable) w(`UNPROVABLE: ${d.unprovable.reason}`);
  if (d.final) w(`Final: ${d.final.entries} entries${d.final.interrupted ? ', switched by the closer' : ''}`);
  return d.status === closer.Status.FINAL ? 0 : 1;
}

module.exports = { parseArgs, main };

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`Closer failed: ${err && err.message}\n`);
      process.exit(2);
    });
}
