'use strict';

// Record the versions handed to the composer, including each absence and the
// ordered membership of each query. A before/after sample misses a transient
// event consumed between samples. Keep observations private to one attempt.
function version(doc) {
  return doc.exists ? [doc.updateTime.seconds, doc.updateTime.nanoseconds] : null;
}

function observation(snap) {
  return JSON.stringify(snap.docs
    ? snap.docs.map((doc) => [doc.ref.path, version(doc)])
    : version(snap));
}

function reportReads(db) {
  const observations = [];
  function remember(target, snap) {
    observations.push([target, observation(snap)]);
    return snap;
  }
  return {
    strict: true,
    collection: (name) => db.collection(name),
    async get(target) {
      return remember(target, await target.get());
    },
    async getAll(...refs) {
      const docs = await db.getAll(...refs);
      return docs.map((doc) => remember(doc.ref, doc));
    },
    async current(tx) {
      for (const [target, seen] of observations) {
        if (observation(await tx.get(target)) !== seen) return false;
      }
      return true;
    },
  };
}

module.exports = { reportReads };
