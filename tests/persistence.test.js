import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createServerState } from '../server/state.js';

function fakePublicKey(seed) {
  return {
    kty: 'EC',
    crv: 'P-256',
    x: `x_${seed}`,
    y: `y_${seed}`
  };
}

test('persistence: encrypted durable state survives restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roya-state-'));

  const options = {
    persistence: {
      enabled: true,
      dataDir,
      secret: 'test-persistence-secret'
    }
  };

  const accountSeed = 'alice-seed';
  const signingPublicKey = fakePublicKey(`sig_${accountSeed}`);
  const ecdhPublicKey = fakePublicKey(`ecdh_${accountSeed}`);

  const stateA = createServerState(options);

  try {
    const registrationA = stateA.registerUser({
      displayName: 'Alice',
      signingPublicKey,
      ecdhPublicKey
    });

    const channel = stateA.handleAction(registrationA.sessionId, {
      type: 'create_channel',
      payload: {
        name: 'persistance-safe',
        type: 'text',
        topic: 'VERY_SECRET_TOPIC_42',
        isPrivate: false
      }
    }).channel;

    stateA.handleAction(registrationA.sessionId, {
      type: 'send_chat',
      payload: {
        channelId: channel.id,
        envelopes: [{ toUserId: registrationA.self.id, iv: 'iv1', ciphertext: 'cipher1' }]
      }
    });

    stateA.handleAction(registrationA.sessionId, {
      type: 'update_profile',
      payload: {
        patch: {
          status: 'focused',
          bio: 'building open source infra'
        }
      }
    });

    stateA.flushPersistence();

    const persistedBlob = fs.readFileSync(path.join(dataDir, 'server-state.enc'), 'utf8');
    assert.ok(!persistedBlob.includes('VERY_SECRET_TOPIC_42'));
  } finally {
    stateA.dispose();
  }

  const stateB = createServerState(options);

  try {
    const registrationB = stateB.registerUser({
      displayName: 'Alice',
      signingPublicKey,
      ecdhPublicKey
    });

    assert.equal(registrationB.self.role, 'owner');
    assert.equal(registrationB.self.profile.status, 'focused');

    const recoveredChannel = registrationB.channels.find((item) => item.name === 'persistance-safe');
    assert.ok(recoveredChannel);

    const recoveredHistory = registrationB.history[recoveredChannel.id] ?? [];
    assert.ok(recoveredHistory.length > 0);
  } finally {
    stateB.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
