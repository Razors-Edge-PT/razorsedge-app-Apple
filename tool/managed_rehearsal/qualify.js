#!/usr/bin/env node
'use strict';

// Offline qualification of the managed rehearsal harness on the local
// Firestore emulator. It is NOT rehearsal evidence: the emulator's read-only
// transactions can mix versions (MANAGED_REHEARSAL.md), and it keeps read
// times indefinitely. It shows that every step runs end to end against the
// exact accepted G, that the controls are detected, and where the emulator
// differs from managed Firestore.
//
//   node tool/managed_rehearsal/qualify.js --g <G worktree> --jar <cloud-firestore-emulator jar>
//     --evidence <new dir outside the repo> [--port 8181] [--scale-iterations n] [--scale-paging n] [--steps ...]

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');

function parse(argv) {
  const a = { port: 8181, passthrough: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]];
    assert(v !== undefined, `${k} needs a value`);
    if (k === '--jar') a.jar = v;
    else if (k === '--port') a.port = Number(v);
    else if (['--g', '--evidence', '--scale-iterations', '--scale-paging', '--steps'].includes(k)) a.passthrough.push(k, v);
    else throw new Error(`Unknown argument ${k}`);
  }
  assert(a.jar && Number.isSafeInteger(a.port), '--jar is required');
  return a;
}

async function ready(host) {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`http://${host}/`);
      if (res.status < 500) return;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('The emulator did not start');
}

function stop(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ }
  } else {
    child.kill('SIGTERM');
  }
}

async function main() {
  const a = parse(process.argv.slice(2));
  const host = `127.0.0.1:${a.port}`;
  const emulator = spawn('java', ['-jar', a.jar, '--host=127.0.0.1', `--port=${a.port}`], { stdio: 'ignore' });
  console.log(`emulator pid ${emulator.pid} on ${host}`);
  let code = 2;
  try {
    await ready(host);
    const env = { ...process.env, FIRESTORE_EMULATOR_HOST: host };
    delete env.GOOGLE_APPLICATION_CREDENTIALS;
    const run = spawn(process.execPath, [path.join(__dirname, 'run.js'), '--offline-qualification',
      '--project', 'demo-e1rm-qualification', '--plan', path.join(__dirname, 'plan.example.json'), ...a.passthrough],
    { env, stdio: 'inherit' });
    code = await new Promise((r) => run.on('exit', r));
  } finally {
    stop(emulator);
  }
  process.exitCode = code;
}

if (require.main === module) main().catch((err) => { console.error(err); process.exitCode = 2; });
