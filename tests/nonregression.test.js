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
    ecdhPublicKey: fakePublicKey(`ecdh_${seed}`),
    profile: {
      status: `status-${seed}`,
      bio: `bio-${seed}`,
      pronouns: 'they/them',
      accentColor: '#6cc0ac',
      avatarGlyph: '◉'
    }
  });
}

async function poll(state, sessionId) {
  return state.poll(sessionId, 5);
}

test('non-regression: advanced channel/chat/profile lifecycle stays functional', async () => {
  const state = createServerState();

  try {
    const alice = registerUser(state, 'Alice', 'alice');
    const bob = registerUser(state, 'Bob', 'bob');

    assert.equal(alice.self.role, 'owner');
    assert.equal(bob.self.role, 'member');

    const aliceEventsAfterJoin = await poll(state, alice.sessionId);
    assert.ok(aliceEventsAfterJoin.some((event) => event.type === 'member_joined'));

    const privateChannelResult = state.handleAction(alice.sessionId, {
      type: 'create_channel',
      payload: {
        name: 'ops secure',
        type: 'text',
        topic: 'sensitive updates',
        isPrivate: true,
        allowedMemberIds: [bob.self.id]
      }
    });

    const privateChannel = privateChannelResult.channel;
    assert.equal(privateChannel.isPrivate, true);

    const bobEventsAfterChannel = await poll(state, bob.sessionId);
    assert.ok(
      bobEventsAfterChannel.some(
        (event) =>
          (event.type === 'channel_created' && event.payload.channel.id === privateChannel.id) ||
          event.type === 'channels_sync'
      )
    );

    state.handleAction(bob.sessionId, {
      type: 'set_text_channel',
      payload: {
        channelId: privateChannel.id
      }
    });

    const bobMessage = state.handleAction(bob.sessionId, {
      type: 'send_chat',
      payload: {
        channelId: privateChannel.id,
        envelopes: [
          { toUserId: alice.self.id, iv: 'ivA1', ciphertext: 'cipherA1' },
          { toUserId: bob.self.id, iv: 'ivB1', ciphertext: 'cipherB1' }
        ]
      }
    });

    const bobMessageId = bobMessage.messageId;
    assert.ok(typeof bobMessageId === 'string');

    const aliceChatEvents = await poll(state, alice.sessionId);
    const chatEvent = aliceChatEvents.find((event) => event.type === 'chat_message');
    assert.ok(chatEvent);
    assert.equal(chatEvent.payload.fromUserId, bob.self.id);

    state.handleAction(bob.sessionId, {
      type: 'manage_message',
      payload: {
        channelId: privateChannel.id,
        messageId: bobMessageId,
        operation: 'edit',
        envelopes: [
          { toUserId: alice.self.id, iv: 'ivA2', ciphertext: 'cipherA2' },
          { toUserId: bob.self.id, iv: 'ivB2', ciphertext: 'cipherB2' }
        ]
      }
    });

    const aliceEditEvents = await poll(state, alice.sessionId);
    const messageUpdated = aliceEditEvents.find((event) => event.type === 'message_updated');
    assert.ok(messageUpdated);
    assert.equal(messageUpdated.payload.message.id, bobMessageId);
    assert.equal(messageUpdated.payload.operation, 'edit');

    state.handleAction(alice.sessionId, {
      type: 'manage_message',
      payload: {
        channelId: privateChannel.id,
        messageId: bobMessageId,
        operation: 'pin'
      }
    });

    const bobPinEvents = await poll(state, bob.sessionId);
    const pinUpdate = bobPinEvents.find(
      (event) => event.type === 'message_updated' && event.payload.operation === 'pin'
    );
    assert.ok(pinUpdate);

    state.handleAction(bob.sessionId, {
      type: 'update_profile',
      payload: {
        patch: {
          status: 'busy',
          bio: 'new bio'
        }
      }
    });

    const aliceProfileEvents = await poll(state, alice.sessionId);
    assert.ok(aliceProfileEvents.some((event) => event.type === 'member_profile_updated'));

    state.handleAction(alice.sessionId, {
      type: 'set_member_role',
      payload: {
        targetUserId: bob.self.id,
        role: 'moderator'
      }
    });

    const bobRoleEvents = await poll(state, bob.sessionId);
    assert.ok(bobRoleEvents.some((event) => event.type === 'member_role_updated'));

    state.handleAction(bob.sessionId, {
      type: 'join_voice',
      payload: {
        channelId: 'voc_lobby'
      }
    });

    const aliceVoiceEvents = await poll(state, alice.sessionId);
    assert.ok(aliceVoiceEvents.some((event) => event.type === 'voice_state_updated'));

    state.handleAction(alice.sessionId, {
      type: 'archive_channel',
      payload: {
        channelId: privateChannel.id
      }
    });

    const bobArchiveEvents = await poll(state, bob.sessionId);
    assert.ok(
      bobArchiveEvents.some((event) => event.type === 'channel_archived' || event.type === 'channels_sync')
    );

    state.logout(bob.sessionId);

    const aliceAfterLogout = await poll(state, alice.sessionId);
    assert.ok(aliceAfterLogout.some((event) => event.type === 'member_left'));
  } finally {
    state.dispose();
  }
});
