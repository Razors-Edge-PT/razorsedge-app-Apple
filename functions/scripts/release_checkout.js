'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const git = (...args) => execFileSync('git', args, { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8' }).trim();

function requireArtifact(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha) || git('rev-parse', 'HEAD') !== sha ||
      git('status', '--porcelain', '--untracked-files=no', '--', 'functions')) {
    throw new Error('requires a clean checkout of the approved full artifact SHA');
  }
}

function requirePair(p, g) {
  requireArtifact(p);
  const scoring = ['functions/showcase/e1rm_spec.js', 'functions/showcase/re_points.js'];
  if (!/^[0-9a-f]{40}$/.test(g) || git('rev-parse', g + '^') !== p ||
    git('diff', '--name-only', p, g) !== scoring.join('\n')) throw new Error('wrong successor P/G pair');
}

module.exports = { requireArtifact, requirePair };
