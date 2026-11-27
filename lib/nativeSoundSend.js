'use strict';

// Native sound-sticker sender (owner's order, 2026-11-27 — format proven
// live by the -nsound test the same day: the owner's phone received ONE
// sticker with a working sound icon).
//
// Wire format (reverse-engineered, supplied by the owner in a plugin ZIP
// and verified working): the sticker is sent inside Message field 134
// (audioStickerMessage, a FutureProof-style wrapper: field 1 -> field 26
// -> StickerMessage), and that StickerMessage carries two extra fields
// this Baileys build does not know: field 24 = 0 and field 26 = the full
// uploaded AudioMessage. proto.Message.encode is patched ONCE so that
// when a sticker whose fileSha256 was registered here is encoded, the
// output is rewritten into that shape. Unregistered stickers encode
// exactly as before, so the rest of the bot is unaffected.

const {
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent
} = require('@whiskeysockets/baileys');

const audioByStickerHash = new Map();
let patchInstalled = false;

function toBuffer(v) { return Buffer.isBuffer(v) ? v : Buffer.from(v || []); }

function varint(value) {
  let n = Number(value);
  const out = [];
  while (n > 127) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}
function ldField(fieldNumber, payload) {
  const bytes = toBuffer(payload);
  return Buffer.concat([varint((fieldNumber << 3) | 2), varint(bytes.length), bytes]);
}
function varintField(fieldNumber, value) {
  return Buffer.concat([varint(fieldNumber << 3), varint(value)]);
}

function installPatch() {
  if (patchInstalled) return;
  const originalEncode = proto.Message.encode;
  const encodeSticker = proto.Message.StickerMessage.encode;
  const encodeAudio = proto.Message.AudioMessage.encode;

  proto.Message.encode = function patchedMessageEncode(message, writer) {
    const sticker = message?.stickerMessage;
    const rawHash = sticker?.fileSha256;
    if (!sticker || !rawHash) return originalEncode.call(this, message, writer);

    const audioMessage = audioByStickerHash.get(toBuffer(rawHash).toString('hex'));
    if (!audioMessage) return originalEncode.call(this, message, writer);

    const rest = { ...message };
    delete rest.stickerMessage;
    const out = originalEncode.call(this, rest, writer);

    const stickerBytes = toBuffer(encodeSticker.call(proto.Message.StickerMessage, sticker).finish());
    const audioBytes = toBuffer(encodeAudio.call(proto.Message.AudioMessage, audioMessage).finish());
    const soundStickerBytes = Buffer.concat([
      stickerBytes,
      varintField(24, 0),
      ldField(26, audioBytes)
    ]);
    const nested = ldField(26, soundStickerBytes);
    const wrapper = ldField(1, nested);
    out.uint32((134 << 3) | 2).bytes(wrapper);
    return out;
  };
  patchInstalled = true;
}

// Send ONE native sound sticker (sticker + sound in a single message).
// stickerBuffer: animated/static webp. audioBuffer: ogg/opus (or m4a).
// options.quoted: optional WAMessage to quote.
async function sendNativeSoundSticker(sock, jid, stickerBuffer, audioBuffer, options = {}) {
  installPatch();
  if (typeof sock.waUploadToServer !== 'function') {
    throw new Error('socket does not expose waUploadToServer');
  }
  const uploadOptions = { upload: sock.waUploadToServer };
  const [stickerUpload, audioUpload] = await Promise.all([
    prepareWAMessageMedia({ sticker: stickerBuffer }, uploadOptions),
    prepareWAMessageMedia({ audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: false }, uploadOptions)
  ]);
  const stickerMessage = stickerUpload?.stickerMessage;
  const audioMessage = audioUpload?.audioMessage;
  if (!stickerMessage?.fileSha256 || !audioMessage?.url || !audioMessage?.mediaKey) {
    throw new Error('uploaded sticker/audio metadata incomplete');
  }
  const hash = toBuffer(stickerMessage.fileSha256).toString('hex');
  audioByStickerHash.set(hash, audioMessage);
  try {
    const generated = generateWAMessageFromContent(
      jid,
      { stickerMessage },
      { userJid: sock.user?.id, ...(options.quoted ? { quoted: options.quoted } : {}) }
    );
    await sock.relayMessage(jid, generated.message, { messageId: generated.key.id });
    return generated.key.id;
  } finally {
    audioByStickerHash.delete(hash);
  }
}

module.exports = { sendNativeSoundSticker };
