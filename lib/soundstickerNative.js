'use strict';

/**
 * WhatsApp native sound-sticker plugin for Baileys.
 *
 * Usage:
 *   1) Send a video with caption: !sound
 *   2) OR reply to a video with: !sound
 *
 * Requirements:
 *   - @whiskeysockets/baileys (same package instance used by your bot)
 *   - ffmpeg + ffprobe on PATH, with libwebp and libopus encoders
 *
 * This uses an observed/reverse-engineered WhatsApp wire format. It is not
 * an official Meta API and may need updating after WhatsApp/Baileys changes.
 */

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const {
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  downloadMediaMessage,
  normalizeMessageContent,
} = require('@whiskeysockets/baileys');

const execFileAsync = promisify(execFile);
const soundAudioByStickerHash = new Map();
let protocolPatchInstalled = false;

const MAX_SECONDS = Math.max(1, Math.min(20, Number(process.env.SOUND_STICKER_MAX_SECONDS) || 10));
const MAX_INPUT_BYTES = Math.max(5, Number(process.env.SOUND_STICKER_MAX_MB) || 50) * 1024 * 1024;
const MAX_STICKER_BYTES = 500 * 1024;

function toBuffer(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value || []);
}

function varint(value) {
  let n = Number(value);
  const out = [];
  while (n > 127) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}

function lengthDelimitedField(fieldNumber, payload) {
  const bytes = toBuffer(payload);
  return Buffer.concat([
    varint((fieldNumber << 3) | 2),
    varint(bytes.length),
    bytes,
  ]);
}

function varintField(fieldNumber, value) {
  return Buffer.concat([
    varint(fieldNumber << 3),
    varint(value),
  ]);
}

/**
 * Baileys currently knows the inner sticker shape but some releases do not
 * know WhatsApp's new top-level Message field 134. This adds that wrapper only
 * while encoding a sticker whose SHA-256 has a matching uploaded audio track.
 */
function installSoundStickerProtocolPatch() {
  if (protocolPatchInstalled) return;

  if (!proto?.Message?.encode || !proto?.Message?.StickerMessage?.encode || !proto?.Message?.AudioMessage?.encode) {
    throw new Error('This Baileys build does not expose the protobuf encoders required for sound stickers.');
  }

  const originalMessageEncode = proto.Message.encode;
  const encodeSticker = proto.Message.StickerMessage.encode;
  const encodeAudio = proto.Message.AudioMessage.encode;

  proto.Message.encode = function patchedMessageEncode(message, writer) {
    const sticker = message?.stickerMessage;
    const rawHash = sticker?.fileSha256;

    if (!sticker || !rawHash) {
      return originalMessageEncode.call(this, message, writer);
    }

    const hash = toBuffer(rawHash).toString('hex');
    const audioMessage = soundAudioByStickerHash.get(hash);
    if (!audioMessage) {
      return originalMessageEncode.call(this, message, writer);
    }

    // Encode the ordinary message fields, but move stickerMessage inside
    // Message.audioStickerMessage (field 134 -> wrapper field 1 -> field 26).
    const messageWithoutTopLevelSticker = { ...message };
    delete messageWithoutTopLevelSticker.stickerMessage;

    const outputWriter = originalMessageEncode.call(this, messageWithoutTopLevelSticker, writer);

    const normalStickerBytes = toBuffer(encodeSticker.call(proto.Message.StickerMessage, sticker).finish());
    const audioBytes = toBuffer(encodeAudio.call(proto.Message.AudioMessage, audioMessage).finish());

    // WhatsApp's currently observed sound-sticker payload includes field 24 = 0
    // and the embedded AudioMessage at StickerMessage field 26.
    const soundStickerBytes = Buffer.concat([
      normalStickerBytes,
      varintField(24, 0),
      lengthDelimitedField(26, audioBytes),
    ]);

    const nestedMessageBytes = lengthDelimitedField(26, soundStickerBytes);
    const futureProofWrapperBytes = lengthDelimitedField(1, nestedMessageBytes);

    // Message.audioStickerMessage = 134 (FutureProofMessage-like wrapper).
    outputWriter.uint32((134 << 3) | 2).bytes(futureProofWrapperBytes);
    return outputWriter;
  };

  protocolPatchInstalled = true;
}

function unwrapContent(content) {
  if (!content) return content;
  try {
    return normalizeMessageContent(content) || content;
  } catch {
    return content;
  }
}

function findVideoMessage(message) {
  const currentContent = unwrapContent(message?.message);

  // The command can be the caption on the video itself.
  if (currentContent?.videoMessage) {
    return message;
  }

  // Or the user can reply to a video with !sound.
  const contextInfo =
    currentContent?.extendedTextMessage?.contextInfo ||
    currentContent?.imageMessage?.contextInfo ||
    currentContent?.documentMessage?.contextInfo ||
    currentContent?.videoMessage?.contextInfo;

  const quotedMessage = contextInfo?.quotedMessage;
  const quotedContent = unwrapContent(quotedMessage);
  if (!quotedMessage || !quotedContent?.videoMessage || !contextInfo?.stanzaId) {
    return null;
  }

  return {
    key: {
      remoteJid: contextInfo.remoteJid || message.key.remoteJid,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant,
      fromMe: false,
    },
    message: quotedMessage,
  };
}

async function runFfprobe(args) {
  const { stdout } = await execFileAsync('ffprobe', args, {
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    timeout: 30_000,
  });
  return String(stdout || '').trim();
}

async function getMediaDuration(inputPath) {
  const raw = await runFfprobe([
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    inputPath,
  ]);
  const duration = Number.parseFloat(raw);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('Could not read the video duration.');
  }
  return duration;
}

async function ensureAudioTrack(inputPath) {
  const result = await runFfprobe([
    '-v', 'error',
    '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_type',
    '-of', 'csv=p=0',
    inputPath,
  ]);
  if (!result) throw new Error('This video has no audio track. Send a video that contains sound.');
}

async function encodeStickerAndAudio(inputPath, workDir, duration) {
  const stickerPath = path.join(workDir, 'sound-sticker.webp');
  const audioPath = path.join(workDir, 'sound-sticker.ogg');

  // Retry with lower frame rate/quality if a busy animation exceeds the
  // usual 500 KB sticker payload target.
  const presets = [
    { fps: 12, quality: 55 },
    { fps: 10, quality: 45 },
    { fps: 8, quality: 35 },
    { fps: 6, quality: 28 },
  ];

  let stickerSize = 0;
  for (const preset of presets) {
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath,
      '-t', duration.toFixed(3),
      '-an',
      '-vf', `fps=${preset.fps},scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1`,
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-q:v', String(preset.quality),
      '-compression_level', '6',
      '-loop', '0',
      '-vsync', '0',
      stickerPath,
    ], {
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000,
    });

    stickerSize = (await fs.stat(stickerPath)).size;
    if (stickerSize <= MAX_STICKER_BYTES) break;
  }

  if (!stickerSize || stickerSize > MAX_STICKER_BYTES) {
    throw new Error('This video is too detailed for a 500 KB animated sticker. Trim it shorter and try again.');
  }

  // Keep the audio duration aligned with the animation. The MIME type is
  // intentionally audio/ogg; codecs=opus (not plain audio/ogg).
  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', inputPath,
    '-t', duration.toFixed(3),
    '-map', '0:a:0',
    '-vn',
    '-c:a', 'libopus',
    '-b:a', '32k',
    '-ac', '1',
    '-ar', '48000',
    '-application', 'audio',
    '-f', 'ogg',
    audioPath,
  ], {
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 120_000,
  });

  const [stickerBuffer, audioBuffer] = await Promise.all([
    fs.readFile(stickerPath),
    fs.readFile(audioPath),
  ]);

  if (!stickerBuffer.length || !audioBuffer.length) {
    throw new Error('FFmpeg produced an empty sticker or audio file.');
  }

  return { stickerBuffer, audioBuffer, stickerPath, audioPath };
}

async function sendNativeSoundSticker(sock, jid, stickerBuffer, audioBuffer) {
  installSoundStickerProtocolPatch();

  if (typeof sock.waUploadToServer !== 'function') {
    throw new Error('This socket does not expose waUploadToServer; check your Baileys version.');
  }

  const uploadOptions = { upload: sock.waUploadToServer };
  const [stickerUpload, audioUpload] = await Promise.all([
    prepareWAMessageMedia({ sticker: stickerBuffer }, uploadOptions),
    prepareWAMessageMedia({
      audio: audioBuffer,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: false,
    }, uploadOptions),
  ]);

  const stickerMessage = stickerUpload?.stickerMessage;
  const audioMessage = audioUpload?.audioMessage;
  if (!stickerMessage?.fileSha256 || !audioMessage?.url || !audioMessage?.mediaKey) {
    throw new Error('Baileys did not return the uploaded sticker/audio metadata.');
  }

  const stickerHash = toBuffer(stickerMessage.fileSha256).toString('hex');
  soundAudioByStickerHash.set(stickerHash, audioMessage);

  try {
    const generated = generateWAMessageFromContent(
      jid,
      { stickerMessage },
      { userJid: sock.user?.id },
    );

    await sock.relayMessage(jid, generated.message, {
      messageId: generated.key.id,
    });
  } finally {
    soundAudioByStickerHash.delete(stickerHash);
  }
}

async function execute(sock, message) {
  const jid = message?.key?.remoteJid;
  if (!jid || !message?.message) return;

  const sourceMessage = findVideoMessage(message);
  if (!sourceMessage) {
    await sock.sendMessage(jid, {
      text: 'Reply to a video with *!sound*, or send a video with *!sound* as its caption. 🎞️🔊',
    }, { quoted: message });
    return;
  }

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-sound-sticker-'));
  try {
    const inputBuffer = await downloadMediaMessage(
      sourceMessage,
      'buffer',
      {},
      {
        logger: console,
        reuploadRequest: sock.updateMediaMessage,
      },
    );

    if (!Buffer.isBuffer(inputBuffer) || !inputBuffer.length) {
      throw new Error('Could not download the video.');
    }
    if (inputBuffer.length > MAX_INPUT_BYTES) {
      throw new Error(`Video is too large. Maximum accepted size is ${Math.round(MAX_INPUT_BYTES / 1024 / 1024)} MB.`);
    }

    const inputPath = path.join(workDir, 'input-video');
    await fs.writeFile(inputPath, inputBuffer);
    await ensureAudioTrack(inputPath);

    const sourceDuration = await getMediaDuration(inputPath);
    const duration = Math.min(sourceDuration, MAX_SECONDS);
    const { stickerBuffer, audioBuffer } = await encodeStickerAndAudio(inputPath, workDir, duration);

    await sendNativeSoundSticker(sock, jid, stickerBuffer, audioBuffer);
  } catch (error) {
    console.error('[SOUND-STICKER]', error);
    const reason = String(error?.message || error).slice(0, 220);
    await sock.sendMessage(jid, {
      text: `❌ Sound sticker failed: ${reason}`,
    }, { quoted: message });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  name: 'soundsticker',
  command: ['sound', 'sws'],
  category: 'sticker',
  description: 'Create an animated WhatsApp sticker that plays the video audio when tapped.',
  execute,
  handler: execute,
};
