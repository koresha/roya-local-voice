import assert from 'node:assert/strict';
import test from 'node:test';

import { SECURITY_HEADERS } from '../server/security.js';
import { createServerState } from '../server/state.js';

function fakePublicKey(seed) {
  return {
    kty: 'EC',
    crv: 'P-256',
    x: `x_${seed}`,
    y: `y_${seed}`
  };
}

function registerUser(state, displayName, seed) {
  return state.registerUser({
    displayName,
    signingPublicKey: fakePublicKey(`sig_${seed}`),
    ecdhPublicKey: fakePublicKey(`ecdh_${seed}`)
  });
}

test('security: mandatory security headers are defined', () => {
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /default-src 'self'/);
  assert.equal(SECURITY_HEADERS['X-Frame-Options'], 'DENY');
  assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');
  assert.match(SECURITY_HEADERS['Permissions-Policy'], /microphone=\(self\)/);
});

test('security: server enforces authorization and payload validation', () => {
  const state = createServerState();

  try {
    const owner = registerUser(state, 'Owner', 'owner');
    const member = registerUser(state, 'Member', 'member');
    const outsider = registerUser(state, 'Outsider', 'outsider');

    assert.throws(() => {
      state.handleAction(member.sessionId, {
        type: 'create_channel',
        payload: {
          name: 'forbidden',
          type: 'text'
        }
      });
    }, /channel_manage_forbidden/);

    const privateChannel = state.handleAction(owner.sessionId, {
      type: 'create_channel',
      payload: {
        name: 'security-private',
        type: 'text',
        isPrivate: true,
        allowedMemberIds: [member.self.id]
      }
    }).channel;

    assert.throws(() => {
      state.handleAction(outsider.sessionId, {
        type: 'send_chat',
        payload: {
          channelId: privateChannel.id,
          envelopes: [{ toUserId: outsider.self.id, iv: 'iv', ciphertext: 'ct' }]
        }
      });
    }, /channel_invalid/);

    assert.throws(() => {
      state.handleAction(owner.sessionId, {
        type: 'send_chat',
        payload: {
          channelId: 'txt_general',
          envelopes: []
        }
      });
    }, /message_envelopes_invalid/);

    assert.throws(() => {
      state.handleAction(member.sessionId, {
        type: 'signal',
        payload: {
          toUserId: owner.self.id,
          data: { ping: true }
        }
      });
    }, /signal_not_allowed/);
  } finally {
    state.dispose();
  }
});
