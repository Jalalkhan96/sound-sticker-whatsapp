'use strict';

// Shared recent-message caches for -gfu <n> (media) and -ffw <group> <n>
// (raw messages). This lives in lib/ ON PURPOSE: the plugin loader
// (lib/commandHandler.js) deletes require.cache for every PLUGIN file it
// loads, so a cache kept inside a plugin module is a different instance
// from the one lib/messageHandler.js fills — the bug behind '-gfu' always
// reporting an empty cache (fixed 2026-11-27). Lib modules are required
// once and shared by everyone.
//
// Filled by lib/messageHandler.js via noteMessage() for every incoming
// message (the antidelete pattern). In-memory only: a restart starts the
// caches empty, and WhatsApp gives the bot no older history.

const MEDIA_TYPES = new Set([
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage'
]);

const MAX_MEDIA_PER_CHAT = 40;
const MAX_MSGS_PER_CHAT = 60;

const mediaCache = new Map(); // chatId -> [{ key, type, content, ts }]
const msgCache = new Map();   // chatId -> [rawMessage, ...] oldest first

function unwrapMedia(message) {
  if (!message || typeof message !== 'object') return null;
  if (message.ephemeralMessage?.message) return unwrapMedia(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMedia(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMedia(message.viewOnceMessageV2.message);
  if (message.viewOnceMessageV2Extension?.message) return unwrapMedia(message.viewOnceMessageV2Extension.message);
  if (message.documentWithCaptionMessage?.message) return unwrapMedia(message.documentWithCaptionMessage.message);
  for (const [type, value] of Object.entries(message)) {
    if (MEDIA_TYPES.has(type) && value) return { type, content: value };
  }
  return null;
}

function unwrapAny(msg) {
  if (!msg) return msg;
  if (msg.viewOnceMessage?.message) return unwrapAny(msg.viewOnceMessage.message);
  if (msg.viewOnceMessageV2?.message) return unwrapAny(msg.viewOnceMessageV2.message);
  if (msg.viewOnceMessageV2Extension?.message) return unwrapAny(msg.viewOnceMessageV2Extension.message);
  if (msg.ephemeralMessage?.message) return unwrapAny(msg.ephemeralMessage.message);
  return msg;
}

const FFW_SKIP_TYPES = [
  'protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage',
  'messageContextInfo', 'keepInChatMessage', 'pollUpdateMessage',
];
const FFW_MEDIA_KEYS = [
  'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage',
  'stickerMessage', 'ptvMessage', 'documentWithCaptionMessage',
];

function ffwForwardable(msgContent) {
  const inner = unwrapAny(msgContent);
  if (!inner) return false;
  for (const k of Object.keys(inner)) {
    if (FFW_SKIP_TYPES.includes(k)) return false;
  }
  for (const k of FFW_MEDIA_KEYS) if (inner[k]) return true;
  if (typeof inner.conversation === 'string' && inner.conversation.trim()) {
    return !inner.conversation.trim().toLowerCase().startsWith('-ffw');
  }
  const ext = inner.extendedTextMessage?.text;
  if (typeof ext === 'string' && ext.trim()) {
    return !ext.trim().toLowerCase().startsWith('-ffw');
  }
  return false;
}


function noteMessage(message) {
  try {
    const chatId = message?.key?.remoteJid;
    if (!chatId || chatId === 'status@broadcast') return;

    // Media cache for -gfu <n>.
    const media = unwrapMedia(message.message);
    if (media) {
      let list = mediaCache.get(chatId);
      if (!list) { list = []; mediaCache.set(chatId, list); }
      if (!list.some((e) => e.key?.id && e.key.id === message.key.id)) {
        list.push({ key: message.key, type: media.type, content: media.content, ts: Date.now() });
        while (list.length > MAX_MEDIA_PER_CHAT) list.shift();
      }
    }

    // Raw-message cache for -ffw <group> <n>.
    if (ffwForwardable(message.message)) {
      let list = msgCache.get(chatId);
      if (!list) { list = []; msgCache.set(chatId, list); }
      if (!list.some((e) => e.key?.id && e.key.id === message.key.id)) {
        list.push(message);
        while (list.length > MAX_MSGS_PER_CHAT) list.shift();
      }
    }
  } catch { /* caches are best-effort */ }
}

function getRecentMedia(chatId) {
  return mediaCache.get(chatId) || [];
}

function getRecentMessages(chatId) {
  return msgCache.get(chatId) || [];
}

module.exports = { noteMessage, getRecentMedia, getRecentMessages };
