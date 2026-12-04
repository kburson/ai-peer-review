import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readBoundedOrdinaryFile } from '../startup/runtime-inventory.mjs';

export function describeInstalledRuntime() {
  const root = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
  const nodeExecutable = realpathSync(process.execPath);
  const node = statSync(nodeExecutable, { bigint: true });
  const packageFile = path.join(root, 'package.json');
  const metadata = readBoundedOrdinaryFile(packageFile, 1048576);
  let inventory;
  try {
    inventory = readBoundedOrdinaryFile(path.join(root, 'runtime-inventory.json'), 1048576);
  } catch (error) {
    // Source-based tests have no installed inventory. The installed runtime
    // admission fence still requires a verified inventory for production effects.
    if (error?.code !== 'ENOENT') throw error;
    inventory = metadata;
  }
  const digest = createHash('sha256')
    .update('ai-peer-review.installed-runtime/v1\0')
    .update(
      JSON.stringify([
        process.version,
        ...[node.dev, node.ino, node.size, node.mtimeNs, node.ctimeNs].map(String),
      ])
    )
    .update(inventory)
    .digest('hex');
  return Object.freeze({
    root,
    entrypoint: path.join(root, 'bin', 'peer-review.mjs'),
    nodeExecutable,
    digest: `sha256:${digest}`,
  });
}

export function matchesInstalledRuntime(reference, installed = describeInstalledRuntime()) {
  return (
    reference?.root === installed.root &&
    reference.nodeExecutable === installed.nodeExecutable &&
    reference.digest === installed.digest &&
    (reference.entrypoint === undefined || reference.entrypoint === installed.entrypoint)
  );
}

export function isInstalledRuntimeReference(reference) {
  return (
    typeof reference?.root === 'string' &&
    path.isAbsolute(reference.root) &&
    reference.entrypoint === path.join(reference.root, 'bin', 'peer-review.mjs') &&
    typeof reference.nodeExecutable === 'string' &&
    path.isAbsolute(reference.nodeExecutable) &&
    /^sha256:[a-f0-9]{64}$/.test(reference.digest)
  );
}

export function isHistoricalRuntimeReference(reference, projectRoot, requestDigest) {
  if (
    typeof reference?.root !== 'string' ||
    !/^[a-f0-9]{64}$/.test(requestDigest ?? '') ||
    typeof reference.nodeExecutable !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(reference.digest)
  )
    return false;
  const root = path.join(projectRoot, '.scratch', 'peer-review', 'runtimes', requestDigest);
  return (
    reference.root === root &&
    reference.entrypoint === path.join(root, 'package', 'bin', 'peer-review.mjs') &&
    path.dirname(reference.nodeExecutable) === path.join(root, 'node') &&
    path.normalize(reference.nodeExecutable) === reference.nodeExecutable &&
    path.basename(reference.nodeExecutable) !== '..'
  );
}

export function sameRuntimeReference(left, right) {
  return (
    left != null &&
    right != null &&
    ['root', 'entrypoint', 'nodeExecutable', 'digest'].every((key) => left[key] === right[key])
  );
}
