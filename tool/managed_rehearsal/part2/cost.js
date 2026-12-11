'use strict';

// V03 part 2 spending, as an UPPER bound from the provider's own counters,
// priced in NZD at the plan's quoted Cloud Billing Catalog prices. Free tiers
// are ignored, so the real bill can only be lower. The runner checks it before
// every step and every deploy, and stops before the approved maximum.

const cloud = require('./cloud');

/** NZD for [usage] at [pricing] (pure). */
function costOf(usage, pricing, { now = Date.now(), cleanupBy } = {}) {
  const p = pricing;
  const monthsLeft = Math.max(0, (Date.parse(cleanupBy) - now) / (30 * 86400e3));
  const daysLeft = Math.max(0, (Date.parse(cleanupBy) - now) / 86400e3);
  const parts = {
    firestore: usage.reads * p.firestore.read + usage.writes * p.firestore.write + usage.deletes * p.firestore.delete,
    // Every billable instance second at 1 vCPU and 0.5 GiB: no release function asks for more.
    run: usage.instanceSeconds * (p.run.vcpuSecond + 0.5 * p.run.gibSecond),
    build: usage.buildMinutes * p.build.minute,
    // What is stored now, kept until the clean-up date.
    registry: (usage.registryBytes / 2 ** 30) * p.registry.gibMonth * monthsLeft,
    scheduler: usage.jobs * daysLeft * p.scheduler.jobDay,
    other: p.otherAllowance,
  };
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return { parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v * 10000) / 10000])),
    total: Math.ceil(total * 100) / 100 };
}

async function metricSum(project, type, startIso, endIso) {
  const seconds = Math.max(60, Math.ceil((Date.parse(endIso) - Date.parse(startIso)) / 1000));
  const q = new URLSearchParams({
    filter: `metric.type="${type}"`,
    'interval.startTime': startIso,
    'interval.endTime': endIso,
    'aggregation.alignmentPeriod': `${seconds}s`,
    'aggregation.perSeriesAligner': 'ALIGN_SUM',
    'aggregation.crossSeriesReducer': 'REDUCE_SUM',
  });
  const r = await cloud.api(project, 'GET', `https://monitoring.googleapis.com/v3/projects/${project}/timeSeries?${q}`);
  let sum = 0;
  let found = false;
  for (const ts of r.timeSeries || []) {
    for (const pt of ts.points || []) {
      const v = pt.value || {};
      sum += Number(v.int64Value || v.doubleValue || 0);
      found = true;
    }
  }
  return { sum, found };
}

async function firestoreOps(project, startIso, endIso) {
  const out = {};
  for (const kind of ['read', 'write', 'delete']) {
    const ops = await metricSum(project, `firestore.googleapis.com/document/${kind}_ops_count`, startIso, endIso);
    const old = await metricSum(project, `firestore.googleapis.com/document/${kind}_count`, startIso, endIso);
    out[`${kind}s`] = Math.max(ops.sum, old.sum);
  }
  return out;
}

async function buildMinutes(project, startIso) {
  let minutes = 0;
  let builds = 0;
  for (const where of [`locations/${cloud.REGION}`, 'locations/global']) {
    const filter = encodeURIComponent(`create_time>"${startIso}"`);
    const list = await cloud.paged(project,
      `https://cloudbuild.googleapis.com/v1/projects/${project}/${where}/builds?pageSize=500&filter=${filter}`, 'builds');
    for (const b of list) {
      if (!b.startTime) continue;
      const end = b.finishTime ? Date.parse(b.finishTime) : Date.now();
      minutes += Math.ceil(Math.max(1, end - Date.parse(b.startTime)) / 60e3);
      builds += 1;
    }
  }
  return { minutes, builds };
}

async function registryBytes(project) {
  const r = await cloud.paged(project,
    `https://artifactregistry.googleapis.com/v1/projects/${project}/locations/${cloud.REGION}/repositories?pageSize=100`, 'repositories');
  return r.reduce((a, repo) => a + Number(repo.sizeBytes || 0), 0);
}

/** The usage since [startIso], read from the provider. */
async function usageSince(project, startIso) {
  const endIso = new Date(Date.now() - 1000).toISOString();
  const fs = await firestoreOps(project, startIso, endIso);
  const run = await metricSum(project, 'run.googleapis.com/container/billable_instance_time', startIso, endIso);
  const build = await buildMinutes(project, startIso);
  const jobs = (await cloud.listJobs(project)).length;
  return { ...fs, instanceSeconds: run.sum, buildMinutes: build.minutes, builds: build.builds,
    registryBytes: await registryBytes(project), jobs, at: endIso };
}

module.exports = { costOf, usageSince, metricSum };
