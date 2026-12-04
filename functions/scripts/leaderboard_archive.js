#!/usr/bin/env node
'use strict';

// Saves a copy of every completed month, compares the live ones with it later,
// and repairs one that has changed (leaderboard/archive_baseline.js). Follow
// docs/e1rm/ROLLOUT.md.
//
// SAFETY CONTRACT
//   * --capture and --compare only read Firestore.
//   * --restore is a dry run unless --apply is given. --apply must name each
//     month, and the file's SHA-256, so only the approved copy can be used.
//   * It can only write a completed month. It never touches the current
//     month, a later one, all time, workouts, private scores or media.
//   * Each month is repaired in ONE transaction that reads everyone's current
//     choice. Nobody who has opted out, or deleted their account, comes back.
//   * Each month has a reference (archive_baseline.js): its closing records
//     once its closer has finalised it, or the copy for a legacy month. A
//     provisional month is never judged or repaired. A copy whose latest
//     closed month is not final from its records is refused: the transition
//     waits for safe evidence (CR05.a).
//   * THE FILE HOLDS NAMES, IDS AND SCORES. Keep it private. It must be outside
//     the repository: a deploy uploads everything in functions/.
//   * The output shows months, counts and shortened hashes, never who.
//
// Exit codes: 0 done or unchanged   1 differences or refused   2 could not run

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_PROJECT_ID = 'goodlift-us-storage';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function usage() {
  return [
    'Completed-month archive (read docs/e1rm/ROLLOUT.md first)',
    '',
    '  node scripts/leaderboard_archive.js --project goodlift-us-storage --capture --file "<new file>"',
    '  node scripts/leaderboard_archive.js --project goodlift-us-storage --compare --file "<file>"',
    '  node scripts/leaderboard_archive.js --project goodlift-us-storage --restore --file "<file>"   (dry run)',
    '  node scripts/leaderboard_archive.js --project goodlift-us-storage --restore --file "<file>" \\',
    '       --apply --periods "<YYYY-MM,...>" --sha256 <the file\'s hash>',
    '',
    'Add --orphans remove to repair a month that still lists someone whose account was already',
    'gone when the copy was made. It is refused until then. They are removed, never restored.',
    '',
    'The file must be outside the repository. It holds names, IDs and scores, so keep it private.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    projectId: DEFAULT_PROJECT_ID,
    mode: null,
    file: null,
    apply: false,
    periods: [],
    sha256: null,
    orphans: null,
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
    else if (arg === '--observed-legacy') out.observed = value();
    else if (arg === '--p' || arg === '--g') out[arg.slice(2)] = value();
    else if (arg === '--artifact') out.artifact = value();
    else if (arg === '--file') out.file = value();
    else if (arg === '--periods') out.periods = value().split(',').map((p) => p.trim());
    else if (arg === '--sha256') out.sha256 = value().toLowerCase();
    else if (arg === '--apply') out.apply = true;
    else if (arg === '--orphans') {
      out.orphans = value();
      if (out.orphans !== 'remove') throw new Error('--orphans only accepts "remove"');
    }
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (['--capture', '--compare', '--restore', '--bind-reference'].includes(arg)) {
      if (out.mode) throw new Error('Choose only one of --capture, --compare and --restore');
      out.mode = arg.slice(2);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (out.help) return out;
  if (!out.mode) throw new Error('Choose --capture, --compare or --restore');
  if (!out.file) throw new Error('--file is required');
  out.file = path.resolve(out.file);
  const inside = path.relative(REPO_ROOT, out.file);
  if (!inside.startsWith('..') && !path.isAbsolute(inside)) {
    throw new Error('The file must be outside the repository: it holds personal data');
  }
  if (out.mode === 'bind-reference' && (!out.sha256 || !out.observed)) throw new Error('binding requires --observed-legacy and approved --sha256');
  if (out.observed || out.p || out.g) {
    if (!['capture', 'bind-reference'].includes(out.mode) || out.observed !== '2026-11' ||
      ![out.p, out.g].every((v) => /^[a-f0-9]{40}$/.test(v))) throw new Error('observed reference requires November and exact P/G');
  }
  if (out.apply && out.mode !== 'restore') throw new Error('--apply only works with --restore');
  if (out.periods.length && !out.apply) throw new Error('--periods only works with --apply');
  if (out.orphans && !out.apply) throw new Error('--orphans only works with --apply');
  if (out.apply) {
    if (!/^[a-f0-9]{40}$/.test(out.artifact || '')) throw new Error('--apply requires the approved full --artifact SHA');
    if (!out.periods.length) throw new Error('--apply must name each month with --periods');
    if (!out.sha256) throw new Error('--apply needs the approved file\'s --sha256');
  }
  for (const p of out.periods) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) throw new Error(`Not a month: ${p}`);
  }
  out.periods = [...new Set(out.periods)].sort();
  return out;
}

const hash = (uid) => crypto.createHash('sha256').update(uid).digest('hex').slice(0, 8);

/** One month's comparison, with no identities. */
function report(r) {
  if (r.provisional) return `${r.periodKey}: PROVISIONAL, not judged. Only its closer can finish it`;
  const notes = [];
  if (r.removed.length) notes.push(`${r.removed.length} removed for privacy`);
  if (r.returned.length) notes.push(`${r.returned.length} opted back in`);
  const against = r.cls === 'final-records' ? ' [against its closing records]' : ' [against the copy]';
  const lines = [
    `${r.periodKey}: ${r.differences.length ? `${r.differences.length} DIFFERENCE(S)` : 'unchanged'}` +
    `${notes.length ? ` (${notes.join(', ')})` : ''}${against}`,
  ];
  if (r.unsure) lines.push('  DECIDE: these medals cannot be worked out again from the entries');
  if (r.orphans && r.orphans.length) {
    lines.push(`  DECIDE: ${r.orphans.length} entr${r.orphans.length === 1 ? 'y belongs' : 'ies belong'} to accounts that were `
      + 'already gone when the copy was made. Removing them needs --orphans remove. They are never restored');
  }
  for (const d of r.differences.slice(0, 20)) {
    lines.push(`  ${d.uid ? `${hash(d.uid)} ` : ''}${d.what} ${d.reason}`);
  }
  if (r.differences.length > 20) lines.push(`  and ${r.differences.length - 20} more`);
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
  const baselines = require('../leaderboard/archive_baseline');
  w(`Completed-month archive — mode: ${options.mode}${options.apply ? ' APPLY' : ''}`);
  w(`Project: ${options.projectId}\n`);

  const checkout = require('./release_checkout');
  const observation = options.observed ? { kind: 'observed-legacy', last: options.observed, p: options.p, g: options.g,
    project: options.projectId, database: '(default)' } : null;
  if (observation) checkout.requirePair(observation.p, observation.g);
  if (options.mode === 'capture') {
    // Never replace a copy that may already be approved.
    if (fs.existsSync(options.file)) throw Object.assign(new Error('that file already exists'), { code: 'EEXIST' });
    const baseline = await baselines.capture({ observation });
    if (!observation && baseline.latestClosed && baseline.latestClass !== baselines.MonthClass.FINAL_RECORDS) {
      w(`REFUSED. Nothing was saved: the latest closed month, ${baseline.latestClosed}, is ${baseline.latestClass},`);
      w('not final from its closing records. Wait until its closer has finalised it (ROLLOUT.md, step 3).');
      return 1;
    }
    const text = baselines.serialize(baseline);
    baselines.parse(text);
    // Never replace a copy that may already be approved.
    fs.writeFileSync(options.file, text, { flag: 'wx', mode: 0o600 });
    for (const [p, month] of Object.entries(baseline.months)) {
      w(`${p} (${baseline.classes[p]}): ${Object.keys(month.entries).length} entries, ` +
        `${Object.keys(month.ages).length} age entries, medals ${month.medals ? `on ${month.medals.formulaVersion}` : 'none'}`);
      if (!baselines.medalsCanBeWorkedOut(month)) {
        w('  NOTE: these medals cannot be worked out again from the entries. If someone leaves');
        w('  this month, someone has to decide its medals.');
      }
    }
    w(`\nMonths: ${Object.keys(baseline.months).length}   Saved for people who may return: ${Object.keys(baseline.saved).length}`);
    w('Saved. Keep this file private. It holds names, IDs and scores.');
    w(`SHA-256: ${baselines.sha256(text)}`);
    return 0;
  }

  const text = fs.readFileSync(options.file, 'utf8');
  const sha = baselines.sha256(text);
  const baseline = baselines.parse(text);
  w(`Copy made: ${baseline.capturedAt}   SHA-256: ${sha}\n`);
  if (options.sha256 && options.sha256 !== sha) {
    w('REFUSED. Nothing was changed: this is not the approved file (its SHA-256 differs).');
    return 1;
  }

  if (baseline.observation && text !== baselines.serialize(baseline)) {
    throw new Error('observed reference must use the original canonical file bytes');
  }

  if (options.mode === 'bind-reference') {
    if (!baseline.observation || Object.keys(observation).some((k) => observation[k] !== baseline.observation[k])) {
      throw new Error('the file is for a different project, month or artifact pair');
    }
    const created = await require('../leaderboard/observed_legacy').bind(baseline, sha);
    w(created ? 'BOUND the approved reference' : 'Already bound to this same reference');
    return 0;
  }
  if (options.apply) {
    checkout.requireArtifact(options.artifact);
    if (baseline.observation && ![baseline.observation.p, baseline.observation.g].includes(options.artifact)) {
      throw new Error('artifact is outside the approved observed reference pair');
    }
    await require('../leaderboard/board_formula').assertActive();
  }
  const results = await baselines.compare(baseline);
  for (const r of results) w(report(r));
  const changed = results.filter((r) => r.differences.length);
  const unjudged = results.filter((r) => r.provisional).map((r) => r.periodKey);
  if (options.mode === 'compare') {
    if (changed.length || results.some((r) => r.unsure)) w('\nComparison: DIFFERENT');
    else if (unjudged.length) w(`\nComparison: PROVISIONAL (${unjudged.join(', ')} not judged). Stop until its closer finishes`);
    else w('\nComparison: UNCHANGED');
    return changed.length || unjudged.length || results.some((r) => r.unsure) ? 1 : 0;
  }
  // A month whose only issue is an undecided orphan can still be repaired,
  // once someone has decided (--orphans remove).
  const toDecide = results.filter((r) => r.orphans && r.orphans.length);
  const months = [...new Set([...changed, ...toDecide].map((r) => r.periodKey))].sort();
  if (options.apply) {
    for (const p of options.periods) {
      try {
        baselines.assertRepairPeriod(baseline, p);
      } catch (err) {
        if (!err.refused) throw err;
        w(`${p}: REFUSED. It was not changed: ${err.message}`);
        return 1;
      }
      if (unjudged.includes(p)) {
        w(`${p}: REFUSED. Its closer must finish first.`);
        return 1;
      }
    }
  }
  if (!months.length) {
    w('\nNothing to restore.');
    return 0;
  }
  if (!options.apply) {
    w('\nThis was a dry run and changed nothing. To put these months back:');
    w(`  --apply --periods "${months.join(',')}" --sha256 ${sha}`
      + `${toDecide.length ? '   and --orphans remove, only once that is decided' : ''}`);
    return 1;
  }
  let refused = false;
  w('');
  for (const p of options.periods) {
    try {
      const { writes } = await baselines.restoreMonth(baseline, p, { orphans: options.orphans });
      w(`${p}: ${writes ? `RESTORED (${writes} writes in one transaction)` : 'already right'}`);
    } catch (err) {
      if (!err.refused) throw err;
      refused = true;
      w(`${p}: REFUSED. It was not changed: ${err.message}`);
    }
  }
  const left = (await baselines.compare(baseline)).filter((r) => r.differences.length);
  w(`\nComparison: ${left.length ? `DIFFERENT (${left.map((r) => r.periodKey).join(', ')})` : 'UNCHANGED'}`);
  return refused || left.length ? 1 : 0;
}

module.exports = { parseArgs, report, main };

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      process.stderr.write(`\nArchive ${err && err.code === 'EEXIST'
        ? 'not saved: that file already exists'
        : `failed: ${err && err.message}`}\n`);
      process.exitCode = 2;
    })
    .finally(async () => {
      // A refused transaction may still have a pending SDK rollback. Let it
      // release its locks before a retry opens the approved archive again.
      const admin = require('firebase-admin');
      if (admin.apps.length) await admin.firestore().terminate();
    });
}
