'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
function describeCode(root, revision) {
  const sourceRoots = ['apps/platform', 'packages/cloudproof-product', 'api',
    'tools/build-web.js', 'tools/build-platform-data.js', 'tools/cloudproof-platform-server.js',
    'packages/cloudproof-ops/cpu-staging-policy.js', 'packages/cloudproof-ops/sha256.js',
    'packages/cloudproof-ops/cpu-demo.js', 'packages/cloudproof-ops/cpu-rollout-replay.js',
    'tools/cloudproof-rollout-replay.js', 'tools/cloudproof-argocd-advice.js', 'tools/cloudproof-promotion-advice.js'];
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const walk = relative => {
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute)) return [];
    if (fs.statSync(absolute).isDirectory()) return fs.readdirSync(absolute).sort().flatMap(name => walk(path.join(relative, name)));
    return [{ path: relative.replaceAll('\\', '/'), sha256: hash(fs.readFileSync(absolute)) }];
  };
  const files = sourceRoots.flatMap(walk).sort((a, b) => a.path.localeCompare(b.path));
  let dirty = true;
  try { dirty = Boolean(execFileSync('git', ['status', '--porcelain', '--untracked-files=normal', '--', ...sourceRoots], { cwd: root, encoding: 'utf8', windowsHide: true }).trim()); } catch { /* exported source package is an uncommitted build */ }
  return { baseRevision: revision, dirty, sourceDigest: hash(JSON.stringify(files)), files,
    statement: dirty ? 'Working-tree build. The base Git revision alone does not identify these source bytes; sourceDigest binds the listed implementation files.' : 'Committed implementation with an additional source-file digest.' };
}
module.exports = { describeCode };
