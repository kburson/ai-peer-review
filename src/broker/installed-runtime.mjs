import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AprError } from '../errors.mjs';

const packageRoot = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const commandPath = 'bin/peer-review.mjs';
const brokerPath = 'bin/peer-review-broker.mjs';
const digestPattern = /^sha256:[a-f0-9]{64}$/;

function readRuntimeFile(relative) {
  const file = path.join(packageRoot, relative);
  if (!lstatSync(file).isFile() || realpathSync(file) !== file)
    throw new Error(`Installed package runtime file is not an ordinary file: ${file}`);
  return readFileSync(file);
}

function fingerprintTree(hash, relative) {
  for (const entry of readdirSync(path.join(packageRoot, relative), {
    withFileTypes: true,
  }).sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)))) {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) fingerprintTree(hash, child);
    else
      hash
        .update(JSON.stringify(child))
        .update(createHash('sha256').update(readRuntimeFile(child)).digest());
  }
}

export function installedRuntimeVersions() {
  return Object.freeze({
    package_version: JSON.parse(readRuntimeFile('package.json')).version,
    broker_protocol_version: 2,
    node_major: Number(process.versions.node.split('.')[0]),
  });
}

export function describeInstalledRuntime() {
  try {
    const nodeExecutable = realpathSync(process.execPath);
    const node = statSync(nodeExecutable, { bigint: true });
    const hash = createHash('sha256')
      .update('ai-peer-review.installed-runtime/v1\0')
      .update(
        JSON.stringify([
          process.version,
          ...[node.dev, node.ino, node.size, node.mtimeNs, node.ctimeNs].map(String),
        ])
      )
      .update(readRuntimeFile('package.json'))
      .update(readRuntimeFile('provenance/extraction-manifest.json'));
    for (const directory of ['bin', 'src', 'schemas', 'templates']) {
      if (realpathSync(path.join(packageRoot, directory)) !== path.join(packageRoot, directory))
        throw new Error(`Installed runtime directory is not canonical: ${directory}`);
      fingerprintTree(hash, directory);
    }
    readRuntimeFile(commandPath);
    readRuntimeFile(brokerPath);
    return Object.freeze({
      root: packageRoot,
      entrypoint: path.join(packageRoot, commandPath),
      nodeExecutable,
      digest: `sha256:${hash.digest('hex')}`,
    });
  } catch (cause) {
    throw new AprError(
      'APR_BROKER_RUNTIME_MISSING',
      'Installed Peer Review runtime is unavailable.',
      {
        recovery: 'Restore the exact installed Peer Review package and Node executable.',
        cause,
      }
    );
  }
}

export function installedBrokerEntrypoint() {
  return path.join(packageRoot, brokerPath);
}

export function isInstalledRuntimeReference(reference) {
  return (
    typeof reference?.root === 'string' &&
    path.isAbsolute(reference.root) &&
    reference.entrypoint === path.join(reference.root, commandPath) &&
    typeof reference.nodeExecutable === 'string' &&
    path.isAbsolute(reference.nodeExecutable) &&
    digestPattern.test(reference.digest)
  );
}

export function sameRuntimeReference(left, right) {
  return (
    left?.root === right?.root &&
    left?.entrypoint === right?.entrypoint &&
    left?.nodeExecutable === right?.nodeExecutable &&
    left?.digest === right?.digest
  );
}

export function matchesInstalledRuntime(reference, installed = describeInstalledRuntime()) {
  return isInstalledRuntimeReference(reference) && sameRuntimeReference(reference, installed);
}

export function isHistoricalRuntimeReference(reference, projectRoot, requestDigest) {
  if (
    typeof projectRoot !== 'string' ||
    !/^[a-f0-9]{64}$/.test(requestDigest ?? '') ||
    !digestPattern.test(reference?.digest)
  )
    return false;
  const root = path.join(projectRoot, '.scratch', 'peer-review', 'runtimes', requestDigest);
  return (
    reference.root === root &&
    reference.entrypoint === path.join(root, 'package', commandPath) &&
    (reference.nodeExecutable === path.join(root, 'node', 'node') ||
      reference.nodeExecutable === path.join(root, 'node', 'node.exe'))
  );
}
