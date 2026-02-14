import crypto from 'node:crypto';

import { fingerprintJwk } from './lib/fingerprint.js';
import { createSecureStore } from './persistence/secureStore.js';

const DEFAULT_CHANNELS = [
  {
    id: 'txt_general',
    name: 'general',
    type: 'text',
    topic: 'Discussion générale',
    slowModeSec: 0,
    isPrivate: false,
    allowedMemberIds: []
  },
  {
    id: 'txt_annonces',
    name: 'annonces',
    type: 'text',
    topic: 'Annonces serveur',
    slowModeSec: 15,
    isPrivate: false,
    allowedMemberIds: []
  },
  {
    id: 'voc_lobby',
    name: 'lobby',
    type: 'voice',
    topic: 'Vocal principal',
    slowModeSec: 0,
    isPrivate: false,
    allowedMemberIds: []
  },
  {
    id: 'voc_focus',
    name: 'focus',
    type: 'voice',
    topic: 'Vocal focus',
    slowModeSec: 0,
    isPrivate: false,
    allowedMemberIds: []
  }
];

const MAX_QUEUE_SIZE = 800;
const MAX_MESSAGES_PER_TEXT_CHANNEL = 600;
const MAX_CERTIFICATES = 2000;
const MAX_POLL_TIMEOUT_MS = 30_000;
const INACTIVITY_TIMEOUT_MS = 2 * 60_000;
const CLEANUP_INTERVAL_MS = 30_000;
const MAX_ALLOWED_MEMBERS_PER_PRIVATE_CHANNEL = 200;
const MAX_ENVELOPES_PER_MESSAGE = 450;
const PERSIST_DEBOUNCE_MS = 800;

function nowIso() {
  return new Date().toISOString();
}

function randomId(prefix) {
  return `${prefix}${crypto.randomBytes(10).toString('hex')}`;
}

function clamp(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function uniqueArray(input, limit = 1000) {
  if (!Array.isArray(input)) {
    return [];
  }
  return Array.from(new Set(input.filter((item) => typeof item === 'string').map((item) => item.trim()))).slice(
    0,
    limit
  );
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

function sanitizeTopic(topic) {
  return String(topic ?? '')
    .trim()
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .slice(0, 160);
}

function sanitizeProfileText(value, maxLength) {
  return String(value ?? '')
    .trim()
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .slice(0, maxLength);
}

function sanitizeColor(color, fallback = '#6cc0ac') {
  const value = String(color ?? '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(value)) {
    return value.toLowerCase();
  }
  return fallback;
}

function buildProfile(input = {}) {
  return {
    bio: sanitizeProfileText(input.bio, 280),
    status: sanitizeProfileText(input.status, 48) || 'available',
    pronouns: sanitizeProfileText(input.pronouns, 32),
    accentColor: sanitizeColor(input.accentColor),
    avatarGlyph: sanitizeProfileText(input.avatarGlyph, 2) || '◉',
    updatedAt: nowIso()
  };
}

function sanitizeProfilePatch(currentProfile, patch = {}) {
  const nextProfile = { ...currentProfile };

  if (Object.prototype.hasOwnProperty.call(patch, 'bio')) {
    nextProfile.bio = sanitizeProfileText(patch.bio, 280);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
    nextProfile.status = sanitizeProfileText(patch.status, 48) || 'available';
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'pronouns')) {
    nextProfile.pronouns = sanitizeProfileText(patch.pronouns, 32);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'accentColor')) {
    nextProfile.accentColor = sanitizeColor(patch.accentColor, currentProfile.accentColor);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'avatarGlyph')) {
    nextProfile.avatarGlyph = sanitizeProfileText(patch.avatarGlyph, 2) || currentProfile.avatarGlyph;
  }

  nextProfile.updatedAt = nowIso();
  return nextProfile;
}

function normalizeChannel(raw, createdBy = 'system') {
  return {
    id: String(raw.id ?? randomId('chn_')),
    name: sanitizeChannelName(raw.name) ?? 'channel',
    type: raw.type === 'voice' ? 'voice' : 'text',
    topic: sanitizeTopic(raw.topic),
    slowModeSec: clamp(raw.slowModeSec, 0, 120, 0),
    isPrivate: Boolean(raw.isPrivate),
    allowedMemberIds: uniqueArray(raw.allowedMemberIds, MAX_ALLOWED_MEMBERS_PER_PRIVATE_CHANNEL),
    createdBy: raw.createdBy ?? createdBy,
    createdAt: raw.createdAt ?? nowIso(),
    updatedAt: raw.updatedAt ?? nowIso(),
    archivedAt: raw.archivedAt ?? null
  };
}

function normalizeAccount(raw) {
  return {
    id: String(raw.id ?? randomId('usr_')),
    fingerprint: String(raw.fingerprint ?? randomId('fp_')),
    displayName: sanitizeProfileText(raw.displayName, 32) || 'user',
    signingPublicKey: raw.signingPublicKey,
    ecdhPublicKey: raw.ecdhPublicKey,
    role: raw.role === 'owner' ? 'owner' : raw.role === 'moderator' ? 'moderator' : 'member',
    profile: buildProfile(raw.profile),
    preferences: {
      lastTextChannelId: typeof raw.preferences?.lastTextChannelId === 'string' ? raw.preferences.lastTextChannelId : null,
      lastVoiceChannelId:
        typeof raw.preferences?.lastVoiceChannelId === 'string' ? raw.preferences.lastVoiceChannelId : null
    },
    createdAt: raw.createdAt ?? nowIso(),
    updatedAt: raw.updatedAt ?? nowIso(),
    lastSeenAt: raw.lastSeenAt ?? nowIso()
  };
}

function normalizeMessage(raw, channelId) {
  const envelopes = Array.isArray(raw.envelopes)
    ? raw.envelopes
        .filter(
          (envelope) =>
            envelope &&
            typeof envelope.toUserId === 'string' &&
            typeof envelope.iv === 'string' &&
            typeof envelope.ciphertext === 'string'
        )
        .slice(0, MAX_ENVELOPES_PER_MESSAGE)
    : [];

  return {
    id: String(raw.id ?? randomId('msg_')),
    channelId,
    fromUserId: String(raw.fromUserId ?? 'unknown'),
    senderEcdhPublicKey: raw.senderEcdhPublicKey,
    sentAt: raw.sentAt ?? nowIso(),
    editedAt: raw.editedAt ?? null,
    deletedAt: raw.deletedAt ?? null,
    deletedByUserId: raw.deletedByUserId ?? null,
    pinnedAt: raw.pinnedAt ?? null,
    pinnedByUserId: raw.pinnedByUserId ?? null,
    envelopes
  };
}

function toMessageView(message) {
  return {
    id: message.id,
    channelId: message.channelId,
    fromUserId: message.fromUserId,
    senderEcdhPublicKey: message.senderEcdhPublicKey,
    sentAt: message.sentAt,
    editedAt: message.editedAt,
    deletedAt: message.deletedAt,
    deletedByUserId: message.deletedByUserId,
    pinnedAt: message.pinnedAt,
    pinnedByUserId: message.pinnedByUserId,
    envelopes: message.envelopes.map((envelope) => ({ ...envelope }))
  };
}

function toChannelView(channel) {
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    topic: channel.topic,
    slowModeSec: channel.slowModeSec,
    isPrivate: channel.isPrivate,
    allowedMemberIds: [...channel.allowedMemberIds],
    createdBy: channel.createdBy,
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
    archivedAt: channel.archivedAt
  };
}

export function createServerState(options = {}) {
  const persistenceOptions = options.persistence ?? {};
  const store = createSecureStore({
    enabled: persistenceOptions.enabled === true,
    dataDir: persistenceOptions.dataDir,
    filePath: persistenceOptions.filePath,
    keyFilePath: persistenceOptions.keyFilePath,
    secret: persistenceOptions.secret
  });

  const loadedSnapshot = store.enabled ? store.loadSnapshot() : null;

  const server = {
    id: loadedSnapshot?.server?.id ?? randomId('srv_'),
    name: loadedSnapshot?.server?.name ?? 'Roya Local Server',
    createdAt: loadedSnapshot?.server?.createdAt ?? nowIso()
  };

  const accountsById = new Map();
  const accountIdsByFingerprint = new Map();

  for (const rawAccount of loadedSnapshot?.accounts ?? []) {
    const account = normalizeAccount(rawAccount);
    accountsById.set(account.id, account);
    accountIdsByFingerprint.set(account.fingerprint, account.id);
  }

  const channelsById = new Map();
  for (const channel of DEFAULT_CHANNELS) {
    const normalized = normalizeChannel(channel);
    channelsById.set(normalized.id, normalized);
  }

  for (const rawChannel of loadedSnapshot?.channels ?? []) {
    const normalized = normalizeChannel(rawChannel);
    channelsById.set(normalized.id, normalized);
  }

  const messagesByChannelId = new Map();
  for (const channel of channelsById.values()) {
    if (channel.type === 'text') {
      messagesByChannelId.set(channel.id, []);
    }
  }

  const loadedMessagesByChannel = loadedSnapshot?.messagesByChannel ?? {};
  for (const [channelId, rawMessages] of Object.entries(loadedMessagesByChannel)) {
    const channel = channelsById.get(channelId);
    if (!channel || channel.type !== 'text') {
      continue;
    }

    const cleanMessages = Array.isArray(rawMessages)
      ? rawMessages
          .map((rawMessage) => normalizeMessage(rawMessage, channelId))
          .slice(-MAX_MESSAGES_PER_TEXT_CHANNEL)
      : [];

    messagesByChannelId.set(channelId, cleanMessages);
  }

  const certificates = Array.isArray(loadedSnapshot?.certificates)
    ? loadedSnapshot.certificates
        .filter(
          (certificate) =>
            certificate &&
            typeof certificate.id === 'string' &&
            typeof certificate.fromUserId === 'string' &&
            typeof certificate.targetUserId === 'string' &&
            typeof certificate.signature === 'string'
        )
        .slice(-MAX_CERTIFICATES)
    : [];

  let ownerAccountId =
    typeof loadedSnapshot?.server?.ownerAccountId === 'string' ? loadedSnapshot.server.ownerAccountId : null;
  let channelSeq = clamp(loadedSnapshot?.server?.channelSeq, 1, 10_000_000, 1);

  const sessionsById = new Map();
  const sessionIdByAccountId = new Map();
  const queuesBySessionId = new Map();
  const pollWaitersBySessionId = new Map();

  let persistTimer = null;
  let persistDirty = false;

  const cleanupInterval = setInterval(cleanupInactiveSessions, CLEANUP_INTERVAL_MS);
  cleanupInterval.unref?.();

  if (ownerAccountId && !accountsById.has(ownerAccountId)) {
    ownerAccountId = null;
  }

  if (!ownerAccountId) {
    const firstAccount = Array.from(accountsById.values())[0];
    if (firstAccount) {
      firstAccount.role = 'owner';
      ownerAccountId = firstAccount.id;
    }
  }

  function isOwner(account) {
    return Boolean(account && account.id === ownerAccountId);
  }

  function isModerator(account) {
    return Boolean(account && (account.role === 'moderator' || account.id === ownerAccountId));
  }

  function isChannelArchived(channel) {
    return Boolean(channel?.archivedAt);
  }

  function canAccessChannel(account, channel) {
    if (!account || !channel || isChannelArchived(channel)) {
      return false;
    }

    if (!channel.isPrivate) {
      return true;
    }

    if (isModerator(account) || channel.createdBy === account.id) {
      return true;
    }

    return channel.allowedMemberIds.includes(account.id);
  }

  function canManageChannel(account, channel) {
    if (!account || !channel) {
      return false;
    }

    return isModerator(account) || channel.createdBy === account.id;
  }

  function listPublicChannels() {
    return Array.from(channelsById.values())
      .filter((channel) => !isChannelArchived(channel) && !channel.isPrivate)
      .sort(channelOrder)
      .map(toChannelView);
  }

  function channelOrder(left, right) {
    if (left.type !== right.type) {
      return left.type === 'text' ? -1 : 1;
    }

    const leftTime = Date.parse(left.createdAt) || 0;
    const rightTime = Date.parse(right.createdAt) || 0;
    if (leftTime !== rightTime) {
      return leftTime - rightTime;
    }

    return left.name.localeCompare(right.name, 'en');
  }

  function accountDirectoryView(account) {
    return {
      id: account.id,
      displayName: account.displayName,
      role: account.role,
      profile: { ...account.profile },
      signingPublicKey: account.signingPublicKey,
      ecdhPublicKey: account.ecdhPublicKey,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      lastSeenAt: account.lastSeenAt
    };
  }

  function hasSharedAccessibleChannel(viewerAccount, targetAccount) {
    if (!viewerAccount || !targetAccount) {
      return false;
    }

    if (viewerAccount.id === targetAccount.id || isModerator(viewerAccount)) {
      return true;
    }

    for (const channel of channelsById.values()) {
      if (canAccessChannel(viewerAccount, channel) && canAccessChannel(targetAccount, channel)) {
        return true;
      }
    }

    return false;
  }

  function listDirectoryForAccount(account) {
    return Array.from(accountsById.values())
      .filter((entry) => hasSharedAccessibleChannel(account, entry))
      .map(accountDirectoryView)
      .sort((left, right) => left.displayName.localeCompare(right.displayName, 'fr'));
  }

  function sessionMemberView(session) {
    const account = accountsById.get(session.accountId);
    if (!account) {
      return null;
    }

    return {
      id: account.id,
      displayName: account.displayName,
      joinedAt: session.joinedAt,
      signingPublicKey: account.signingPublicKey,
      ecdhPublicKey: account.ecdhPublicKey,
      role: account.role,
      profile: { ...account.profile },
      activeVoiceChannelId: session.activeVoiceChannelId,
      activeTextChannelId: session.activeTextChannelId,
      lastSeenAt: session.lastSeenAt
    };
  }

  function listMembers() {
    return Array.from(sessionsById.values())
      .map(sessionMemberView)
      .filter(Boolean)
      .sort((left, right) => left.displayName.localeCompare(right.displayName, 'fr'));
  }

  function listChannelsForAccount(account) {
    return Array.from(channelsById.values())
      .filter((channel) => canAccessChannel(account, channel))
      .sort(channelOrder)
      .map(toChannelView);
  }

  function getTextHistoryForAccount(account) {
    const history = {};

    for (const [channelId, messages] of messagesByChannelId.entries()) {
      const channel = channelsById.get(channelId);
      if (!channel || !canAccessChannel(account, channel)) {
        continue;
      }

      history[channelId] = messages.slice(-140).map(toMessageView);
    }

    return history;
  }

  function createPrivateSnapshot(session) {
    const account = accountsById.get(session.accountId);
    if (!account) {
      return null;
    }

    return {
      server: {
        id: server.id,
        name: server.name,
        createdAt: server.createdAt
      },
      self: sessionMemberView(session),
      channels: listChannelsForAccount(account),
      members: listMembers(),
      certificates: [...certificates],
      history: getTextHistoryForAccount(account),
      directory: listDirectoryForAccount(account)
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
    const { exceptSessionId, filterSession } = options;

    for (const [sessionId, session] of sessionsById.entries()) {
      if (exceptSessionId && sessionId === exceptSessionId) {
        continue;
      }

      if (typeof filterSession === 'function' && !filterSession(session)) {
        continue;
      }

      queueEvent(sessionId, event);
    }
  }

  function queueChannelsSync(session) {
    const account = accountsById.get(session.accountId);
    if (!account) {
      return;
    }

    queueEvent(session.sessionId, {
      type: 'channels_sync',
      payload: {
        channels: listChannelsForAccount(account),
        history: getTextHistoryForAccount(account),
        activeTextChannelId: session.activeTextChannelId,
        activeVoiceChannelId: session.activeVoiceChannelId,
        directory: listDirectoryForAccount(account)
      }
    });
  }

  function queueChannelsSyncForAll() {
    for (const session of sessionsById.values()) {
      queueChannelsSync(session);
    }
  }

  function getSessionFromSessionId(sessionId) {
    if (!sessionId) {
      return null;
    }
    return sessionsById.get(sessionId) ?? null;
  }

  function touchSession(session) {
    session.lastSeenAt = nowIso();
    session.lastSeenEpoch = Date.now();

    const account = accountsById.get(session.accountId);
    if (account) {
      account.lastSeenAt = session.lastSeenAt;
    }
  }

  function findMessage(channelId, messageId) {
    const channelMessages = messagesByChannelId.get(channelId);
    if (!channelMessages) {
      return { channelMessages: [], message: null, index: -1 };
    }

    const index = channelMessages.findIndex((message) => message.id === messageId);
    return {
      channelMessages,
      message: index >= 0 ? channelMessages[index] : null,
      index
    };
  }

  function firstAccessibleTextChannel(account) {
    return Array.from(channelsById.values())
      .filter((channel) => channel.type === 'text' && canAccessChannel(account, channel))
      .sort(channelOrder)[0];
  }

  function firstAccessibleVoiceChannel(account) {
    return Array.from(channelsById.values())
      .filter((channel) => channel.type === 'voice' && canAccessChannel(account, channel))
      .sort(channelOrder)[0];
  }

  function ensureSessionChannelAccess(session) {
    const account = accountsById.get(session.accountId);
    if (!account) {
      return;
    }

    const activeText = channelsById.get(session.activeTextChannelId);
    if (!activeText || activeText.type !== 'text' || !canAccessChannel(account, activeText)) {
      session.activeTextChannelId = firstAccessibleTextChannel(account)?.id ?? null;
      account.preferences.lastTextChannelId = session.activeTextChannelId;
      queueEvent(session.sessionId, {
        type: 'active_text_channel_forced',
        payload: {
          channelId: session.activeTextChannelId
        }
      });
    }

    const activeVoice = channelsById.get(session.activeVoiceChannelId);
    if (session.activeVoiceChannelId && (!activeVoice || activeVoice.type !== 'voice' || !canAccessChannel(account, activeVoice))) {
      session.activeVoiceChannelId = null;
      account.preferences.lastVoiceChannelId = null;

      broadcastEvent({
        type: 'voice_state_updated',
        payload: {
          userId: account.id,
          channelId: null,
          updatedAt: nowIso()
        }
      });
    }
  }

  function removeSession(sessionId, reason = 'disconnect') {
    const session = sessionsById.get(sessionId);
    if (!session) {
      return;
    }

    sessionsById.delete(sessionId);
    if (sessionIdByAccountId.get(session.accountId) === sessionId) {
      sessionIdByAccountId.delete(session.accountId);
    }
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
        memberId: session.accountId,
        reason,
        leftAt: nowIso()
      }
    });

    broadcastEvent({
      type: 'voice_state_updated',
      payload: {
        userId: session.accountId,
        channelId: null,
        updatedAt: nowIso()
      }
    });
  }

  function cleanupInactiveSessions() {
    const threshold = Date.now() - INACTIVITY_TIMEOUT_MS;
    for (const [sessionId, session] of sessionsById.entries()) {
      if (session.lastSeenEpoch < threshold) {
        removeSession(sessionId, 'inactive_timeout');
      }
    }
  }

  function parseAllowedMembers(input, fallback = []) {
    const ids = uniqueArray(input, MAX_ALLOWED_MEMBERS_PER_PRIVATE_CHANNEL);
    const existing = ids.filter((accountId) => accountsById.has(accountId));
    return existing.length > 0 ? existing : [...fallback];
  }

  function parseEnvelopes(envelopesInput, channel) {
    const raw = Array.isArray(envelopesInput) ? envelopesInput : [];
    const clean = [];

    for (const envelope of raw) {
      if (
        !envelope ||
        typeof envelope.toUserId !== 'string' ||
        typeof envelope.iv !== 'string' ||
        typeof envelope.ciphertext !== 'string'
      ) {
        continue;
      }

      if (envelope.iv.length > 128 || envelope.ciphertext.length > 16_000) {
        continue;
      }

      const targetAccount = accountsById.get(envelope.toUserId);
      if (!targetAccount || !canAccessChannel(targetAccount, channel)) {
        continue;
      }

      clean.push({
        toUserId: envelope.toUserId,
        iv: envelope.iv,
        ciphertext: envelope.ciphertext
      });

      if (clean.length >= MAX_ENVELOPES_PER_MESSAGE) {
        break;
      }
    }

    return clean;
  }

  function applyChannelPatch(actorAccount, channel, patch) {
    if (!patch || typeof patch !== 'object') {
      throw new Error('channel_patch_invalid');
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
      const name = sanitizeChannelName(patch.name);
      if (!name) {
        throw new Error('channel_name_invalid');
      }
      channel.name = name;
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'topic')) {
      channel.topic = sanitizeTopic(patch.topic);
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'slowModeSec')) {
      channel.slowModeSec = clamp(patch.slowModeSec, 0, 120, channel.slowModeSec);
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'isPrivate')) {
      channel.isPrivate = Boolean(patch.isPrivate);
      if (!channel.isPrivate) {
        channel.allowedMemberIds = [];
      }
    }

    if (channel.isPrivate && Object.prototype.hasOwnProperty.call(patch, 'allowedMemberIds')) {
      channel.allowedMemberIds = parseAllowedMembers(patch.allowedMemberIds, channel.allowedMemberIds);
    }

    if (channel.isPrivate) {
      channel.allowedMemberIds = uniqueArray(
        [...channel.allowedMemberIds, actorAccount.id, ownerAccountId, channel.createdBy].filter(Boolean),
        MAX_ALLOWED_MEMBERS_PER_PRIVATE_CHANNEL
      );
    }

    channel.updatedAt = nowIso();
  }

  function buildPersistedSnapshot() {
    const messagesByChannel = {};
    for (const [channelId, messages] of messagesByChannelId.entries()) {
      messagesByChannel[channelId] = messages.map(toMessageView);
    }

    return {
      version: 2,
      server: {
        id: server.id,
        name: server.name,
        createdAt: server.createdAt,
        ownerAccountId,
        channelSeq
      },
      accounts: Array.from(accountsById.values()),
      channels: Array.from(channelsById.values()),
      messagesByChannel,
      certificates: [...certificates]
    };
  }

  function flushPersistence() {
    if (!store.enabled || !persistDirty) {
      return;
    }

    persistDirty = false;

    try {
      store.saveSnapshot(buildPersistedSnapshot());
    } catch {
      persistDirty = true;
    }
  }

  function schedulePersistence() {
    if (!store.enabled) {
      return;
    }

    persistDirty = true;
    if (persistTimer) {
      return;
    }

    persistTimer = setTimeout(() => {
      persistTimer = null;
      flushPersistence();
    }, PERSIST_DEBOUNCE_MS);

    persistTimer.unref?.();
  }

  function forceSyncStateForAll() {
    for (const session of sessionsById.values()) {
      ensureSessionChannelAccess(session);
    }
    queueChannelsSyncForAll();
  }

  function registerUser(payload) {
    const displayName = sanitizeProfileText(payload?.displayName, 32);
    if (!displayName || displayName.length < 2) {
      throw new Error('display_name_invalid');
    }

    const signingPublicKey = payload?.signingPublicKey;
    const ecdhPublicKey = payload?.ecdhPublicKey;

    if (!signingPublicKey || typeof signingPublicKey !== 'object') {
      throw new Error('signing_public_key_invalid');
    }
    if (!ecdhPublicKey || typeof ecdhPublicKey !== 'object') {
      throw new Error('ecdh_public_key_invalid');
    }

    const fingerprint = fingerprintJwk(signingPublicKey);
    const existingAccountId = accountIdsByFingerprint.get(fingerprint);

    let account;

    if (existingAccountId) {
      account = accountsById.get(existingAccountId);
      if (!account) {
        throw new Error('account_state_invalid');
      }

      account.displayName = displayName;
      account.signingPublicKey = signingPublicKey;
      account.ecdhPublicKey = ecdhPublicKey;
      account.updatedAt = nowIso();
      account.lastSeenAt = account.updatedAt;

      if (payload?.profile && typeof payload.profile === 'object') {
        account.profile = sanitizeProfilePatch(account.profile, payload.profile);
      }

      const previousSessionId = sessionIdByAccountId.get(account.id);
      if (previousSessionId) {
        removeSession(previousSessionId, 'relogin');
      }
    } else {
      account = normalizeAccount({
        id: randomId('usr_'),
        fingerprint,
        displayName,
        signingPublicKey,
        ecdhPublicKey,
        role: ownerAccountId === null ? 'owner' : 'member',
        profile: buildProfile(payload?.profile),
        preferences: {
          lastTextChannelId: 'txt_general',
          lastVoiceChannelId: null
        },
        createdAt: nowIso(),
        updatedAt: nowIso(),
        lastSeenAt: nowIso()
      });

      if (ownerAccountId === null) {
        ownerAccountId = account.id;
        account.role = 'owner';
      }

      accountsById.set(account.id, account);
      accountIdsByFingerprint.set(fingerprint, account.id);
    }

    const sessionId = randomId('sess_');
    const session = {
      sessionId,
      accountId: account.id,
      joinedAt: nowIso(),
      activeTextChannelId: account.preferences.lastTextChannelId,
      activeVoiceChannelId: account.preferences.lastVoiceChannelId,
      lastSeenAt: nowIso(),
      lastSeenEpoch: Date.now(),
      lastMessageSentAtByChannelId: new Map()
    };

    sessionsById.set(sessionId, session);
    sessionIdByAccountId.set(account.id, sessionId);
    queuesBySessionId.set(sessionId, []);

    ensureSessionChannelAccess(session);

    broadcastEvent(
      {
        type: 'member_joined',
        payload: {
          member: sessionMemberView(session)
        }
      },
      { exceptSessionId: sessionId }
    );

    queueChannelsSyncForAll();
    schedulePersistence();

    return {
      sessionId,
      ...createPrivateSnapshot(session)
    };
  }

  async function poll(sessionId, timeoutMs) {
    const session = getSessionFromSessionId(sessionId);
    if (!session) {
      const error = new Error('unauthorized');
      error.code = 'unauthorized';
      throw error;
    }

    touchSession(session);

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
    const session = getSessionFromSessionId(sessionId);
    if (!session) {
      const error = new Error('unauthorized');
      error.code = 'unauthorized';
      throw error;
    }

    const account = accountsById.get(session.accountId);
    if (!account) {
      throw new Error('account_missing');
    }

    touchSession(session);

    const type = action?.type;
    const payload = action?.payload ?? {};

    switch (type) {
      case 'set_text_channel': {
        const channel = channelsById.get(payload.channelId);
        if (!channel || channel.type !== 'text' || !canAccessChannel(account, channel)) {
          throw new Error('channel_invalid');
        }

        session.activeTextChannelId = channel.id;
        account.preferences.lastTextChannelId = channel.id;
        schedulePersistence();

        return { activeTextChannelId: session.activeTextChannelId };
      }

      case 'send_chat': {
        const channel = channelsById.get(payload.channelId);
        if (!channel || channel.type !== 'text' || !canAccessChannel(account, channel)) {
          throw new Error('channel_invalid');
        }

        const envelopes = parseEnvelopes(payload.envelopes, channel);
        if (envelopes.length === 0) {
          throw new Error('message_envelopes_invalid');
        }

        const nowEpoch = Date.now();
        const lastSentEpoch = session.lastMessageSentAtByChannelId.get(channel.id) ?? 0;
        if (channel.slowModeSec > 0 && nowEpoch - lastSentEpoch < channel.slowModeSec * 1000) {
          throw new Error('slowmode_active');
        }

        const message = {
          id: randomId('msg_'),
          channelId: channel.id,
          fromUserId: account.id,
          senderEcdhPublicKey: account.ecdhPublicKey,
          sentAt: nowIso(),
          editedAt: null,
          deletedAt: null,
          deletedByUserId: null,
          pinnedAt: null,
          pinnedByUserId: null,
          envelopes
        };

        const channelMessages = messagesByChannelId.get(channel.id) ?? [];
        channelMessages.push(message);
        if (channelMessages.length > MAX_MESSAGES_PER_TEXT_CHANNEL) {
          channelMessages.splice(0, channelMessages.length - MAX_MESSAGES_PER_TEXT_CHANNEL);
        }
        messagesByChannelId.set(channel.id, channelMessages);

        session.lastMessageSentAtByChannelId.set(channel.id, nowEpoch);

        broadcastEvent(
          {
            type: 'chat_message',
            payload: toMessageView(message)
          },
          {
            filterSession: (targetSession) => {
              const targetAccount = accountsById.get(targetSession.accountId);
              if (!targetAccount || !canAccessChannel(targetAccount, channel)) {
                return false;
              }

              return message.envelopes.some((envelope) => envelope.toUserId === targetSession.accountId);
            }
          }
        );

        schedulePersistence();

        return { messageId: message.id };
      }

      case 'manage_message': {
        const channel = channelsById.get(payload.channelId);
        if (!channel || channel.type !== 'text' || !canAccessChannel(account, channel)) {
          throw new Error('channel_invalid');
        }

        const messageId = String(payload.messageId ?? '').trim();
        const operation = String(payload.operation ?? '').trim();

        if (!messageId) {
          throw new Error('message_id_invalid');
        }

        const { message } = findMessage(channel.id, messageId);
        if (!message) {
          throw new Error('message_missing');
        }

        if (operation === 'edit') {
          if (message.fromUserId !== account.id || message.deletedAt) {
            throw new Error('message_edit_forbidden');
          }

          const envelopes = parseEnvelopes(payload.envelopes, channel);
          if (envelopes.length === 0) {
            throw new Error('message_envelopes_invalid');
          }

          message.envelopes = envelopes;
          message.editedAt = nowIso();
        } else if (operation === 'delete') {
          const canDelete = message.fromUserId === account.id || isModerator(account);
          if (!canDelete || message.deletedAt) {
            throw new Error('message_delete_forbidden');
          }

          message.deletedAt = nowIso();
          message.deletedByUserId = account.id;
          message.editedAt = message.deletedAt;
          message.envelopes = [];
        } else if (operation === 'pin') {
          if (!isModerator(account)) {
            throw new Error('message_pin_forbidden');
          }
          message.pinnedAt = nowIso();
          message.pinnedByUserId = account.id;
        } else if (operation === 'unpin') {
          if (!isModerator(account)) {
            throw new Error('message_pin_forbidden');
          }
          message.pinnedAt = null;
          message.pinnedByUserId = null;
        } else {
          throw new Error('message_operation_invalid');
        }

        broadcastEvent(
          {
            type: 'message_updated',
            payload: {
              channelId: channel.id,
              message: toMessageView(message),
              operation,
              actorUserId: account.id,
              updatedAt: nowIso()
            }
          },
          {
            filterSession: (targetSession) => {
              const targetAccount = accountsById.get(targetSession.accountId);
              return Boolean(targetAccount && canAccessChannel(targetAccount, channel));
            }
          }
        );

        schedulePersistence();

        return { messageId: message.id, operation };
      }

      case 'send_reaction': {
        const channel = channelsById.get(payload.channelId);
        const emoji = String(payload.emoji ?? '').trim().slice(0, 8);
        const messageId = payload.messageId ? String(payload.messageId).trim() : null;

        if (!channel || channel.type !== 'text' || !canAccessChannel(account, channel)) {
          throw new Error('channel_invalid');
        }
        if (!emoji) {
          throw new Error('emoji_invalid');
        }
        if (messageId && !findMessage(channel.id, messageId).message) {
          throw new Error('message_missing');
        }

        broadcastEvent(
          {
            type: 'reaction',
            payload: {
              id: randomId('rxn_'),
              channelId: channel.id,
              messageId,
              emoji,
              fromUserId: account.id,
              createdAt: nowIso()
            }
          },
          {
            filterSession: (targetSession) => {
              const targetAccount = accountsById.get(targetSession.accountId);
              return Boolean(targetAccount && canAccessChannel(targetAccount, channel));
            }
          }
        );

        return { ok: true };
      }

      case 'join_voice': {
        const channel = channelsById.get(payload.channelId);
        if (!channel || channel.type !== 'voice' || !canAccessChannel(account, channel)) {
          throw new Error('channel_invalid');
        }

        session.activeVoiceChannelId = channel.id;
        account.preferences.lastVoiceChannelId = channel.id;

        broadcastEvent({
          type: 'voice_state_updated',
          payload: {
            userId: account.id,
            channelId: channel.id,
            updatedAt: nowIso()
          }
        });

        schedulePersistence();

        return { activeVoiceChannelId: channel.id };
      }

      case 'leave_voice': {
        session.activeVoiceChannelId = null;
        account.preferences.lastVoiceChannelId = null;

        broadcastEvent({
          type: 'voice_state_updated',
          payload: {
            userId: account.id,
            channelId: null,
            updatedAt: nowIso()
          }
        });

        schedulePersistence();

        return { activeVoiceChannelId: null };
      }

      case 'signal': {
        const targetSessionId = sessionIdByAccountId.get(payload.toUserId);
        const targetSession = targetSessionId ? sessionsById.get(targetSessionId) : null;
        if (!targetSession) {
          throw new Error('signal_target_missing');
        }

        if (
          !session.activeVoiceChannelId ||
          !targetSession.activeVoiceChannelId ||
          session.activeVoiceChannelId !== targetSession.activeVoiceChannelId
        ) {
          throw new Error('signal_not_allowed');
        }

        queueEvent(targetSession.sessionId, {
          type: 'signal',
          payload: {
            fromUserId: account.id,
            data: payload.data,
            sentAt: nowIso()
          }
        });

        return { sent: true };
      }

      case 'certify_member': {
        const targetUserId = String(payload.targetUserId ?? '').trim();
        const signature = String(payload.signature ?? '').trim();

        if (!accountsById.has(targetUserId) || targetUserId === account.id) {
          throw new Error('certification_target_invalid');
        }
        if (!signature || signature.length > 4096) {
          throw new Error('certification_signature_invalid');
        }

        const certificate = {
          id: randomId('cert_'),
          fromUserId: account.id,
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

        schedulePersistence();

        return { certificateId: certificate.id };
      }

      case 'create_channel': {
        if (!isModerator(account)) {
          throw new Error('channel_manage_forbidden');
        }

        const typeValue = payload.type === 'voice' ? 'voice' : 'text';
        const name = sanitizeChannelName(payload.name);
        if (!name) {
          throw new Error('channel_name_invalid');
        }

        const channelId = `${typeValue === 'text' ? 'txt' : 'voc'}_${channelSeq++}`;
        const channel = normalizeChannel(
          {
            id: channelId,
            name,
            type: typeValue,
            topic: payload.topic,
            slowModeSec: payload.slowModeSec,
            isPrivate: Boolean(payload.isPrivate),
            allowedMemberIds: []
          },
          account.id
        );

        if (channel.isPrivate) {
          channel.allowedMemberIds = uniqueArray(
            [...parseAllowedMembers(payload.allowedMemberIds), account.id, ownerAccountId],
            MAX_ALLOWED_MEMBERS_PER_PRIVATE_CHANNEL
          );
        }

        channelsById.set(channel.id, channel);
        if (channel.type === 'text') {
          messagesByChannelId.set(channel.id, []);
        }

        broadcastEvent(
          {
            type: 'channel_created',
            payload: {
              channel: toChannelView(channel)
            }
          },
          {
            filterSession: (targetSession) => {
              const targetAccount = accountsById.get(targetSession.accountId);
              return Boolean(targetAccount && canAccessChannel(targetAccount, channel));
            }
          }
        );

        forceSyncStateForAll();
        schedulePersistence();

        return { channel: toChannelView(channel) };
      }

      case 'update_channel': {
        const channel = channelsById.get(payload.channelId);
        if (!channel || isChannelArchived(channel)) {
          throw new Error('channel_invalid');
        }

        if (!canManageChannel(account, channel)) {
          throw new Error('channel_manage_forbidden');
        }

        applyChannelPatch(account, channel, payload.patch);

        broadcastEvent(
          {
            type: 'channel_updated',
            payload: {
              channel: toChannelView(channel)
            }
          },
          {
            filterSession: (targetSession) => {
              const targetAccount = accountsById.get(targetSession.accountId);
              return Boolean(targetAccount && canAccessChannel(targetAccount, channel));
            }
          }
        );

        forceSyncStateForAll();
        schedulePersistence();

        return { channel: toChannelView(channel) };
      }

      case 'archive_channel': {
        const channel = channelsById.get(payload.channelId);
        if (!channel || isChannelArchived(channel)) {
          throw new Error('channel_invalid');
        }

        if (!canManageChannel(account, channel)) {
          throw new Error('channel_manage_forbidden');
        }

        const activeSameType = Array.from(channelsById.values()).filter(
          (item) => item.type === channel.type && !isChannelArchived(item)
        );
        if (activeSameType.length <= 1) {
          throw new Error('channel_minimum_required');
        }

        channel.archivedAt = nowIso();
        channel.updatedAt = channel.archivedAt;

        for (const liveSession of sessionsById.values()) {
          if (liveSession.activeVoiceChannelId === channel.id) {
            liveSession.activeVoiceChannelId = null;
            const liveAccount = accountsById.get(liveSession.accountId);
            if (liveAccount) {
              liveAccount.preferences.lastVoiceChannelId = null;
            }

            broadcastEvent({
              type: 'voice_state_updated',
              payload: {
                userId: liveSession.accountId,
                channelId: null,
                updatedAt: nowIso()
              }
            });
          }
        }

        if (channel.type === 'text') {
          messagesByChannelId.delete(channel.id);
        }

        broadcastEvent({
          type: 'channel_archived',
          payload: {
            channelId: channel.id,
            archivedAt: channel.archivedAt
          }
        });

        forceSyncStateForAll();
        schedulePersistence();

        return { channelId: channel.id, archivedAt: channel.archivedAt };
      }

      case 'update_profile': {
        if (payload?.patch && Object.prototype.hasOwnProperty.call(payload.patch, 'displayName')) {
          const displayName = sanitizeProfileText(payload.patch.displayName, 32);
          if (!displayName || displayName.length < 2) {
            throw new Error('display_name_invalid');
          }
          account.displayName = displayName;
        }

        account.profile = sanitizeProfilePatch(account.profile, payload.patch);
        account.updatedAt = nowIso();
        account.lastSeenAt = account.updatedAt;

        broadcastEvent({
          type: 'member_profile_updated',
          payload: {
            member: sessionMemberView(session)
          }
        });

        queueChannelsSyncForAll();
        schedulePersistence();

        return {
          profile: { ...account.profile },
          displayName: account.displayName
        };
      }

      case 'set_member_role': {
        if (!isOwner(account)) {
          throw new Error('role_manage_forbidden');
        }

        const targetAccount = accountsById.get(payload.targetUserId);
        const role = payload.role === 'moderator' ? 'moderator' : 'member';

        if (!targetAccount || targetAccount.id === ownerAccountId) {
          throw new Error('role_target_invalid');
        }

        targetAccount.role = role;
        targetAccount.updatedAt = nowIso();

        broadcastEvent({
          type: 'member_role_updated',
          payload: {
            memberId: targetAccount.id,
            role,
            updatedAt: nowIso()
          }
        });

        queueChannelsSyncForAll();
        schedulePersistence();

        return { memberId: targetAccount.id, role };
      }

      case 'heartbeat': {
        return { now: nowIso() };
      }

      default:
        throw new Error('action_unknown');
    }
  }

  function logout(sessionId) {
    removeSession(sessionId, 'logout');
    return { ok: true };
  }

  function getPublicServerInfo() {
    return {
      server: {
        id: server.id,
        name: server.name,
        activeMembers: sessionsById.size
      },
      channels: listPublicChannels()
    };
  }

  function dispose() {
    clearInterval(cleanupInterval);
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    flushPersistence();
  }

  return {
    registerUser,
    poll,
    handleAction,
    logout,
    getPublicServerInfo,
    flushPersistence,
    dispose
  };
}
