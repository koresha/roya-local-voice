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

test('security: mandatory security headers are defined', () => {
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /default-src 'self'/);
  assert.equal(SECURITY_HEADERS['X-Frame-Options'], 'DENY');
  assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');
  assert.match(SECURITY_HEADERS['Permissions-Policy'], /microphone=\(self\)/);
});

test('security: server rejects malformed encrypted payloads', () => {
  const state = createServerState();

  try {
    const registration = state.registerUser({
      displayName: 'SecUser',
      signingPublicKey: fakePublicKey('sig'),
      ecdhPublicKey: fakePublicKey('ecdh')
    });

    assert.throws(() => {
      state.handleAction(registration.sessionId, {
        type: 'send_chat',
        payload: {
          channelId: 'txt_general',
          envelopes: []
        }
      });
    }, /message_envelopes_invalid/);

    assert.throws(() => {
      state.handleAction(registration.sessionId, {
        type: 'certify_member',
        payload: {
          targetUserId: 'missing',
          signature: 'abc'
        }
      });
    }, /certification_target_invalid/);
  } finally {
    state.dispose();
  }
});
