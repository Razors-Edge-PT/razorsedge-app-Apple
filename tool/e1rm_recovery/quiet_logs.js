#!/usr/bin/env node
'use strict';

// ROLLOUT 3f.3 without Logs Explorer or a shell-quoted filter: read-only.
// Every revision the manifest routed (traffic or tag) must have logged NOTHING
// since --since, and the same filter must find entries in the control window
// (--control-from to --control-until, before the deploy), or the filter is
// wrong and proves nothing. The filter goes to the Logging API in a JSON body.
//
//   node tool/e1rm_recovery/quiet_logs.js --project <p> --manifest <3c manifest.json> --since <ISO>
//        --control-from <ISO> --control-until <ISO> [--out <file>]
//
// Exit codes: 0 quiet, and the control found entries   1 not proved   2 could not run

const fs = require('fs');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function parse(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === '--project') a.project = v();
    else if (k === '--manifest') a.manifest = v();
    else if (k === '--since') a.since = v();
    else if (k === '--control-from') a.controlFrom = v();
    else if (k === '--control-until') a.controlUntil = v();
    else if (k === '--out') a.out = v();
    else throw new Error(`Unknown option: ${k}`);
  }
  for (const k of ['project', 'manifest', 'since', 'controlFrom', 'controlUntil']) assert(a[k], `--${k} is required`);
  for (const k of ['since', 'controlFrom', 'controlUntil']) assert(ISO.test(a[k]), `--${k} must be a UTC ISO time`);
  assert(Date.parse(a.controlFrom) < Date.parse(a.controlUntil) && Date.parse(a.controlUntil) <= Date.parse(a.since),
    'the control window must end before --since');
  return a;
}

/** The routed revisions of a manifest (pure). */
const routed = (m) => [...new Set(m.rows.flatMap((r) => (r.revisions || []).map((x) => x.revision)))].sort();

/** One filter over [revisions] between two times (pure). */
function filter(revisions, from, until) {
  assert(revisions.length > 0);
  for (const r of revisions) assert(/^[a-z0-9-]+$/.test(r), `odd revision name ${r}`);
  const names = revisions.map((r) => `resource.labels.revision_name="${r}"`).join(' OR ');
  return `resource.type="cloud_run_revision" AND timestamp>="${from}"${until ? ` AND timestamp<"${until}"` : ''} AND (${names})`;
}

async function count(project, f, tok) {
  const res = await fetch('https://logging.googleapis.com/v2/entries:list', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'x-goog-user-project': project },
    body: JSON.stringify({ resourceNames: [`projects/${project}`], filter: f, orderBy: 'timestamp desc', pageSize: 5 }),
  });
  if (!res.ok) throw new Error(`Logging API ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const body = await res.json();
  return (body.entries || []).map((e) => ({ timestamp: e.timestamp, revision: e.resource && e.resource.labels && e.resource.labels.revision_name }));
}

async function main(argv) {
  const a = parse(argv);
  const m = JSON.parse(fs.readFileSync(a.manifest, 'utf8').replace(/^﻿/, ''));
  const revisions = routed(m);
  const tok = execFileSync(process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud', ['auth', 'print-access-token'],
    { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
  const since = [];
  let control = [];
  for (let i = 0; i < revisions.length; i += 40) {
    since.push(...await count(a.project, filter(revisions.slice(i, i + 40), a.since), tok));
    if (!control.length) control = await count(a.project, filter(revisions.slice(i, i + 40), a.controlFrom, a.controlUntil), tok);
  }
  const record = { project: a.project, revisions: revisions.length, since: a.since, entriesSince: since.length,
    sample: since.slice(0, 5), control: { from: a.controlFrom, until: a.controlUntil, found: control.length > 0 } };
  if (a.out) fs.writeFileSync(a.out, `${JSON.stringify(record, null, 1)}\n`);
  console.log(`${revisions.length} routed revisions from the manifest. Since ${a.since}: ${since.length} entries. ` +
    `Control (${a.controlFrom} to ${a.controlUntil}): ${control.length ? 'found entries' : 'FOUND NOTHING'}.`);
  const ok = since.length === 0 && control.length > 0;
  console.log(ok ? 'QUIET: none of these revisions has logged anything since.' : 'NOT PROVED.');
  return ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (err) => {
    console.error(`quiet_logs: ${err && err.message}`);
    process.exitCode = 2;
  });
}

module.exports = { parse, routed, filter };
