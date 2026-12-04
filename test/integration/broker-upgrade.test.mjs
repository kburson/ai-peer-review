import assert from 'node:assert/strict';
import test from 'node:test';

import { validateHandshake } from '../../src/broker/ipc.mjs';
import { installedRuntimeVersions } from '../../src/broker/installed-runtime.mjs';

test('installed-runtime clients reject a prior broker protocol using the same package and Node major', () => {
  const handshake = {
    schema: 'ai-peer-review.broker-handshake/v1',
    tuple: ['ai-peer-review.broker-root/v1', '/project', null, '501'],
    versions: installedRuntimeVersions(),
    instance_id: 'f'.repeat(64),
    nonce: '0'.repeat(64),
  };
  for (const versions of [
    { ...handshake.versions, package_version: '99.0.0' },
    { ...handshake.versions, broker_protocol_version: 1 },
    { ...handshake.versions, node_major: handshake.versions.node_major + 1 },
  ]) {
    assert.throws(() => validateHandshake({ ...handshake, versions }, handshake, '501'), {
      code: 'APR_BROKER_INCOMPATIBLE',
    });
  }
});
