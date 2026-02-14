import crypto from 'node:crypto';

const DEFAULT_CHANNELS = [
  { id: 'txt_general', name: 'general', type: 'text' },
  { id: 'txt_annonces', name: 'annonces', type: 'text' },
  { id: 'voc_lobby', name: 'lobby', type: 'voice' },
  { id: 'voc_focus', name: 'focus', type: 'voice' }
];

const MAX_QUEUE_SIZE = 500;
const MAX_MESSAGES_PER_TEXT_CHANNEL = 300;
const MAX_CERTIFICATES = 1000;
const MAX_POLL_TIMEOUT_MS = 30_000;
const INACTIVITY_TIMEOUT_MS = 2 * 60_000;
const CLEANUP_INTERVAL_MS = 30_000;

function nowIso() {
  return new Date().toISOString();
}

function randomId(prefix) {
  return `${prefix}${crypto.randomBytes(10).toString('hex')}`;
}

function sanitizeChannelName(name) {
  const cleaned = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_ ]/g, '')
    .replace(/\s+/g, '-');
  if (!cleaned) {
    return null;
  }
  return cleaned.slice(0, 32);
}

function clamp(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

export function createServerState() {
  const serverId = randomId('srv_');
  const serverName = 'Roya Local Server';

  const channelsById = new Map(DEFAULT_CHANNELS.map((channel) => [channel.id, { ...channel }]));
  const messagesByChannelId = new Map(
    DEFAULT_CHANNELS.filter((channel) => channel.type === 'text').map((channel) => [channel.id, []])
  );

  const usersBySessionId = new Map();
  const usersByUserId = new Map();
  const queuesBySessionId = new Map();
  const pollWaitersBySessionId = new Map();
  const certificates = [];

  let channelSeq = 1;

  const cleanupInterval = setInterval(cleanupInactiveUsers, CLEANUP_INTERVAL_MS);
  cleanupInterval.unref?.();

  function memberView(user) {
    return {
      id: user.id,
      displayName: user.displayName,
      joinedAt: user.joinedAt,
      signingPublicKey: user.signingPublicKey,
      ecdhPublicKey: user.ecdhPublicKey,
      activeVoiceChannelId: user.activeVoiceChannelId,
      activeTextChannelId: user.activeTextChannelId,
      lastSeenAt: user.lastSeenAt
    };
  }

  function listMembers() {
    return Array.from(usersByUserId.values()).map(memberView);
  }

  function listChannels() {
    return Array.from(channelsById.values()).map((channel) => ({ ...channel }));
  }

  function getTextHistory() {
    const history = {};
    for (const [channelId, messages] of messagesByChannelId.entries()) {
      history[channelId] = messages.slice(-100);
    }
    return history;
  }

  function createPublicSnapshot() {
    return {
      server: {
        id: serverId,
        name: serverName
      },
      channels: listChannels(),
      members: listMembers(),
      certificates: [...certificates],
      history: getTextHistory()
    };
  }

  function queueEvent(sessionId, event) {
    const queue = queuesBySessionId.get(sessionId);
    if (!queue) {
      return;
    }

    queue.push(event);
    if (queue.length > MAX_QUEUE_SIZE) {
      queue.splice(0, queue.length - MAX_QUEUE_SIZE);
    }

    flushPollWaiter(sessionId);
  }

  function flushPollWaiter(sessionId) {
    const waiter = pollWaitersBySessionId.get(sessionId);
    const queue = queuesBySessionId.get(sessionId);
    if (!waiter || !queue || queue.length === 0) {
      return;
    }

    clearTimeout(waiter.timer);
    pollWaitersBySessionId.delete(sessionId);
    const payload = queue.splice(0, queue.length);
    waiter.resolve(payload);
  }

  function broadcastEvent(event, options = {}) {
    const { exceptSessionId } = options;
    for (const sessionId of queuesBySessionId.keys()) {
      if (exceptSessionId && sessionId === exceptSessionId) {
        continue;
      }
      queueEvent(sessionId, event);
    }
  }

  function getUserFromSession(sessionId) {
    if (!sessionId) {
      return null;
    }
    return usersBySessionId.get(sessionId) ?? null;
  }

  function touchUser(user) {
    user.lastSeenAt = nowIso();
    user.lastSeenEpoch = Date.now();
  }

  function removeUserBySession(sessionId, reason = 'disconnect') {
    const user = usersBySessionId.get(sessionId);
    if (!user) {
      return;
    }

    usersBySessionId.delete(sessionId);
    usersByUserId.delete(user.id);
    queuesBySessionId.delete(sessionId);

    const waiter = pollWaitersBySessionId.get(sessionId);
    if (waiter) {
      clearTimeout(waiter.timer);
      pollWaitersBySessionId.delete(sessionId);
      waiter.resolve([]);
    }

    broadcastEvent({
      type: 'member_left',
      payload: {
        memberId: user.id,
        reason,
        leftAt: nowIso()
      }
    });

    broadcastEvent({
      type: 'voice_state_updated',
      payload: {
        userId: user.id,
        channelId: null,
        updatedAt: nowIso()
      }
    });
  }

  function cleanupInactiveUsers() {
    const threshold = Date.now() - INACTIVITY_TIMEOUT_MS;
    for (const [sessionId, user] of usersBySessionId.entries()) {
      if (user.lastSeenEpoch < threshold) {
        removeUserBySession(sessionId, 'inactive_timeout');
      }
    }
  }

  function registerUser(payload) {
    const displayName = String(payload?.displayName ?? '').trim();
    const signingPublicKey = payload?.signingPublicKey;
    const ecdhPublicKey = payload?.ecdhPublicKey;

    if (!displayName || displayName.length > 32) {
      throw new Error('display_name_invalid');
    }
    if (!signingPublicKey || typeof signingPublicKey !== 'object') {
      throw new Error('signing_public_key_invalid');
    }
    if (!ecdhPublicKey || typeof ecdhPublicKey !== 'object') {
      throw new Error('ecdh_public_key_invalid');
    }

    const sessionId = randomId('sess_');
    const user = {
      id: randomId('usr_'),
      sessionId,
      displayName,
      joinedAt: nowIso(),
      signingPublicKey,
      ecdhPublicKey,
      activeTextChannelId: 'txt_general',
      activeVoiceChannelId: null,
      lastSeenAt: nowIso(),
      lastSeenEpoch: Date.now()
    };

    usersBySessionId.set(sessionId, user);
    usersByUserId.set(user.id, user);
    queuesBySessionId.set(sessionId, []);

    broadcastEvent(
      {
        type: 'member_joined',
        payload: {
          member: memberView(user)
        }
      },
      { exceptSessionId: sessionId }
    );

    return {
      sessionId,
      self: memberView(user),
      ...createPublicSnapshot()
    };
  }

  async function poll(sessionId, timeoutMs) {
    const user = getUserFromSession(sessionId);
    if (!user) {
      const error = new Error('unauthorized');
      error.code = 'unauthorized';
      throw error;
    }

    touchUser(user);

    const queue = queuesBySessionId.get(sessionId);
    if (!queue) {
      return [];
    }

    if (queue.length > 0) {
      return queue.splice(0, queue.length);
    }

    const safeTimeoutMs = clamp(timeoutMs, 500, MAX_POLL_TIMEOUT_MS, 25_000);

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pollWaitersBySessionId.delete(sessionId);
        resolve([]);
      }, safeTimeoutMs);

      const previousWaiter = pollWaitersBySessionId.get(sessionId);
      if (previousWaiter) {
        clearTimeout(previousWaiter.timer);
        previousWaiter.resolve([]);
      }

      pollWaitersBySessionId.set(sessionId, { resolve, timer });
    });
  }

  function handleAction(sessionId, action) {
    const user = getUserFromSession(sessionId);
    if (!user) {
      const error = new Error('unauthorized');
      error.code = 'unauthorized';
      throw error;
    }

    touchUser(user);

    const type = action?.type;
    const payload = action?.payload ?? {};

    switch (type) {
      case 'set_text_channel': {
        const channelId = payload.channelId;
        const channel = channelsById.get(channelId);
        if (!channel || channel.type !== 'text') {
          throw new Error('channel_invalid');
        }

        user.activeTextChannelId = channelId;
        return { activeTextChannelId: user.activeTextChannelId };
      }

      case 'send_chat': {
        const channelId = payload.channelId;
        const channel = channelsById.get(channelId);
        if (!channel || channel.type !== 'text') {
          throw new Error('channel_invalid');
        }

        const envelopes = Array.isArray(payload.envelopes)
          ? payload.envelopes
              .filter(
                (envelope) =>
                  envelope &&
                  typeof envelope.toUserId === 'string' &&
                  typeof envelope.iv === 'string' &&
                  typeof envelope.ciphertext === 'string'
              )
              .slice(0, 300)
          : [];

        if (envelopes.length === 0) {
          throw new Error('message_envelopes_invalid');
        }

        const message = {
          id: randomId('msg_'),
          channelId,
          fromUserId: user.id,
          sentAt: nowIso(),
          senderEcdhPublicKey: user.ecdhPublicKey,
          envelopes
        };

        const channelMessages = messagesByChannelId.get(channelId) ?? [];
        channelMessages.push(message);
        if (channelMessages.length > MAX_MESSAGES_PER_TEXT_CHANNEL) {
          channelMessages.splice(0, channelMessages.length - MAX_MESSAGES_PER_TEXT_CHANNEL);
        }
        messagesByChannelId.set(channelId, channelMessages);

        broadcastEvent({
          type: 'chat_message',
          payload: message
        });

        return { messageId: message.id };
      }

      case 'send_reaction': {
        const channelId = payload.channelId;
        const channel = channelsById.get(channelId);
        const emoji = String(payload.emoji ?? '').trim().slice(0, 8);

        if (!channel || channel.type !== 'text') {
          throw new Error('channel_invalid');
        }
        if (!emoji) {
          throw new Error('emoji_invalid');
        }

        broadcastEvent({
          type: 'reaction',
          payload: {
            id: randomId('rxn_'),
            channelId,
            emoji,
            fromUserId: user.id,
            createdAt: nowIso()
          }
        });

        return { ok: true };
      }

      case 'join_voice': {
        const channelId = payload.channelId;
        const channel = channelsById.get(channelId);
        if (!channel || channel.type !== 'voice') {
          throw new Error('channel_invalid');
        }

        user.activeVoiceChannelId = channelId;

        broadcastEvent({
          type: 'voice_state_updated',
          payload: {
            userId: user.id,
            channelId,
            updatedAt: nowIso()
          }
        });

        return { activeVoiceChannelId: channelId };
      }

      case 'leave_voice': {
        user.activeVoiceChannelId = null;

        broadcastEvent({
          type: 'voice_state_updated',
          payload: {
            userId: user.id,
            channelId: null,
            updatedAt: nowIso()
          }
        });

        return { activeVoiceChannelId: null };
      }

      case 'signal': {
        const toUserId = payload.toUserId;
        const targetUser = usersByUserId.get(toUserId);
        if (!targetUser) {
          throw new Error('signal_target_missing');
        }

        queueEvent(targetUser.sessionId, {
          type: 'signal',
          payload: {
            fromUserId: user.id,
            data: payload.data,
            sentAt: nowIso()
          }
        });

        return { sent: true };
      }

      case 'certify_member': {
        const targetUserId = payload.targetUserId;
        const signature = String(payload.signature ?? '').trim();
        if (!usersByUserId.has(targetUserId)) {
          throw new Error('certification_target_invalid');
        }
        if (!signature || signature.length > 4096) {
          throw new Error('certification_signature_invalid');
        }

        const certificate = {
          id: randomId('cert_'),
          fromUserId: user.id,
          targetUserId,
          signature,
          createdAt: nowIso()
        };

        certificates.push(certificate);
        if (certificates.length > MAX_CERTIFICATES) {
          certificates.splice(0, certificates.length - MAX_CERTIFICATES);
        }

        broadcastEvent({
          type: 'certificate_added',
          payload: certificate
        });

        return { certificateId: certificate.id };
      }

      case 'create_channel': {
        const typeValue = payload.type === 'voice' ? 'voice' : 'text';
        const name = sanitizeChannelName(payload.name);
        if (!name) {
          throw new Error('channel_name_invalid');
        }

        const channelId = `${typeValue === 'text' ? 'txt' : 'voc'}_${channelSeq++}`;
        const channel = {
          id: channelId,
          name,
          type: typeValue,
          createdBy: user.id,
          createdAt: nowIso()
        };

        channelsById.set(channelId, channel);
        if (channel.type === 'text') {
          messagesByChannelId.set(channelId, []);
        }

        broadcastEvent({
          type: 'channel_created',
          payload: { channel }
        });

        return { channel };
      }

      case 'heartbeat': {
        return { now: nowIso() };
      }

      default:
        throw new Error('action_unknown');
    }
  }

  function logout(sessionId) {
    removeUserBySession(sessionId, 'logout');
    return { ok: true };
  }

  function getPublicServerInfo() {
    return {
      server: {
        id: serverId,
        name: serverName,
        activeMembers: usersByUserId.size
      },
      channels: listChannels()
    };
  }

  function dispose() {
    clearInterval(cleanupInterval);
  }

  return {
    registerUser,
    poll,
    handleAction,
    logout,
    getPublicServerInfo,
    dispose
  };
}
