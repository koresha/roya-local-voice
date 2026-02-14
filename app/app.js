import {
  buildCertificationPayload,
  decryptFromEnvelope,
  encryptForRecipients,
  exportIdentity,
  generateIdentity,
  importIdentity,
  signCertificationPayload,
  verifyCertificationPayload
} from './crypto.js';

const QUICK_REACTIONS = ['👍', '🔥', '✨', '🎯', '😂', '❤️'];
const IDENTITY_STORAGE_KEY = 'roya_identity_v1';
const UPDATE_SEEN_TAG_STORAGE_KEY = 'roya_update_seen_tag_v1';
const UPDATE_POLL_INTERVAL_MS = 15 * 60 * 1000;

const state = {
  identity: null,
  sessionId: null,
  self: null,
  server: null,
  channels: [],
  members: new Map(),
  directory: new Map(),
  messagesByChannel: new Map(),
  certificates: [],
  validCertificateIds: new Set(),
  activeTextChannelId: null,
  selectedVoiceChannelId: null,
  activeVoiceChannelId: null,
  selectedManageChannelId: null,
  messageSearch: '',
  pollLoopRunning: false,
  pollBackoffMs: 700,
  peerConnections: new Map(),
  remoteMediaElements: new Map(),
  localAudioStream: null,
  localAudioTrack: null,
  localScreenStream: null,
  localScreenTrack: null,
  localPreviewTile: null,
  micMuted: false,
  deafened: false,
  connectionState: 'Hors ligne',
  controlCenterOpen: false,
  updateInfo: null,
  updatePollTimer: null
};

const dom = {
  loginOverlay: document.getElementById('loginOverlay'),
  loginForm: document.getElementById('loginForm'),
  loginButton: document.getElementById('loginButton'),
  displayNameInput: document.getElementById('displayNameInput'),

  appShell: document.getElementById('appShell'),
  serverMeta: document.getElementById('serverMeta'),
  connectionStateDot: document.getElementById('connectionStateDot'),

  inviteUrl: document.getElementById('inviteUrl'),
  copyInviteButton: document.getElementById('copyInviteButton'),

  textChannels: document.getElementById('textChannels'),
  voiceChannels: document.getElementById('voiceChannels'),

  createChannelForm: document.getElementById('createChannelForm'),
  newChannelName: document.getElementById('newChannelName'),
  newChannelType: document.getElementById('newChannelType'),
  newChannelTopic: document.getElementById('newChannelTopic'),
  newChannelSlowMode: document.getElementById('newChannelSlowMode'),
  newChannelPrivate: document.getElementById('newChannelPrivate'),
  newChannelAllowedMembers: document.getElementById('newChannelAllowedMembers'),

  channelHeaderName: document.getElementById('channelHeaderName'),
  channelHeaderMeta: document.getElementById('channelHeaderMeta'),
  openControlCenterButton: document.getElementById('openControlCenterButton'),
  closeControlCenterButton: document.getElementById('closeControlCenterButton'),
  controlCenterLayer: document.getElementById('controlCenterLayer'),
  controlCenterBackdrop: document.getElementById('controlCenterBackdrop'),
  controlCenterPanel: document.getElementById('controlCenterPanel'),
  checkUpdateButton: document.getElementById('checkUpdateButton'),
  updateStatusLine: document.getElementById('updateStatusLine'),
  updateMetaLine: document.getElementById('updateMetaLine'),
  updateReleaseLink: document.getElementById('updateReleaseLink'),

  joinVoiceButton: document.getElementById('joinVoiceButton'),
  leaveVoiceButton: document.getElementById('leaveVoiceButton'),
  toggleMuteButton: document.getElementById('toggleMuteButton'),
  toggleDeafenButton: document.getElementById('toggleDeafenButton'),
  shareScreenButton: document.getElementById('shareScreenButton'),

  quickReactions: document.getElementById('quickReactions'),
  messageSearchInput: document.getElementById('messageSearchInput'),
  messages: document.getElementById('messages'),
  chatForm: document.getElementById('chatForm'),
  chatInput: document.getElementById('chatInput'),

  channelSettingsForm: document.getElementById('channelSettingsForm'),
  channelSettingsTitle: document.getElementById('channelSettingsTitle'),
  settingChannelName: document.getElementById('settingChannelName'),
  settingChannelTopic: document.getElementById('settingChannelTopic'),
  settingChannelSlowMode: document.getElementById('settingChannelSlowMode'),
  settingChannelPrivate: document.getElementById('settingChannelPrivate'),
  settingAllowedMembers: document.getElementById('settingAllowedMembers'),
  saveChannelSettingsButton: document.getElementById('saveChannelSettingsButton'),
  archiveChannelButton: document.getElementById('archiveChannelButton'),

  profileForm: document.getElementById('profileForm'),
  profileStatus: document.getElementById('profileStatus'),
  profilePronouns: document.getElementById('profilePronouns'),
  profileBio: document.getElementById('profileBio'),
  profileAccentColor: document.getElementById('profileAccentColor'),
  profileAvatarGlyph: document.getElementById('profileAvatarGlyph'),

  membersList: document.getElementById('membersList'),
  streamsGrid: document.getElementById('streamsGrid'),
  toastStack: document.getElementById('toastStack')
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function showToast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  dom.toastStack.append(node);

  setTimeout(() => {
    node.remove();
  }, 2800);
}

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '--:--';
  }
}

function setConnectionState(label, online = false) {
  state.connectionState = label;
  dom.channelHeaderMeta.textContent = label;
  dom.connectionStateDot.classList.toggle('online', online);
}

function updateSettingsButtonState() {
  const hasUpdate = Boolean(state.updateInfo?.updateAvailable);
  dom.openControlCenterButton.classList.toggle('has-update', hasUpdate);
}

function renderUpdateInfo() {
  const info = state.updateInfo;
  if (!info) {
    dom.updateStatusLine.textContent = 'Vérification en cours...';
    dom.updateMetaLine.textContent = 'Version locale --';
    dom.updateReleaseLink.classList.add('hidden');
    dom.updateReleaseLink.removeAttribute('href');
    updateSettingsButtonState();
    return;
  }

  if (!info.enabled) {
    dom.updateStatusLine.textContent = 'Source de mise à jour non configurée';
    dom.updateMetaLine.textContent = `Version locale ${info.currentVersion}`;
    dom.updateReleaseLink.classList.add('hidden');
    dom.updateReleaseLink.removeAttribute('href');
    updateSettingsButtonState();
    return;
  }

  if (info.updateAvailable) {
    dom.updateStatusLine.textContent = `Nouvelle version ${info.latestVersion} disponible`;

    const parsedPublishedAt = info.publishedAt ? Date.parse(info.publishedAt) : Number.NaN;
    const published =
      Number.isFinite(parsedPublishedAt) && info.publishedAt
        ? ` · publiée ${new Date(info.publishedAt).toLocaleDateString('fr-FR')}`
        : '';
    dom.updateMetaLine.textContent = `Version locale ${info.currentVersion}${published}`;

    if (info.url) {
      dom.updateReleaseLink.href = info.url;
      dom.updateReleaseLink.classList.remove('hidden');
    } else {
      dom.updateReleaseLink.classList.add('hidden');
      dom.updateReleaseLink.removeAttribute('href');
    }

    const alreadyNotifiedTag = localStorage.getItem(UPDATE_SEEN_TAG_STORAGE_KEY);
    if (info.tag && info.tag !== alreadyNotifiedTag) {
      showToast(`Mise à jour ${info.tag} disponible`);
      localStorage.setItem(UPDATE_SEEN_TAG_STORAGE_KEY, info.tag);
    }

    updateSettingsButtonState();
    return;
  }

  if (info.error) {
    dom.updateStatusLine.textContent = 'Vérification impossible pour le moment';
    dom.updateMetaLine.textContent = `Version locale ${info.currentVersion}`;
    dom.updateReleaseLink.classList.add('hidden');
    dom.updateReleaseLink.removeAttribute('href');
    updateSettingsButtonState();
    return;
  }

  dom.updateStatusLine.textContent = 'Application à jour';
  dom.updateMetaLine.textContent = `Version locale ${info.currentVersion} · dernière ${info.latestVersion}`;
  dom.updateReleaseLink.classList.add('hidden');
  dom.updateReleaseLink.removeAttribute('href');
  updateSettingsButtonState();
}

async function refreshUpdateInfo(force = false, feedback = false) {
  try {
    const suffix = force ? '?force=1' : '';
    const payload = await apiFetch(`/api/update${suffix}`);
    state.updateInfo = payload.update ?? null;
    renderUpdateInfo();

    if (feedback) {
      if (state.updateInfo?.updateAvailable) {
        showToast(`Version ${state.updateInfo.latestVersion} détectée`);
      } else {
        showToast('Aucune mise à jour détectée');
      }
    }
  } catch {
    state.updateInfo = {
      enabled: true,
      currentVersion: state.updateInfo?.currentVersion ?? '0.0.0',
      latestVersion: state.updateInfo?.latestVersion ?? '0.0.0',
      updateAvailable: false,
      error: 'update_check_failed'
    };
    renderUpdateInfo();
    if (feedback) {
      showToast('Impossible de vérifier les mises à jour', 'error');
    }
  }
}

function startUpdatePolling() {
  if (state.updatePollTimer) {
    clearInterval(state.updatePollTimer);
  }

  state.updatePollTimer = setInterval(() => {
    refreshUpdateInfo(false, false).catch(() => {});
  }, UPDATE_POLL_INTERVAL_MS);
}

function setControlCenterOpen(open) {
  state.controlCenterOpen = Boolean(open);
  dom.controlCenterLayer.classList.toggle('open', state.controlCenterOpen);
  dom.controlCenterLayer.setAttribute('aria-hidden', String(!state.controlCenterOpen));
  dom.openControlCenterButton.setAttribute('aria-expanded', String(state.controlCenterOpen));
}

function toggleControlCenter() {
  setControlCenterOpen(!state.controlCenterOpen);
}

function upsertDirectoryMember(member) {
  if (!member || !member.id) {
    return;
  }
  state.directory.set(member.id, member);
}

function mergeDirectory(entries) {
  if (!Array.isArray(entries)) {
    return;
  }
  for (const entry of entries) {
    upsertDirectoryMember(entry);
  }
}

async function getOrCreateIdentity() {
  const persisted = localStorage.getItem(IDENTITY_STORAGE_KEY);
  if (persisted) {
    try {
      const parsed = JSON.parse(persisted);
      return await importIdentity(parsed);
    } catch {
      localStorage.removeItem(IDENTITY_STORAGE_KEY);
    }
  }

  const freshIdentity = await generateIdentity();
  const serialized = await exportIdentity(freshIdentity);
  localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(serialized));
  return freshIdentity;
}

function isOwner(member = state.self) {
  return member?.role === 'owner';
}

function isModerator(member = state.self) {
  return Boolean(member && (member.role === 'moderator' || member.role === 'owner'));
}

function getChannel(channelId) {
  return state.channels.find((channel) => channel.id === channelId) ?? null;
}

function getTextChannels() {
  return state.channels.filter((channel) => channel.type === 'text');
}

function getVoiceChannels() {
  return state.channels.filter((channel) => channel.type === 'voice');
}

function canViewChannel(member, channel) {
  if (!member || !channel || channel.archivedAt) {
    return false;
  }

  if (!channel.isPrivate) {
    return true;
  }

  if (member.role === 'owner' || member.role === 'moderator') {
    return true;
  }

  if (channel.createdBy === member.id) {
    return true;
  }

  return (channel.allowedMemberIds ?? []).includes(member.id);
}

function canManageChannel(channel) {
  if (!channel || !state.self) {
    return false;
  }

  return isModerator() || channel.createdBy === state.self.id;
}

function canDeleteMessage(message) {
  return message.fromUserId === state.self?.id || isModerator();
}

function canEditMessage(message) {
  return message.fromUserId === state.self?.id && !message.deletedAt;
}

function canPinMessages() {
  return isModerator();
}

function memberName(userId) {
  return state.members.get(userId)?.displayName ?? state.directory.get(userId)?.displayName ?? 'Inconnu';
}

function profileFor(userId) {
  return state.members.get(userId)?.profile ?? state.directory.get(userId)?.profile ?? null;
}

function parseMemberNamesToIds(input) {
  const tokens = String(input ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  if (tokens.length === 0) {
    return [];
  }

  const displayNameIndex = new Map();
  for (const member of state.directory.values()) {
    displayNameIndex.set(member.displayName.toLowerCase(), member.id);
  }

  const ids = new Set();
  for (const token of tokens) {
    if (token.startsWith('usr_') && state.directory.has(token)) {
      ids.add(token);
      continue;
    }

    const mapped = displayNameIndex.get(token.toLowerCase());
    if (mapped) {
      ids.add(mapped);
    }
  }

  return Array.from(ids);
}

function idsToMemberNames(ids = []) {
  return ids
    .map((id) => state.directory.get(id)?.displayName ?? id)
    .filter(Boolean)
    .join(', ');
}

function visibleMembersForChannel(channel) {
  return Array.from(state.directory.values()).filter((member) => canViewChannel(member, channel));
}

async function apiFetch(path, options = {}) {
  const { method = 'GET', body } = options;
  const headers = new Headers(options.headers ?? {});

  if (state.sessionId) {
    headers.set('x-session-id', state.sessionId);
  }

  if (body !== undefined) {
    headers.set('content-type', 'application/json');
  }

  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.error?.code ?? `http_${response.status}`);
  }

  return payload;
}

async function sendAction(type, payload = {}) {
  return apiFetch('/api/action', {
    method: 'POST',
    body: {
      type,
      payload
    }
  });
}

function ensureMessagesArray(channelId) {
  if (!state.messagesByChannel.has(channelId)) {
    state.messagesByChannel.set(channelId, []);
  }
  return state.messagesByChannel.get(channelId);
}

function upsertLocalMessage(localMessage) {
  const channelMessages = ensureMessagesArray(localMessage.channelId);
  const index = channelMessages.findIndex((message) => message.id === localMessage.id);
  if (index >= 0) {
    channelMessages[index] = localMessage;
  } else {
    channelMessages.push(localMessage);
  }

  channelMessages.sort((left, right) => {
    const leftTime = Date.parse(left.sentAt) || 0;
    const rightTime = Date.parse(right.sentAt) || 0;
    return leftTime - rightTime;
  });

  if (channelMessages.length > 500) {
    channelMessages.splice(0, channelMessages.length - 500);
  }
}

async function messagePayloadToLocal(messagePayload) {
  if (!messagePayload || !messagePayload.id) {
    return null;
  }

  let text = '[message non lisible]';

  if (messagePayload.deletedAt) {
    text = '[message supprimé]';
  } else {
    const envelope = (messagePayload.envelopes ?? []).find((item) => item.toUserId === state.self?.id);
    if (!envelope) {
      return null;
    }

    try {
      text = await decryptFromEnvelope(
        envelope,
        messagePayload.senderEcdhPublicKey,
        state.identity.ecdhPrivateKey
      );
    } catch {
      text = '[échec de déchiffrement]';
    }
  }

  return {
    id: messagePayload.id,
    channelId: messagePayload.channelId,
    fromUserId: messagePayload.fromUserId,
    sentAt: messagePayload.sentAt,
    editedAt: messagePayload.editedAt,
    deletedAt: messagePayload.deletedAt,
    deletedByUserId: messagePayload.deletedByUserId,
    pinnedAt: messagePayload.pinnedAt,
    pinnedByUserId: messagePayload.pinnedByUserId,
    text
  };
}

async function consumeServerMessage(messagePayload, render = true) {
  const localMessage = await messagePayloadToLocal(messagePayload);
  if (!localMessage) {
    return;
  }

  upsertLocalMessage(localMessage);

  if (render && localMessage.channelId === state.activeTextChannelId) {
    renderMessages();
  }
}

function removeUnknownChannelsFromMessageStore() {
  const channelIds = new Set(state.channels.map((channel) => channel.id));
  for (const key of state.messagesByChannel.keys()) {
    if (!channelIds.has(key)) {
      state.messagesByChannel.delete(key);
    }
  }
}

async function mergeHistory(history) {
  if (!history || typeof history !== 'object') {
    return;
  }

  for (const [channelId, messages] of Object.entries(history)) {
    ensureMessagesArray(channelId);
    for (const message of messages) {
      await consumeServerMessage(message, false);
    }
  }
}

function getTrustCountByUserId() {
  const trust = new Map();

  for (const certificate of state.certificates) {
    if (!state.validCertificateIds.has(certificate.id)) {
      continue;
    }
    trust.set(certificate.targetUserId, (trust.get(certificate.targetUserId) ?? 0) + 1);
  }

  return trust;
}

async function validateCertificate(certificate) {
  const certifier = state.directory.get(certificate.fromUserId);
  const target = state.directory.get(certificate.targetUserId);
  if (!certifier || !target) {
    return false;
  }

  try {
    const payload = await buildCertificationPayload(target.id, target.signingPublicKey);
    const valid = await verifyCertificationPayload(payload, certificate.signature, certifier.signingPublicKey);
    if (valid) {
      state.validCertificateIds.add(certificate.id);
    }
    return valid;
  } catch {
    return false;
  }
}

async function rebuildCertificatesValidation() {
  state.validCertificateIds.clear();
  for (const certificate of state.certificates) {
    await validateCertificate(certificate);
  }
}

function addSystemMessage(channelId, text) {
  const message = {
    id: `sys_${Date.now()}_${Math.random().toString(16).slice(2)}`,
    channelId,
    fromUserId: 'system',
    sentAt: new Date().toISOString(),
    text,
    system: true
  };

  upsertLocalMessage(message);
}

function renderQuickReactions() {
  dom.quickReactions.textContent = '';
  for (const emoji of QUICK_REACTIONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'reaction-btn';
    button.textContent = emoji;
    button.dataset.emoji = emoji;
    dom.quickReactions.append(button);
  }
}

function channelParticipantsCount(channelId) {
  return Array.from(state.members.values()).filter((member) => member.activeVoiceChannelId === channelId).length;
}

function createChannelItem(channel, isActive) {
  const item = document.createElement('li');
  item.className = `channel-item${isActive ? ' active' : ''}`;
  item.dataset.channelId = channel.id;

  const main = document.createElement('div');
  main.className = 'channel-main';

  const name = document.createElement('span');
  name.className = 'channel-name';
  const prefix = channel.type === 'text' ? '# ' : '🔊 ';
  name.textContent = `${prefix}${channel.name}`;

  const tags = document.createElement('div');
  tags.className = 'channel-tags';

  if (channel.isPrivate) {
    const tag = document.createElement('span');
    tag.className = 'tag private';
    tag.textContent = 'privé';
    tags.append(tag);
  }

  if (channel.type === 'text' && channel.slowModeSec > 0) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = `slow ${channel.slowModeSec}s`;
    tags.append(tag);
  }

  if (channel.type === 'voice') {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = `${channelParticipantsCount(channel.id)} en call`;
    tags.append(tag);
  }

  main.append(name, tags);

  const topic = document.createElement('span');
  topic.className = 'message-time';
  topic.textContent = channel.topic || 'Aucun topic';

  item.append(main, topic);
  return item;
}

function renderChannels() {
  dom.textChannels.textContent = '';
  dom.voiceChannels.textContent = '';

  for (const channel of getTextChannels()) {
    const isActive = channel.id === state.activeTextChannelId;
    dom.textChannels.append(createChannelItem(channel, isActive));
  }

  for (const channel of getVoiceChannels()) {
    const isActive =
      channel.id === state.selectedVoiceChannelId ||
      (state.activeVoiceChannelId !== null && channel.id === state.activeVoiceChannelId);
    dom.voiceChannels.append(createChannelItem(channel, isActive));
  }
}

function renderHeader() {
  const channel = getChannel(state.activeTextChannelId);
  if (!channel) {
    dom.channelHeaderName.textContent = 'Aucun salon texte';
    dom.channelHeaderMeta.textContent = state.connectionState;
    return;
  }

  dom.channelHeaderName.textContent = `# ${channel.name}`;

  const meta = [];
  meta.push(channel.topic || 'Aucun topic');
  if (channel.isPrivate) {
    meta.push('privé');
  }
  if (channel.slowModeSec > 0) {
    meta.push(`slow mode ${channel.slowModeSec}s`);
  }
  meta.push(state.connectionState);

  dom.channelHeaderMeta.textContent = meta.join(' · ');
}

function renderVoiceControls() {
  const selectedVoice = getChannel(state.selectedVoiceChannelId);
  const inVoice = Boolean(state.activeVoiceChannelId);

  dom.joinVoiceButton.disabled = !selectedVoice || (inVoice && selectedVoice.id === state.activeVoiceChannelId);
  dom.leaveVoiceButton.disabled = !inVoice;
  dom.toggleMuteButton.disabled = !inVoice;
  dom.toggleDeafenButton.disabled = !inVoice;
  dom.shareScreenButton.disabled = !inVoice;

  dom.joinVoiceButton.textContent = selectedVoice ? `Rejoindre ${selectedVoice.name}` : 'Rejoindre vocal';
  dom.toggleMuteButton.textContent = state.micMuted ? 'Réactiver micro' : 'Couper micro';
  dom.toggleDeafenButton.textContent = state.deafened ? 'Réactiver son call' : 'Couper son call';
  dom.shareScreenButton.textContent = state.localScreenTrack ? 'Stop écran' : 'Partager écran HD';
}

function renderProfileForm() {
  const profile = state.self?.profile;
  if (!profile) {
    return;
  }

  dom.profileStatus.value = profile.status ?? '';
  dom.profilePronouns.value = profile.pronouns ?? '';
  dom.profileBio.value = profile.bio ?? '';
  dom.profileAccentColor.value = profile.accentColor ?? '#6cc0ac';
  dom.profileAvatarGlyph.value = profile.avatarGlyph ?? '◉';
}

function setChannelSettingsDisabled(disabled) {
  dom.settingChannelName.disabled = disabled;
  dom.settingChannelTopic.disabled = disabled;
  dom.settingChannelSlowMode.disabled = disabled;
  dom.settingChannelPrivate.disabled = disabled;
  dom.settingAllowedMembers.disabled = disabled;
  dom.saveChannelSettingsButton.disabled = disabled;
  dom.archiveChannelButton.disabled = disabled;
}

function renderChannelSettings() {
  let channel = getChannel(state.selectedManageChannelId);

  if (!channel) {
    channel = getChannel(state.activeTextChannelId) ?? getChannel(state.selectedVoiceChannelId);
    state.selectedManageChannelId = channel?.id ?? null;
  }

  if (!channel) {
    dom.channelSettingsTitle.textContent = 'Paramètres salon';
    dom.settingChannelName.value = '';
    dom.settingChannelTopic.value = '';
    dom.settingChannelSlowMode.value = '';
    dom.settingChannelPrivate.checked = false;
    dom.settingAllowedMembers.value = '';
    setChannelSettingsDisabled(true);
    return;
  }

  dom.channelSettingsTitle.textContent = `Paramètres · ${channel.name}`;
  dom.settingChannelName.value = channel.name;
  dom.settingChannelTopic.value = channel.topic ?? '';
  dom.settingChannelSlowMode.value = channel.type === 'text' ? String(channel.slowModeSec ?? 0) : '';
  dom.settingChannelPrivate.checked = Boolean(channel.isPrivate);
  dom.settingAllowedMembers.value = idsToMemberNames(channel.allowedMemberIds ?? []);

  const editable = canManageChannel(channel);
  setChannelSettingsDisabled(!editable);

  dom.settingChannelSlowMode.disabled = !editable || channel.type !== 'text';
  dom.archiveChannelButton.disabled = !editable;
}

function renderMembers() {
  const trust = getTrustCountByUserId();
  dom.membersList.textContent = '';

  const sortedMembers = Array.from(state.members.values()).sort((left, right) =>
    left.displayName.localeCompare(right.displayName, 'fr')
  );

  for (const member of sortedMembers) {
    const item = document.createElement('li');
    item.className = 'member-item';

    const top = document.createElement('div');
    top.className = 'member-top';

    const left = document.createElement('div');

    const name = document.createElement('div');
    name.className = 'member-name';
    name.textContent = member.displayName;

    const role = document.createElement('div');
    role.className = 'member-role';
    role.textContent = `${member.role} · certifs ${trust.get(member.id) ?? 0}`;

    left.append(name, role);

    const status = document.createElement('div');
    status.className = 'member-status';
    status.textContent = member.profile?.status ?? 'available';

    top.append(left, status);

    const sub = document.createElement('div');
    sub.className = 'member-status';
    const channel = member.activeVoiceChannelId ? getChannel(member.activeVoiceChannelId) : null;
    const pronouns = member.profile?.pronouns ? ` · ${member.profile.pronouns}` : '';
    sub.textContent = `${channel ? `en call: ${channel?.name ?? 'vocal'}` : 'hors call'}${pronouns}`;

    item.append(top, sub);

    const actions = document.createElement('div');
    actions.className = 'member-actions';

    if (member.id !== state.self?.id) {
      const certify = document.createElement('button');
      certify.type = 'button';
      certify.textContent = 'Certifier';
      certify.dataset.action = 'certify';
      certify.dataset.memberId = member.id;
      actions.append(certify);

      if (isOwner() && member.role !== 'owner') {
        const nextRole = member.role === 'moderator' ? 'member' : 'moderator';
        const roleBtn = document.createElement('button');
        roleBtn.type = 'button';
        roleBtn.textContent = nextRole === 'moderator' ? 'Passer mod' : 'Retirer mod';
        roleBtn.dataset.action = 'toggle-role';
        roleBtn.dataset.memberId = member.id;
        roleBtn.dataset.nextRole = nextRole;
        actions.append(roleBtn);
      }
    }

    if (actions.childElementCount > 0) {
      item.append(actions);
    }

    dom.membersList.append(item);
  }
}

function renderMessages() {
  const channel = getChannel(state.activeTextChannelId);
  dom.messages.textContent = '';

  if (!channel) {
    const placeholder = document.createElement('div');
    placeholder.className = 'message system';
    placeholder.textContent = 'Aucun salon texte accessible.';
    dom.messages.append(placeholder);
    dom.chatInput.disabled = true;
    return;
  }

  dom.chatInput.disabled = false;

  const allMessages = ensureMessagesArray(channel.id);
  const needle = state.messageSearch.trim().toLowerCase();

  const filtered = allMessages
    .filter((message) => {
      if (!needle || message.system) {
        return true;
      }
      return message.text.toLowerCase().includes(needle) || memberName(message.fromUserId).toLowerCase().includes(needle);
    })
    .sort((left, right) => {
      if (left.pinnedAt && !right.pinnedAt) {
        return -1;
      }
      if (!left.pinnedAt && right.pinnedAt) {
        return 1;
      }
      return (Date.parse(left.sentAt) || 0) - (Date.parse(right.sentAt) || 0);
    });

  if (filtered.length === 0) {
    const placeholder = document.createElement('div');
    placeholder.className = 'message system';
    placeholder.textContent = needle
      ? 'Aucun résultat pour cette recherche.'
      : 'Aucun message pour le moment.';
    dom.messages.append(placeholder);
    return;
  }

  for (const message of filtered) {
    const node = document.createElement('article');
    node.className = `message${message.deletedAt ? ' deleted' : ''}${message.system ? ' system' : ''}`;
    node.dataset.messageId = message.id;

    if (!message.system) {
      const header = document.createElement('div');
      header.className = 'message-header';

      const author = document.createElement('div');
      author.className = 'message-author';

      const profile = profileFor(message.fromUserId);

      const avatar = document.createElement('span');
      avatar.className = 'avatar-dot';
      avatar.style.background = profile?.accentColor ?? '#6cc0ac';
      avatar.textContent = profile?.avatarGlyph ?? '◉';

      const authorName = document.createElement('span');
      authorName.className = 'author-name';
      authorName.textContent = memberName(message.fromUserId);

      author.append(avatar, authorName);

      const time = document.createElement('span');
      time.className = 'message-time';
      time.textContent = formatTime(message.sentAt);

      header.append(author, time);
      node.append(header);
    }

    const content = document.createElement('div');
    content.className = 'message-content';
    content.textContent = message.text;
    node.append(content);

    if (!message.system) {
      const meta = document.createElement('div');
      meta.className = 'message-meta';

      if (message.editedAt) {
        const edited = document.createElement('span');
        edited.className = 'tag';
        edited.textContent = 'édité';
        meta.append(edited);
      }

      if (message.pinnedAt) {
        const pinned = document.createElement('span');
        pinned.className = 'tag';
        pinned.textContent = 'épinglé';
        meta.append(pinned);
      }

      if (message.deletedAt) {
        const removed = document.createElement('span');
        removed.className = 'tag';
        removed.textContent = 'supprimé';
        meta.append(removed);
      }

      if (meta.childElementCount > 0) {
        node.append(meta);
      }

      const actions = document.createElement('div');
      actions.className = 'message-actions';

      const react = document.createElement('button');
      react.type = 'button';
      react.textContent = '👍';
      react.dataset.action = 'react';
      react.dataset.messageId = message.id;
      actions.append(react);

      if (canEditMessage(message)) {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.textContent = 'Éditer';
        edit.dataset.action = 'edit';
        edit.dataset.messageId = message.id;
        actions.append(edit);
      }

      if (canDeleteMessage(message) && !message.deletedAt) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Supprimer';
        remove.dataset.action = 'delete';
        remove.dataset.messageId = message.id;
        actions.append(remove);
      }

      if (canPinMessages()) {
        const togglePin = document.createElement('button');
        togglePin.type = 'button';
        togglePin.textContent = message.pinnedAt ? 'Désépingler' : 'Épingler';
        togglePin.dataset.action = message.pinnedAt ? 'unpin' : 'pin';
        togglePin.dataset.messageId = message.id;
        actions.append(togglePin);
      }

      node.append(actions);
    }

    dom.messages.append(node);
  }

  dom.messages.scrollTop = dom.messages.scrollHeight;
}

function renderAll() {
  dom.serverMeta.textContent = `${state.server?.name ?? 'Roya'} · ${state.members.size} en ligne · ${state.directory.size} connus`;
  dom.inviteUrl.textContent = window.location.origin;

  renderChannels();
  renderHeader();
  renderVoiceControls();
  renderChannelSettings();
  renderMembers();
  renderMessages();
}

async function applyChannelsAndHistory(channels, history, activeTextChannelId, activeVoiceChannelId, directory) {
  if (Array.isArray(channels)) {
    state.channels = channels.filter((channel) => !channel.archivedAt);
  }
  if (Array.isArray(directory)) {
    state.directory = new Map(directory.map((entry) => [entry.id, entry]));
    for (const member of state.members.values()) {
      upsertDirectoryMember(member);
    }
  }

  removeUnknownChannelsFromMessageStore();
  for (const channel of state.channels) {
    ensureMessagesArray(channel.id);
  }

  await mergeHistory(history);

  if (typeof activeTextChannelId === 'string') {
    state.activeTextChannelId = activeTextChannelId;
  }

  if (!getChannel(state.activeTextChannelId) || getChannel(state.activeTextChannelId)?.type !== 'text') {
    state.activeTextChannelId = getTextChannels()[0]?.id ?? null;
  }

  if (typeof activeVoiceChannelId === 'string' || activeVoiceChannelId === null) {
    state.activeVoiceChannelId = activeVoiceChannelId;
  }

  if (!getChannel(state.selectedVoiceChannelId) || getChannel(state.selectedVoiceChannelId)?.type !== 'voice') {
    state.selectedVoiceChannelId = state.activeVoiceChannelId ?? getVoiceChannels()[0]?.id ?? null;
  }

  if (!getChannel(state.selectedManageChannelId)) {
    state.selectedManageChannelId = state.activeTextChannelId ?? state.selectedVoiceChannelId;
  }
}

async function handleChannelClick(channelId, type) {
  if (type === 'text') {
    if (channelId === state.activeTextChannelId) {
      state.selectedManageChannelId = channelId;
      renderChannelSettings();
      return;
    }

    state.activeTextChannelId = channelId;
    state.selectedManageChannelId = channelId;
    renderChannels();
    renderHeader();
    renderMessages();
    renderChannelSettings();

    try {
      await sendAction('set_text_channel', { channelId });
    } catch {
      showToast('Impossible de changer de salon texte', 'error');
    }

    return;
  }

  state.selectedVoiceChannelId = channelId;
  state.selectedManageChannelId = channelId;
  renderChannels();
  renderVoiceControls();
  renderChannelSettings();
}

async function sendChat() {
  const channel = getChannel(state.activeTextChannelId);
  const text = dom.chatInput.value.trim();

  if (!channel || !text) {
    return;
  }

  try {
    const recipients = visibleMembersForChannel(channel);
    const envelopes = await encryptForRecipients(text, recipients, state.identity.ecdhPrivateKey);

    await sendAction('send_chat', {
      channelId: channel.id,
      envelopes
    });

    dom.chatInput.value = '';
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'slowmode_active') {
      showToast('Slow mode actif sur ce salon', 'error');
    } else {
      showToast('Échec d’envoi du message', 'error');
    }
  }
}

async function updateMessage(messageId, operation, replacementText = null) {
  const channel = getChannel(state.activeTextChannelId);
  if (!channel) {
    return;
  }

  try {
    if (operation === 'edit') {
      const recipients = visibleMembersForChannel(channel);
      const envelopes = await encryptForRecipients(replacementText, recipients, state.identity.ecdhPrivateKey);

      await sendAction('manage_message', {
        channelId: channel.id,
        messageId,
        operation: 'edit',
        envelopes
      });

      return;
    }

    await sendAction('manage_message', {
      channelId: channel.id,
      messageId,
      operation
    });
  } catch {
    showToast('Action message refusée', 'error');
  }
}

async function sendReaction(emoji, messageId = null) {
  const channel = getChannel(state.activeTextChannelId);
  if (!channel) {
    return;
  }

  try {
    await sendAction('send_reaction', {
      channelId: channel.id,
      messageId,
      emoji
    });
  } catch {
    showToast('Réaction non envoyée', 'error');
  }
}

async function certifyMember(memberId) {
  const target = state.members.get(memberId) ?? state.directory.get(memberId);
  if (!target || memberId === state.self?.id) {
    return;
  }

  try {
    const payload = await buildCertificationPayload(target.id, target.signingPublicKey);
    const signature = await signCertificationPayload(payload, state.identity.signingPrivateKey);

    await sendAction('certify_member', {
      targetUserId: target.id,
      signature
    });

    showToast(`Certification envoyée pour ${target.displayName}`);
  } catch {
    showToast('Échec de certification', 'error');
  }
}

async function setMemberRole(memberId, role) {
  try {
    await sendAction('set_member_role', {
      targetUserId: memberId,
      role
    });
  } catch {
    showToast('Rôle non modifié', 'error');
  }
}

async function createChannelFromForm() {
  const type = dom.newChannelType.value;
  const name = dom.newChannelName.value.trim();
  const topic = dom.newChannelTopic.value.trim();
  const slowModeSec = Number(dom.newChannelSlowMode.value || 0);
  const isPrivate = dom.newChannelPrivate.checked;
  const allowedMemberIds = parseMemberNamesToIds(dom.newChannelAllowedMembers.value);

  if (!name) {
    return;
  }

  try {
    await sendAction('create_channel', {
      name,
      type,
      topic,
      slowModeSec,
      isPrivate,
      allowedMemberIds
    });

    dom.newChannelName.value = '';
    dom.newChannelTopic.value = '';
    dom.newChannelSlowMode.value = '';
    dom.newChannelPrivate.checked = false;
    dom.newChannelAllowedMembers.value = '';
  } catch {
    showToast('Création de salon refusée', 'error');
  }
}

async function saveChannelSettings() {
  const channel = getChannel(state.selectedManageChannelId);
  if (!channel) {
    return;
  }

  if (!canManageChannel(channel)) {
    showToast('Vous ne pouvez pas modifier ce salon', 'error');
    return;
  }

  const patch = {
    name: dom.settingChannelName.value.trim(),
    topic: dom.settingChannelTopic.value.trim(),
    isPrivate: dom.settingChannelPrivate.checked,
    allowedMemberIds: parseMemberNamesToIds(dom.settingAllowedMembers.value)
  };

  if (channel.type === 'text') {
    patch.slowModeSec = Number(dom.settingChannelSlowMode.value || 0);
  }

  try {
    await sendAction('update_channel', {
      channelId: channel.id,
      patch
    });

    showToast('Salon mis à jour');
    setControlCenterOpen(false);
  } catch {
    showToast('Mise à jour du salon refusée', 'error');
  }
}

async function archiveChannel() {
  const channel = getChannel(state.selectedManageChannelId);
  if (!channel) {
    return;
  }

  if (!canManageChannel(channel)) {
    showToast('Vous ne pouvez pas archiver ce salon', 'error');
    return;
  }

  const confirmed = window.confirm(`Archiver le salon ${channel.name} ?`);
  if (!confirmed) {
    return;
  }

  try {
    await sendAction('archive_channel', {
      channelId: channel.id
    });
    showToast('Salon archivé');
    setControlCenterOpen(false);
  } catch {
    showToast('Archivage refusé', 'error');
  }
}

async function saveProfile() {
  const patch = {
    status: dom.profileStatus.value,
    pronouns: dom.profilePronouns.value,
    bio: dom.profileBio.value,
    accentColor: dom.profileAccentColor.value,
    avatarGlyph: dom.profileAvatarGlyph.value
  };

  try {
    await sendAction('update_profile', { patch });
    showToast('Profil mis à jour');
    setControlCenterOpen(false);
  } catch {
    showToast('Mise à jour du profil refusée', 'error');
  }
}

function membersInVoice(channelId) {
  return Array.from(state.members.values()).filter((member) => member.activeVoiceChannelId === channelId);
}

function shouldInitiateCallWith(peerId) {
  return state.self.id.localeCompare(peerId) > 0;
}

async function sendSignal(toUserId, data) {
  try {
    await sendAction('signal', {
      toUserId,
      data
    });
  } catch {
    closePeerConnection(toUserId);
  }
}

function attachRemoteStream(peerId, stream) {
  const existing = state.remoteMediaElements.get(peerId);
  const label = memberName(peerId);

  if (existing) {
    existing.video.srcObject = stream;
    existing.video.muted = state.deafened;
    existing.tile.querySelector('.stream-label').textContent = label;
    existing.tile.classList.toggle('audio-only', stream.getVideoTracks().length === 0);
    existing.video.play().catch(() => {});
    return;
  }

  const tile = document.createElement('article');
  tile.className = 'stream-tile';
  tile.dataset.peerId = peerId;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = state.deafened;
  video.srcObject = stream;

  const footer = document.createElement('div');
  footer.className = 'stream-label';
  footer.textContent = label;

  tile.classList.toggle('audio-only', stream.getVideoTracks().length === 0);
  tile.append(video, footer);
  dom.streamsGrid.append(tile);

  state.remoteMediaElements.set(peerId, { tile, video });
  video.play().catch(() => {});
}

function removeRemoteStream(peerId) {
  const media = state.remoteMediaElements.get(peerId);
  if (!media) {
    return;
  }
  media.tile.remove();
  state.remoteMediaElements.delete(peerId);
}

function refreshRemoteMuteState() {
  for (const media of state.remoteMediaElements.values()) {
    media.video.muted = state.deafened;
  }
}

function ensureTracksOnConnection(connection) {
  const { pc } = connection;

  if (state.localAudioTrack && !connection.audioSender) {
    connection.audioSender = pc.addTrack(state.localAudioTrack, state.localAudioStream);
  }

  if (state.localScreenTrack && !connection.screenSender) {
    connection.screenSender = pc.addTrack(state.localScreenTrack, state.localScreenStream);
  }

  if (!state.localScreenTrack && connection.screenSender) {
    try {
      connection.pc.removeTrack(connection.screenSender);
    } catch {
      // no-op
    }
    connection.screenSender = null;
  }
}

async function openPeerConnection(peerId, initiator) {
  if (state.peerConnections.has(peerId)) {
    return state.peerConnections.get(peerId);
  }

  const pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    bundlePolicy: 'max-bundle'
  });

  const connection = {
    peerId,
    pc,
    audioSender: null,
    screenSender: null
  };

  state.peerConnections.set(peerId, connection);
  ensureTracksOnConnection(connection);

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      sendSignal(peerId, { candidate: event.candidate });
    }
  };

  pc.ontrack = (event) => {
    const [stream] = event.streams;
    if (stream) {
      attachRemoteStream(peerId, stream);
    }
  };

  pc.onconnectionstatechange = () => {
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
      closePeerConnection(peerId);
      if (state.activeVoiceChannelId) {
        const stillThere = membersInVoice(state.activeVoiceChannelId).some((member) => member.id === peerId);
        if (stillThere) {
          setTimeout(() => {
            syncPeerConnections().catch(() => {});
          }, 600);
        }
      }
    }
  };

  if (initiator) {
    const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
    await pc.setLocalDescription(offer);
    await sendSignal(peerId, { description: pc.localDescription });
  }

  return connection;
}

function closePeerConnection(peerId) {
  const connection = state.peerConnections.get(peerId);
  if (!connection) {
    return;
  }

  try {
    connection.pc.onicecandidate = null;
    connection.pc.ontrack = null;
    connection.pc.onconnectionstatechange = null;
    connection.pc.close();
  } catch {
    // no-op
  }

  state.peerConnections.delete(peerId);
  removeRemoteStream(peerId);
}

function closeAllPeerConnections() {
  for (const peerId of Array.from(state.peerConnections.keys())) {
    closePeerConnection(peerId);
  }
}

async function handleSignalMessage(payload) {
  const fromUserId = payload?.fromUserId;
  const data = payload?.data;

  if (!fromUserId || !data || !state.activeVoiceChannelId) {
    return;
  }

  const fromMember = state.members.get(fromUserId);
  if (!fromMember || fromMember.activeVoiceChannelId !== state.activeVoiceChannelId) {
    return;
  }

  let connection = state.peerConnections.get(fromUserId);
  if (!connection) {
    connection = await openPeerConnection(fromUserId, false);
  }

  const { pc } = connection;

  if (data.description) {
    const remoteDescription = new RTCSessionDescription(data.description);

    if (remoteDescription.type === 'offer') {
      await ensureLocalAudioTrack();
      ensureTracksOnConnection(connection);

      await pc.setRemoteDescription(remoteDescription);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await sendSignal(fromUserId, { description: pc.localDescription });
    } else if (remoteDescription.type === 'answer' && pc.signalingState === 'have-local-offer') {
      await pc.setRemoteDescription(remoteDescription);
    }
  }

  if (data.candidate) {
    try {
      await pc.addIceCandidate(data.candidate);
    } catch {
      // no-op
    }
  }
}

async function ensureLocalAudioTrack() {
  if (state.localAudioTrack) {
    return state.localAudioTrack;
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    },
    video: false
  });

  const [track] = stream.getAudioTracks();
  if (!track) {
    throw new Error('audio_track_missing');
  }

  state.localAudioStream = stream;
  state.localAudioTrack = track;
  track.enabled = !state.micMuted;

  for (const connection of state.peerConnections.values()) {
    ensureTracksOnConnection(connection);
  }

  return track;
}

function stopLocalAudioCapture() {
  if (!state.localAudioStream) {
    return;
  }

  for (const track of state.localAudioStream.getTracks()) {
    track.stop();
  }

  state.localAudioStream = null;
  state.localAudioTrack = null;
}

function mountLocalPreview(stream) {
  if (state.localPreviewTile) {
    const video = state.localPreviewTile.querySelector('video');
    video.srcObject = stream;
    video.play().catch(() => {});
    return;
  }

  const tile = document.createElement('article');
  tile.className = 'stream-tile';

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  video.srcObject = stream;

  const label = document.createElement('div');
  label.className = 'stream-label';
  label.textContent = 'Votre écran';

  tile.append(video, label);
  dom.streamsGrid.prepend(tile);
  state.localPreviewTile = tile;

  video.play().catch(() => {});
}

function unmountLocalPreview() {
  if (!state.localPreviewTile) {
    return;
  }
  state.localPreviewTile.remove();
  state.localPreviewTile = null;
}

async function startScreenShare() {
  if (state.localScreenTrack || !state.activeVoiceChannelId) {
    return;
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      width: { ideal: 1920, max: 3840 },
      height: { ideal: 1080, max: 2160 },
      frameRate: { ideal: 30, max: 60 }
    },
    audio: false
  });

  const [track] = stream.getVideoTracks();
  if (!track) {
    throw new Error('screen_track_missing');
  }

  track.onended = () => {
    stopScreenShare().catch(() => {});
  };

  state.localScreenStream = stream;
  state.localScreenTrack = track;

  for (const connection of state.peerConnections.values()) {
    ensureTracksOnConnection(connection);
  }

  mountLocalPreview(stream);
  renderVoiceControls();
}

async function stopScreenShare() {
  if (!state.localScreenTrack) {
    return;
  }

  for (const connection of state.peerConnections.values()) {
    if (!connection.screenSender) {
      continue;
    }

    try {
      await connection.screenSender.replaceTrack(null);
    } catch {
      // no-op
    }

    try {
      connection.pc.removeTrack(connection.screenSender);
    } catch {
      // no-op
    }

    connection.screenSender = null;
  }

  state.localScreenTrack.stop();
  for (const track of state.localScreenStream?.getTracks() ?? []) {
    track.stop();
  }
  state.localScreenTrack = null;
  state.localScreenStream = null;
  unmountLocalPreview();
  renderVoiceControls();
}

async function syncPeerConnections() {
  if (!state.activeVoiceChannelId || !state.self) {
    closeAllPeerConnections();
    return;
  }

  const peers = membersInVoice(state.activeVoiceChannelId)
    .filter((member) => member.id !== state.self.id)
    .map((member) => member.id);

  for (const peerId of Array.from(state.peerConnections.keys())) {
    if (!peers.includes(peerId)) {
      closePeerConnection(peerId);
    }
  }

  for (const peerId of peers) {
    if (!state.peerConnections.has(peerId)) {
      await openPeerConnection(peerId, shouldInitiateCallWith(peerId));
    }
  }
}

async function joinVoiceChannel(channelId) {
  const channel = getChannel(channelId);
  if (!channel || channel.type !== 'voice') {
    return;
  }

  try {
    await ensureLocalAudioTrack();
    await sendAction('join_voice', { channelId: channel.id });

    state.activeVoiceChannelId = channel.id;
    const selfMember = state.members.get(state.self.id);
    if (selfMember) {
      selfMember.activeVoiceChannelId = channel.id;
    }

    renderChannels();
    renderMembers();
    renderVoiceControls();

    await syncPeerConnections();
  } catch {
    showToast('Impossible de rejoindre le vocal', 'error');
  }
}

async function leaveVoiceChannel() {
  try {
    await sendAction('leave_voice', {});
  } catch {
    // race safe
  }

  state.activeVoiceChannelId = null;
  const selfMember = state.members.get(state.self.id);
  if (selfMember) {
    selfMember.activeVoiceChannelId = null;
  }

  await stopScreenShare().catch(() => {});
  closeAllPeerConnections();
  stopLocalAudioCapture();
  renderChannels();
  renderMembers();
  renderVoiceControls();
}

function toggleMute() {
  state.micMuted = !state.micMuted;
  if (state.localAudioTrack) {
    state.localAudioTrack.enabled = !state.micMuted;
  }
  renderVoiceControls();
}

function toggleDeafen() {
  state.deafened = !state.deafened;
  refreshRemoteMuteState();
  renderVoiceControls();
}

async function toggleScreenShare() {
  if (state.localScreenTrack) {
    await stopScreenShare();
    return;
  }

  try {
    await startScreenShare();
    showToast('Partage écran démarré');
  } catch {
    showToast('Partage écran refusé ou impossible', 'error');
  }
}

async function handleServerEvent(event) {
  switch (event?.type) {
    case 'member_joined': {
      const member = event.payload?.member;
      if (!member) {
        break;
      }
      state.members.set(member.id, member);
      upsertDirectoryMember(member);
      await rebuildCertificatesValidation();
      renderAll();
      if (state.activeVoiceChannelId) {
        await syncPeerConnections();
      }
      break;
    }

    case 'member_left': {
      const memberId = event.payload?.memberId;
      if (!memberId) {
        break;
      }

      state.members.delete(memberId);
      closePeerConnection(memberId);
      await rebuildCertificatesValidation();
      renderAll();
      break;
    }

    case 'member_profile_updated': {
      const member = event.payload?.member;
      if (!member) {
        break;
      }

      state.members.set(member.id, member);
      upsertDirectoryMember(member);
      if (member.id === state.self?.id) {
        state.self = member;
        renderProfileForm();
      }
      renderMembers();
      renderMessages();
      break;
    }

    case 'member_role_updated': {
      const memberId = event.payload?.memberId;
      const role = event.payload?.role;
      if (!memberId || !role) {
        break;
      }

      const member = state.members.get(memberId);
      if (member) {
        member.role = role;
      }
      const directoryMember = state.directory.get(memberId);
      if (directoryMember) {
        directoryMember.role = role;
        state.directory.set(memberId, directoryMember);
      }

      if (state.self?.id === memberId) {
        state.self.role = role;
      }

      renderMembers();
      renderMessages();
      renderChannelSettings();
      break;
    }

    case 'channel_created': {
      const channel = event.payload?.channel;
      if (!channel) {
        break;
      }

      if (!state.channels.find((entry) => entry.id === channel.id)) {
        state.channels.push(channel);
      }

      ensureMessagesArray(channel.id);

      if (!state.activeTextChannelId && channel.type === 'text') {
        state.activeTextChannelId = channel.id;
      }
      if (!state.selectedVoiceChannelId && channel.type === 'voice') {
        state.selectedVoiceChannelId = channel.id;
      }

      renderAll();
      break;
    }

    case 'channel_updated': {
      const channel = event.payload?.channel;
      if (!channel) {
        break;
      }

      const index = state.channels.findIndex((entry) => entry.id === channel.id);
      if (index >= 0) {
        state.channels[index] = channel;
      } else {
        state.channels.push(channel);
      }

      renderAll();
      break;
    }

    case 'channel_archived': {
      const channelId = event.payload?.channelId;
      if (!channelId) {
        break;
      }

      state.channels = state.channels.filter((channel) => channel.id !== channelId);
      if (state.activeTextChannelId === channelId) {
        state.activeTextChannelId = getTextChannels()[0]?.id ?? null;
      }
      if (state.selectedVoiceChannelId === channelId) {
        state.selectedVoiceChannelId = getVoiceChannels()[0]?.id ?? null;
      }
      if (state.selectedManageChannelId === channelId) {
        state.selectedManageChannelId = state.activeTextChannelId ?? state.selectedVoiceChannelId;
      }

      renderAll();
      break;
    }

    case 'channels_sync': {
      const payload = event.payload ?? {};
      await applyChannelsAndHistory(
        payload.channels,
        payload.history,
        payload.activeTextChannelId,
        payload.activeVoiceChannelId,
        payload.directory
      );
      await rebuildCertificatesValidation();
      renderAll();
      if (!state.activeVoiceChannelId) {
        closeAllPeerConnections();
      } else {
        await syncPeerConnections();
      }
      break;
    }

    case 'active_text_channel_forced': {
      const channelId = event.payload?.channelId;
      if (channelId !== undefined) {
        state.activeTextChannelId = channelId;
        renderAll();
      }
      break;
    }

    case 'chat_message': {
      await consumeServerMessage(event.payload, true);
      break;
    }

    case 'message_updated': {
      await consumeServerMessage(event.payload?.message, true);
      break;
    }

    case 'reaction': {
      const reaction = event.payload;
      if (!reaction) {
        break;
      }

      if (reaction.channelId === state.activeTextChannelId) {
        const target = reaction.messageId ? `sur message ${reaction.messageId.slice(-4)}` : 'dans le salon';
        addSystemMessage(
          reaction.channelId,
          `${memberName(reaction.fromUserId)} a réagi ${reaction.emoji} ${target}`
        );
        renderMessages();
      }

      showToast(`${memberName(reaction.fromUserId)} ${reaction.emoji}`);
      break;
    }

    case 'voice_state_updated': {
      const { userId, channelId } = event.payload ?? {};
      if (!userId) {
        break;
      }

      const member = state.members.get(userId);
      if (member) {
        member.activeVoiceChannelId = channelId;
      }

      if (userId === state.self?.id) {
        state.activeVoiceChannelId = channelId;
      }

      renderChannels();
      renderMembers();
      renderVoiceControls();

      if (!state.activeVoiceChannelId) {
        closeAllPeerConnections();
      } else {
        await syncPeerConnections();
      }
      break;
    }

    case 'signal': {
      await handleSignalMessage(event.payload);
      break;
    }

    case 'certificate_added': {
      const certificate = event.payload;
      if (!certificate) {
        break;
      }

      if (!state.certificates.find((entry) => entry.id === certificate.id)) {
        state.certificates.push(certificate);
      }
      await validateCertificate(certificate);
      renderMembers();
      break;
    }

    default:
      break;
  }
}

async function pollLoop() {
  if (state.pollLoopRunning) {
    return;
  }

  state.pollLoopRunning = true;

  while (state.sessionId) {
    try {
      const payload = await apiFetch('/api/poll?timeoutMs=25000');
      setConnectionState('Connecté', true);

      const events = payload.events ?? [];
      for (const event of events) {
        await handleServerEvent(event);
      }

      state.pollBackoffMs = 700;
    } catch {
      setConnectionState('Reconnexion...', false);
      await sleep(state.pollBackoffMs);
      state.pollBackoffMs = Math.min(5_000, Math.round(state.pollBackoffMs * 1.6));
    }
  }

  state.pollLoopRunning = false;
}

async function startSession(displayName) {
  setConnectionState('Connexion...', false);

  state.identity = await getOrCreateIdentity();

  const registration = await apiFetch('/api/register', {
    method: 'POST',
    body: {
      displayName,
      signingPublicKey: state.identity.signingPublicKey,
      ecdhPublicKey: state.identity.ecdhPublicKey
    }
  });

  state.sessionId = registration.sessionId;
  state.self = registration.self;
  state.server = registration.server;
  state.members = new Map((registration.members ?? []).map((member) => [member.id, member]));
  state.directory = new Map((registration.directory ?? []).map((entry) => [entry.id, entry]));
  for (const member of state.members.values()) {
    upsertDirectoryMember(member);
  }
  state.channels = (registration.channels ?? []).filter((channel) => !channel.archivedAt);
  state.certificates = registration.certificates ?? [];
  state.messagesByChannel = new Map();

  state.activeTextChannelId = state.self.activeTextChannelId ?? getTextChannels()[0]?.id ?? null;
  state.activeVoiceChannelId = state.self.activeVoiceChannelId ?? null;
  state.selectedVoiceChannelId = state.activeVoiceChannelId ?? getVoiceChannels()[0]?.id ?? null;
  state.selectedManageChannelId = state.activeTextChannelId ?? state.selectedVoiceChannelId;

  for (const channel of state.channels) {
    ensureMessagesArray(channel.id);
  }

  await mergeHistory(registration.history ?? {});
  await rebuildCertificatesValidation();

  renderProfileForm();
  setControlCenterOpen(false);

  dom.loginOverlay.classList.add('hidden');
  dom.appShell.classList.remove('hidden');

  renderAll();
  setConnectionState('Connecté', true);
  refreshUpdateInfo(false, false).catch(() => {});

  pollLoop().catch(() => {});
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    return;
  }

  try {
    await navigator.serviceWorker.register('/service-worker.js');
  } catch {
    // optional capability
  }
}

function bindEvents() {
  const savedDisplayName = localStorage.getItem('roya_display_name');
  if (savedDisplayName) {
    dom.displayNameInput.value = savedDisplayName;
  }

  dom.loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();

    const displayName = dom.displayNameInput.value.trim();
    if (!displayName || displayName.length < 2) {
      showToast('Nom affiché trop court', 'error');
      return;
    }

    dom.loginButton.disabled = true;

    try {
      await startSession(displayName);
      localStorage.setItem('roya_display_name', displayName);
    } catch {
      showToast('Connexion impossible. Vérifie que le serveur tourne.', 'error');
    } finally {
      dom.loginButton.disabled = false;
    }
  });

  dom.copyInviteButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(window.location.origin);
      showToast('Lien copié');
    } catch {
      showToast('Copie impossible', 'error');
    }
  });

  dom.openControlCenterButton.addEventListener('click', () => {
    toggleControlCenter();
  });

  dom.closeControlCenterButton.addEventListener('click', () => {
    setControlCenterOpen(false);
  });

  dom.controlCenterBackdrop.addEventListener('click', () => {
    setControlCenterOpen(false);
  });

  dom.checkUpdateButton.addEventListener('click', () => {
    refreshUpdateInfo(true, true).catch(() => {});
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.controlCenterOpen) {
      setControlCenterOpen(false);
    }
  });

  dom.textChannels.addEventListener('click', (event) => {
    const target = event.target.closest('.channel-item');
    if (!target) {
      return;
    }

    handleChannelClick(target.dataset.channelId, 'text').catch(() => {});
  });

  dom.voiceChannels.addEventListener('click', (event) => {
    const target = event.target.closest('.channel-item');
    if (!target) {
      return;
    }

    handleChannelClick(target.dataset.channelId, 'voice').catch(() => {});
  });

  dom.quickReactions.addEventListener('click', (event) => {
    const button = event.target.closest('.reaction-btn');
    if (!button) {
      return;
    }

    sendReaction(button.dataset.emoji).catch(() => {});
  });

  dom.messageSearchInput.addEventListener('input', () => {
    state.messageSearch = dom.messageSearchInput.value;
    renderMessages();
  });

  dom.messages.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action][data-message-id]');
    if (!button) {
      return;
    }

    const messageId = button.dataset.messageId;
    const action = button.dataset.action;

    if (!messageId || !action) {
      return;
    }

    const channelMessages = ensureMessagesArray(state.activeTextChannelId);
    const message = channelMessages.find((entry) => entry.id === messageId);

    if (!message) {
      return;
    }

    if (action === 'react') {
      sendReaction('👍', messageId).catch(() => {});
      return;
    }

    if (action === 'edit') {
      const next = window.prompt('Éditer le message', message.text);
      if (!next || next.trim() === message.text.trim()) {
        return;
      }
      updateMessage(messageId, 'edit', next.trim()).catch(() => {});
      return;
    }

    if (action === 'delete') {
      const confirmed = window.confirm('Supprimer ce message ?');
      if (!confirmed) {
        return;
      }
      updateMessage(messageId, 'delete').catch(() => {});
      return;
    }

    if (action === 'pin' || action === 'unpin') {
      updateMessage(messageId, action).catch(() => {});
    }
  });

  dom.createChannelForm.addEventListener('submit', (event) => {
    event.preventDefault();
    createChannelFromForm().catch(() => {});
  });

  dom.channelSettingsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    saveChannelSettings().catch(() => {});
  });

  dom.archiveChannelButton.addEventListener('click', () => {
    archiveChannel().catch(() => {});
  });

  dom.profileForm.addEventListener('submit', (event) => {
    event.preventDefault();
    saveProfile().catch(() => {});
  });

  dom.membersList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action][data-member-id]');
    if (!button) {
      return;
    }

    const action = button.dataset.action;
    const memberId = button.dataset.memberId;

    if (action === 'certify') {
      certifyMember(memberId).catch(() => {});
      return;
    }

    if (action === 'toggle-role') {
      setMemberRole(memberId, button.dataset.nextRole).catch(() => {});
    }
  });

  dom.chatForm.addEventListener('submit', (event) => {
    event.preventDefault();
    sendChat().catch(() => {});
  });

  dom.joinVoiceButton.addEventListener('click', () => {
    joinVoiceChannel(state.selectedVoiceChannelId).catch(() => {});
  });

  dom.leaveVoiceButton.addEventListener('click', () => {
    leaveVoiceChannel().catch(() => {});
  });

  dom.toggleMuteButton.addEventListener('click', () => {
    toggleMute();
  });

  dom.toggleDeafenButton.addEventListener('click', () => {
    toggleDeafen();
  });

  dom.shareScreenButton.addEventListener('click', () => {
    toggleScreenShare().catch(() => {});
  });

  window.addEventListener('beforeunload', () => {
    if (state.updatePollTimer) {
      clearInterval(state.updatePollTimer);
      state.updatePollTimer = null;
    }

    if (!state.sessionId) {
      return;
    }

    fetch('/api/logout', {
      method: 'POST',
      headers: {
        'x-session-id': state.sessionId
      },
      keepalive: true
    }).catch(() => {});
  });
}

async function init() {
  renderQuickReactions();
  bindEvents();
  renderVoiceControls();
  renderUpdateInfo();
  startUpdatePolling();
  await registerServiceWorker();

  try {
    const serverInfo = await apiFetch('/api/public');
    dom.serverMeta.textContent = `${serverInfo.server.name} · ${serverInfo.server.activeMembers} membres`;
    dom.inviteUrl.textContent = window.location.origin;
    setConnectionState('Serveur disponible', true);

    if (serverInfo.update) {
      state.updateInfo = {
        ...serverInfo.update,
        latestVersion: serverInfo.update.currentVersion,
        updateAvailable: false
      };
      renderUpdateInfo();
    }
  } catch {
    setConnectionState('Serveur hors ligne', false);
  }

  refreshUpdateInfo(false, false).catch(() => {});
}

init().catch(() => {
  setConnectionState('Erreur init', false);
});
