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

test('performance: fanout + message management remains lightweight', () => {
  const state = createServerState();

  try {
    const users = Array.from({ length: 20 }).map((_, index) => registerUser(state, index + 1));
    const owner = users[0];

    const envelopes = users.map((user) => ({
      toUserId: user.self.id,
      iv: `iv_${user.self.id}`,
      ciphertext: `cipher_${user.self.id}`
    }));

    const messageRuns = 320;
    const startedAt = performance.now();

    let lastMessageId = null;

    for (let index = 0; index < messageRuns; index += 1) {
      const response = state.handleAction(owner.sessionId, {
        type: 'send_chat',
        payload: {
          channelId: 'txt_general',
          envelopes
        }
      });
      lastMessageId = response.messageId;
    }

    for (let index = 0; index < 100; index += 1) {
      state.handleAction(owner.sessionId, {
        type: 'manage_message',
        payload: {
          channelId: 'txt_general',
          messageId: lastMessageId,
          operation: index % 2 === 0 ? 'pin' : 'unpin'
        }
      });
    }

    const elapsedMs = performance.now() - startedAt;

    assert.ok(elapsedMs < 4_500, `workload too slow: ${elapsedMs.toFixed(2)}ms`);
  } finally {
    state.dispose();
  }
});
