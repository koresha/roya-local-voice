import assert from 'node:assert/strict';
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

function registerUser(state, displayName, seed) {
  return state.registerUser({
    displayName,
    signingPublicKey: fakePublicKey(`sig_${seed}`),
    ecdhPublicKey: fakePublicKey(`ecdh_${seed}`)
  });
}

test('non-regression: members/channels/chat/voice flow stays functional', async () => {
  const state = createServerState();

  try {
    const alice = registerUser(state, 'Alice', 'alice');
    const bob = registerUser(state, 'Bob', 'bob');

    const aliceEventsAfterJoin = await state.poll(alice.sessionId, 5);
    assert.equal(aliceEventsAfterJoin.length, 1);
    assert.equal(aliceEventsAfterJoin[0].type, 'member_joined');
    assert.equal(aliceEventsAfterJoin[0].payload.member.id, bob.self.id);

    const createChannelResult = state.handleAction(alice.sessionId, {
      type: 'create_channel',
      payload: {
        name: 'build room',
        type: 'text'
      }
    });

    const createdChannel = createChannelResult.channel;
    assert.ok(createdChannel.id.startsWith('txt_'));

    const bobEvents = await state.poll(bob.sessionId, 5);
    const channelCreated = bobEvents.find((event) => event.type === 'channel_created');
    assert.ok(channelCreated);
    assert.equal(channelCreated.payload.channel.id, createdChannel.id);

    state.handleAction(alice.sessionId, {
      type: 'send_chat',
      payload: {
        channelId: createdChannel.id,
        envelopes: [
          { toUserId: alice.self.id, iv: 'ivA', ciphertext: 'cipherA' },
          { toUserId: bob.self.id, iv: 'ivB', ciphertext: 'cipherB' }
        ]
      }
    });

    const bobChatEvents = await state.poll(bob.sessionId, 5);
    const chatEvent = bobChatEvents.find((event) => event.type === 'chat_message');
    assert.ok(chatEvent);
    assert.equal(chatEvent.payload.channelId, createdChannel.id);
    assert.equal(chatEvent.payload.fromUserId, alice.self.id);

    state.handleAction(bob.sessionId, {
      type: 'join_voice',
      payload: {
        channelId: 'voc_lobby'
      }
    });

    const aliceVoiceEvents = await state.poll(alice.sessionId, 5);
    const voiceEvent = aliceVoiceEvents.find((event) => event.type === 'voice_state_updated');
    assert.ok(voiceEvent);
    assert.equal(voiceEvent.payload.userId, bob.self.id);
    assert.equal(voiceEvent.payload.channelId, 'voc_lobby');

    state.logout(bob.sessionId);

    const aliceAfterLogout = await state.poll(alice.sessionId, 5);
    assert.ok(aliceAfterLogout.some((event) => event.type === 'member_left'));
  } finally {
    state.dispose();
  }
});
