'use strict';

// -nsound — NATIVE sound sticker test (owner's order, 2026-11-27).
//
// Adapter for lib/soundstickerNative.js (the reverse-engineered format
// the owner supplied): it patches proto.Message.encode so a sticker is
// sent inside Message field 134 (audioStickerMessage) with an embedded
// AudioMessage at StickerMessage field 26 — WhatsApp's observed native
// sound-sticker wire format. If the format is right, the recipient sees
// ONE sticker with a speaker icon, not a separate sticker + voice note.
//
//   (video par reply) -nsound
//   ya video ko caption -nsound ke sath bhejo

const native = require('../lib/soundstickerNative');

module.exports = {
  command: 'nsound',
  aliases: ['sound'],
  category: 'fun',
  description: 'Native sound sticker — video se sticker + awaz AIK hi message mein (naya format, test).',
  usage: '(video par reply) -nsound',

  async handler(sock, message, args, context = {}) {
    try {
      await native.execute(sock, message);
    } catch (error) {
      console.error('[NSOUND]', error?.message || error);
      const chatId = context.chatId || message.key.remoteJid;
      await sock.sendMessage(chatId, { text: `❌ *Native sound sticker failed*\n\n${String(error?.message || error).slice(0, 250)}\n\n> *POWERED BY ABIX LAB*` }, { quoted: message }).catch(() => {});
    }
  }
};
