'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { reportReads } = require('../coach/report_reads');

function fixture() {
  const docs = new Map();
  const tx = { get: (ref) => ref.get() };
  const db = { getAll: (...refs) => Promise.all(refs.map((ref) => ref.get())) };
  function ref(path) {
    const target = { path, get: () => ({
      ref: target, exists: docs.has(path),
      updateTime: { seconds: 17, nanoseconds: docs.get(path) },
    }) };
    return target;
  }
  return { seen: reportReads(db), docs, tx, ref };
}

test('AV5: the event present only during actual composition invalidates that draft', async () => {
  const { seen, docs, tx, ref } = fixture();
  const event = ref('events/pb');
  const q = { get: () => ({ docs: docs.has(event.path) ? [event.get()] : [] }) };
  assert.equal(q.get().docs.length, 0);
  docs.set(event.path, 1);
  assert.equal((await seen.get(q)).docs.length, 1);
  assert.equal(await seen.current(tx), true);
  docs.delete(event.path);
  assert.equal(q.get().docs.length, 0);
  assert.equal(await seen.current(tx), false);
});

test('AV5: absent batched workout or catalogue document created before commit', async () => {
  const { seen, docs, tx, ref } = fixture();
  const missing = ref('workouts/monday');
  const [snapshot] = await seen.getAll(missing);
  assert.equal(snapshot.exists, false);
  assert.equal(await seen.current(tx), true);
  docs.set(missing.path, 1);
  assert.equal(await seen.current(tx), false);
});
