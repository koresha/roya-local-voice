import {
  buildCertificationPayload,
  decryptFromEnvelope,
  encryptForRecipients,
  generateIdentity,
  signCertificationPayload,
  verifyCertificationPayload
} from './crypto.js';

const QUICK_REACTIONS = ['👍', '🔥', '✨', '🎯', '😂', '❤️'];

const state = {
  identity: null,
  sessionId: null,
  self: null,
  server: null,
  channels: [],
  members: new Map(),
  messagesByChannel: new Map(),
  messageIds: new Set(),
  certificates: [],
  validCertificateIds: new Set(),
  activeTextChannelId: null,
  selectedVoiceChannelId: null,
  activeVoiceChannelId: null,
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
  deafened: false
};

const dom = {
  loginOverlay: document.getElementById('loginOverlay'),
  loginForm: document.getElementById('loginForm'),
  loginButton: document.getElementById('loginButton'),
  displayNameInput: document.getElementById('displayNameInput'),
  appShell: document.getElementById('appShell'),
  serverMeta: document.getElementById('serverMeta'),
  inviteUrl: document.getElementById('inviteUrl'),
  copyInviteButton: document.getElementById('copyInviteButton'),
  textChannels: document.getElementById('textChannels'),
  voiceChannels: document.getElementById('voiceChannels'),
  createChannelForm: document.getElementById('createChannelForm'),
  newChannelName: document.getElementById('newChannelName'),
  newChannelType: document.getElementById('newChannelType'),
  activeChannelLabel: document.getElementById('activeChannelLabel'),
  connectionState: document.getElementById('connectionState'),
  joinVoiceButton: document.getElementById('joinVoiceButton'),
  leaveVoiceButton: document.getElementById('leaveVoiceButton'),
  toggleMuteButton: document.getElementById('toggleMuteButton'),
  toggleDeafenButton: document.getElementById('toggleDeafenButton'),
  shareScreenButton: document.getElementById('shareScreenButton'),
  quickReactions: document.getElementById('quickReactions'),
  messages: document.getElementById('messages'),
  chatForm: document.getElementById('chatForm'),
  chatInput: document.getElementById('chatInput'),
  membersList: document.getElementById('membersList'),
  streamsGrid: document.getElementById('streamsGrid'),
  toastStack: document.getElementById('toastStack')
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setConnectionState(label) {
  dom.connectionState.textContent = label;
}

function showToast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  dom.toastStack.append(node);

  setTimeout(() => {
    node.remove();
  }, 2600);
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

function memberName(userId) {
  return state.members.get(userId)?.displayName ?? 'Inconnu';
}

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '--:--';
  }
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

function renderQuickReactions() {
  dom.quickReactions.textContent = '';
  for (const emoji of QUICK_REACTIONS) {
    const button = document.createElement('button');
    button.className = 'reaction-btn';
    button.type = 'button';
    button.textContent = emoji;
    button.dataset.emoji = emoji;
    dom.quickReactions.append(button);
  }
}

function renderChannels() {
  dom.textChannels.textContent = '';
  dom.voiceChannels.textContent = '';

  for (const channel of getTextChannels()) {
    const node = document.createElement('li');
    node.className = `channel-item${channel.id === state.activeTextChannelId ? ' active' : ''}`;
    node.dataset.channelId = channel.id;

    const name = document.createElement('span');
    name.textContent = `# ${channel.name}`;

    const meta = document.createElement('span');
    meta.className = 'channel-meta';
    meta.textContent = `${(state.messagesByChannel.get(channel.id) ?? []).length}`;

    node.append(name, meta);
    dom.textChannels.append(node);
  }

  for (const channel of getVoiceChannels()) {
    const connectedCount = Array.from(state.members.values()).filter(
      (member) => member.activeVoiceChannelId === channel.id
    ).length;

    const isSelected = channel.id === state.selectedVoiceChannelId;
    const isActiveCall = channel.id === state.activeVoiceChannelId;

    const node = document.createElement('li');
    node.className = `channel-item${isSelected || isActiveCall ? ' active' : ''}`;
    node.dataset.channelId = channel.id;

    const name = document.createElement('span');
    name.textContent = `🔊 ${channel.name}`;

    const meta = document.createElement('span');
    meta.className = 'channel-meta';
    meta.textContent = connectedCount > 0 ? `${connectedCount} en call` : 'vide';

    node.append(name, meta);
    dom.voiceChannels.append(node);
  }

  const activeText = getChannel(state.activeTextChannelId);
  if (activeText) {
    dom.activeChannelLabel.textContent = `# ${activeText.name}`;
  }
}

function trustCountByUser() {
  const trust = new Map();

  for (const certificate of state.certificates) {
    if (!state.validCertificateIds.has(certificate.id)) {
      continue;
    }
    trust.set(certificate.targetUserId, (trust.get(certificate.targetUserId) ?? 0) + 1);
  }

  return trust;
}

function renderMembers() {
  const trust = trustCountByUser();

  dom.membersList.textContent = '';
  const sortedMembers = Array.from(state.members.values()).sort((left, right) =>
    left.displayName.localeCompare(right.displayName, 'fr')
  );

  for (const member of sortedMembers) {
    const item = document.createElement('li');
    item.className = 'member-item';

    const head = document.createElement('div');
    head.className = 'member-head';

    const name = document.createElement('span');
    name.className = 'member-name';
    name.textContent = member.displayName;

    const badge = document.createElement('span');
    badge.className = 'member-trust';
    badge.textContent = `certifs: ${trust.get(member.id) ?? 0}`;

    head.append(name, badge);

    const meta = document.createElement('div');
    meta.className = 'member-meta';

    if (member.id === state.self?.id) {
      meta.textContent = 'vous';
    } else if (member.activeVoiceChannelId) {
      const voiceChannel = getChannel(member.activeVoiceChannelId);
      meta.textContent = `dans ${voiceChannel ? `🔊 ${voiceChannel.name}` : 'vocal'}`;
    } else {
      meta.textContent = 'hors call';
    }

    item.append(head, meta);

    if (member.id !== state.self?.id) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Certifier';
      button.dataset.memberId = member.id;
      item.append(button);
    }

    dom.membersList.append(item);
  }
}

function pushMessage(channelId, message) {
  const channelMessages = state.messagesByChannel.get(channelId) ?? [];
  channelMessages.push(message);
  if (channelMessages.length > 300) {
    channelMessages.splice(0, channelMessages.length - 300);
  }
  state.messagesByChannel.set(channelId, channelMessages);
}

function addSystemMessage(channelId, text) {
  pushMessage(channelId, {
    id: `sys_${Date.now()}_${Math.random().toString(16).slice(2)}`,
    channelId,
    fromUserId: 'system',
    text,
    sentAt: new Date().toISOString(),
    system: true
  });
}

function renderMessages() {
  const messages = state.messagesByChannel.get(state.activeTextChannelId) ?? [];
  dom.messages.textContent = '';

  if (messages.length === 0) {
    const placeholder = document.createElement('div');
    placeholder.className = 'message system';
    placeholder.textContent = 'Aucun message pour le moment.';
    dom.messages.append(placeholder);
    return;
  }

  for (const message of messages) {
    const node = document.createElement('article');
    node.className = `message${message.system ? ' system' : ''}`;

    if (!message.system) {
      const meta = document.createElement('div');
      meta.className = 'meta';

      const author = document.createElement('span');
      author.textContent = memberName(message.fromUserId);

      const time = document.createElement('span');
      time.textContent = formatTime(message.sentAt);

      meta.append(author, time);
      node.append(meta);
    }

    const content = document.createElement('div');
    content.textContent = message.text;
    node.append(content);

    dom.messages.append(node);
  }

  dom.messages.scrollTop = dom.messages.scrollHeight;
}

function renderVoiceControls() {
  const inVoice = Boolean(state.activeVoiceChannelId);
  const selectedVoice = getChannel(state.selectedVoiceChannelId);

  dom.joinVoiceButton.disabled = !selectedVoice || (inVoice && state.activeVoiceChannelId === selectedVoice.id);
  dom.leaveVoiceButton.disabled = !inVoice;
  dom.toggleMuteButton.disabled = !inVoice;
  dom.toggleDeafenButton.disabled = !inVoice;
  dom.shareScreenButton.disabled = !inVoice;

  dom.joinVoiceButton.textContent = selectedVoice
    ? `Rejoindre ${selectedVoice.name}`
    : 'Rejoindre vocal';
  dom.toggleMuteButton.textContent = state.micMuted ? 'Réactiver micro' : 'Couper micro';
  dom.toggleDeafenButton.textContent = state.deafened ? 'Réactiver son call' : 'Couper son call';
  dom.shareScreenButton.textContent = state.localScreenTrack ? 'Stop partage écran' : 'Partager écran HD';
}

function renderAll() {
  dom.serverMeta.textContent = `${state.server?.name ?? 'Roya'} · ${state.members.size} membres`;
  renderChannels();
  renderMembers();
  renderMessages();
  renderVoiceControls();
}

async function rebuildCertificatesValidation() {
  state.validCertificateIds.clear();
  for (const certificate of state.certificates) {
    await validateCertificate(certificate);
  }
}

async function validateCertificate(certificate) {
  const certifier = state.members.get(certificate.fromUserId);
  const target = state.members.get(certificate.targetUserId);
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

async function consumeChatMessage(payload, render = true) {
  if (!payload || state.messageIds.has(payload.id)) {
    return;
  }

  const envelope = (payload.envelopes ?? []).find((item) => item.toUserId === state.self?.id);
  if (!envelope) {
    return;
  }

  let clearText = '[message chiffré illisible]';
  try {
    clearText = await decryptFromEnvelope(
      envelope,
      payload.senderEcdhPublicKey,
      state.identity.ecdhPrivateKey
    );
  } catch {
    clearText = '[échec déchiffrement]';
  }

  state.messageIds.add(payload.id);
  pushMessage(payload.channelId, {
    id: payload.id,
    channelId: payload.channelId,
    fromUserId: payload.fromUserId,
    text: clearText,
    sentAt: payload.sentAt
  });

  if (render && payload.channelId === state.activeTextChannelId) {
    renderMessages();
  }
}

async function handleServerEvent(event) {
  switch (event?.type) {
    case 'member_joined': {
      const member = event.payload?.member;
      if (member) {
        state.members.set(member.id, member);
        await rebuildCertificatesValidation();
        renderAll();
        if (state.activeVoiceChannelId) {
          await syncPeerConnections();
        }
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

    case 'channel_created': {
      const channel = event.payload?.channel;
      if (!channel) {
        break;
      }
      state.channels.push(channel);
      if (channel.type === 'text') {
        state.messagesByChannel.set(channel.id, []);
      }
      if (channel.type === 'voice' && !state.selectedVoiceChannelId) {
        state.selectedVoiceChannelId = channel.id;
      }
      renderChannels();
      renderVoiceControls();
      break;
    }

    case 'chat_message': {
      await consumeChatMessage(event.payload, true);
      break;
    }

    case 'reaction': {
      const reaction = event.payload;
      if (!reaction) {
        break;
      }
      if (reaction.channelId === state.activeTextChannelId) {
        addSystemMessage(reaction.channelId, `${memberName(reaction.fromUserId)} a réagi ${reaction.emoji}`);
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
      if (!certificate || state.certificates.find((entry) => entry.id === certificate.id)) {
        break;
      }

      state.certificates.push(certificate);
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
      setConnectionState('Connecté');
      const events = payload.events ?? [];
      for (const event of events) {
        await handleServerEvent(event);
      }
      state.pollBackoffMs = 700;
    } catch (error) {
      setConnectionState('Reconnexion...');
      await sleep(state.pollBackoffMs);
      state.pollBackoffMs = Math.min(5_000, Math.round(state.pollBackoffMs * 1.6));
    }
  }

  state.pollLoopRunning = false;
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

async function selectTextChannel(channelId) {
  if (channelId === state.activeTextChannelId) {
    return;
  }

  state.activeTextChannelId = channelId;
  renderChannels();
  renderMessages();

  try {
    await sendAction('set_text_channel', { channelId });
  } catch (error) {
    showToast('Impossible de changer de salon texte', 'error');
  }
}

function selectVoiceChannel(channelId) {
  state.selectedVoiceChannelId = channelId;
  renderChannels();
  renderVoiceControls();
}

async function sendChat() {
  const text = dom.chatInput.value.trim();
  if (!text) {
    return;
  }

  const recipients = Array.from(state.members.values());

  try {
    const envelopes = await encryptForRecipients(text, recipients, state.identity.ecdhPrivateKey);
    await sendAction('send_chat', {
      channelId: state.activeTextChannelId,
      envelopes
    });

    dom.chatInput.value = '';
  } catch {
    showToast('Échec d’envoi du message chiffré', 'error');
  }
}

async function sendReaction(emoji) {
  try {
    await sendAction('send_reaction', {
      channelId: state.activeTextChannelId,
      emoji
    });
  } catch {
    showToast('Réaction non envoyée', 'error');
  }
}

async function certifyMember(memberId) {
  const target = state.members.get(memberId);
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

async function createChannel(name, type) {
  try {
    await sendAction('create_channel', {
      name,
      type
    });
    dom.newChannelName.value = '';
  } catch {
    showToast('Création de canal impossible', 'error');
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
  label.textContent = 'Votre partage écran';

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
    const exists = state.peerConnections.has(peerId);
    if (!exists) {
      await openPeerConnection(peerId, shouldInitiateCallWith(peerId));
    }
  }
}

async function joinVoiceChannel(channelId) {
  if (!channelId) {
    return;
  }

  try {
    await ensureLocalAudioTrack();
    await sendAction('join_voice', { channelId });

    state.activeVoiceChannelId = channelId;
    const selfMember = state.members.get(state.self.id);
    if (selfMember) {
      selfMember.activeVoiceChannelId = channelId;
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
    // ignore network race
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
    showToast('Partage écran HD démarré');
  } catch {
    showToast('Partage écran refusé ou impossible', 'error');
  }
}

async function bootstrapHistory(history) {
  for (const [channelId, encryptedMessages] of Object.entries(history ?? {})) {
    state.messagesByChannel.set(channelId, []);
    for (const message of encryptedMessages) {
      await consumeChatMessage(message, false);
    }
  }
}

async function startSession(displayName) {
  setConnectionState('Connexion...');

  state.identity = await generateIdentity();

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
  state.channels = registration.channels;
  state.members = new Map(registration.members.map((member) => [member.id, member]));
  state.certificates = registration.certificates ?? [];
  state.messagesByChannel = new Map();
  state.messageIds = new Set();
  state.activeTextChannelId = state.self.activeTextChannelId ?? getTextChannels()[0]?.id ?? null;
  state.activeVoiceChannelId = state.self.activeVoiceChannelId ?? null;
  state.selectedVoiceChannelId = state.activeVoiceChannelId ?? getVoiceChannels()[0]?.id ?? null;
  state.pollBackoffMs = 700;

  await bootstrapHistory(registration.history ?? {});
  await rebuildCertificatesValidation();

  dom.inviteUrl.textContent = window.location.origin;

  dom.loginOverlay.classList.add('hidden');
  dom.appShell.classList.remove('hidden');

  renderAll();
  setConnectionState('Connecté');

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
      showToast('Impossible de copier le lien', 'error');
    }
  });

  dom.textChannels.addEventListener('click', (event) => {
    const target = event.target.closest('.channel-item');
    if (!target) {
      return;
    }
    selectTextChannel(target.dataset.channelId).catch(() => {});
  });

  dom.voiceChannels.addEventListener('click', (event) => {
    const target = event.target.closest('.channel-item');
    if (!target) {
      return;
    }
    selectVoiceChannel(target.dataset.channelId);
  });

  dom.createChannelForm.addEventListener('submit', async (event) => {
    event.preventDefault();

    const name = dom.newChannelName.value.trim();
    const type = dom.newChannelType.value;
    if (!name) {
      return;
    }

    await createChannel(name, type);
  });

  dom.chatForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    await sendChat();
  });

  dom.quickReactions.addEventListener('click', (event) => {
    const button = event.target.closest('.reaction-btn');
    if (!button) {
      return;
    }
    sendReaction(button.dataset.emoji).catch(() => {});
  });

  dom.membersList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-member-id]');
    if (!button) {
      return;
    }
    certifyMember(button.dataset.memberId).catch(() => {});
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
  await registerServiceWorker();

  try {
    const serverInfo = await apiFetch('/api/public');
    dom.serverMeta.textContent = `${serverInfo.server.name} · ${serverInfo.server.activeMembers} membres`; 
    dom.inviteUrl.textContent = window.location.origin;
    setConnectionState('Serveur disponible');
  } catch {
    setConnectionState('Serveur hors ligne');
  }
}

init().catch(() => {
  setConnectionState('Erreur init');
});
