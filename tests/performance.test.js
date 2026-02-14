import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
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

function registerUser(state, index) {
  return state.registerUser({
    displayName: `User-${index}`,
    signingPublicKey: fakePublicKey(`sig_${index}`),
    ecdhPublicKey: fakePublicKey(`ecdh_${index}`)
  });
}

test('performance: message fanout remains lightweight', () => {
  const state = createServerState();

  try {
    const users = Array.from({ length: 18 }).map((_, index) => registerUser(state, index + 1));
    const sender = users[0];

    const envelopes = users.map((user) => ({
      toUserId: user.self.id,
      iv: `iv_${user.self.id}`,
      ciphertext: `cipher_${user.self.id}`
    }));

    const runs = 350;
    const startedAt = performance.now();

    for (let index = 0; index < runs; index += 1) {
      state.handleAction(sender.sessionId, {
        type: 'send_chat',
        payload: {
          channelId: 'txt_general',
          envelopes
        }
      });
    }

    const elapsedMs = performance.now() - startedAt;

    assert.ok(elapsedMs < 4_000, `fanout too slow: ${elapsedMs.toFixed(2)}ms for ${runs} messages`);
  } finally {
    state.dispose();
  }
});
