# WhatsApp Sound Sticker — Baileys Plugins

Send **native WhatsApp sound stickers** with a [Baileys](https://github.com/WhiskeySockets/Baileys) bot: an animated sticker that carries its own audio inside **one single message**. The recipient sees a speaker icon on the sticker and taps it to play the sound — no separate voice note, no video file.

Also included: **`-ffw`**, a media forwarder that re-sends media to any number, group or channel *without downloading it* (it reuses WhatsApp's own media handles, so even a 1 GB video forwards instantly).

> ⚠️ The sound-sticker format is an unofficial, reverse-engineered wire format (see *How it works*). It is not a Meta API, WhatsApp is still rolling the feature out, and the format may change after WhatsApp/Baileys updates. Test with a secondary account first. Not for bulk messaging or spam.

---

## What's inside

| File | What it is |
| --- | --- |
| `plugins/nsound.js` | The `-nsound` bot command: video → native sound sticker |
| `lib/soundstickerNative.js` | The engine: ffmpeg conversion + the protocol patch + native send (video in, sound sticker out) |
| `lib/nativeSoundSend.js` | Reusable sender: send a native sound sticker from a ready-made `sticker.webp` + `sound.ogg` pair |
| `plugins/ffw.js` | The `-ffw` forwarder command (reply-forward, channel/group lists, bulk forward) |
| `lib/recentCache.js` | Shared rolling message cache that powers `-ffw` bulk mode (and media caches) |

## Requirements

- Node.js 18+
- `@whiskeysockets/baileys` (developed and live-tested against 7.0.0-rc.9 and rc.14)
- `ffmpeg` and `ffprobe` on PATH, built with the **libwebp** and **libopus** encoders
- A bot framework that loads CommonJS plugins shaped as `{ command, aliases, category, description, usage, handler(sock, message, args, context) }` — or a small adapter (the heavy lifting is in `lib/`, framework-free)

## Install

1. Copy `plugins/` and `lib/` into your bot project, keeping the relative layout (`plugins/*.js` require `../lib/*.js`).
2. For `-ffw` bulk mode, feed the cache from your message pipeline — call this for **every** incoming message:

   ```js
   const { noteMessage } = require('./lib/recentCache');
   // inside your messages.upsert handler:
   noteMessage(message);
   ```

   The cache must live in `lib/`: if your plugin loader cache-busts plugin files on reload, a cache kept inside a plugin module becomes a different instance from the one your pipeline fills (this bug bit us — the cache looked permanently empty).
3. Reload/restart the bot so the new commands register.

## Usage

### `-nsound` — video → native sound sticker

- Send a short video with the caption `-nsound`, **or**
- Reply to a video with `-nsound`

The bot downloads the video, builds an animated 512×512 WebP sticker (≤ 500 KB, quality ladder included) plus an Ogg/Opus track (≤ 10 s by default), and sends them as **one native sound sticker**.

Options (environment variables):

| Variable | Default | Meaning |
| --- | --- | --- |
| `SOUND_STICKER_MAX_SECONDS` | `10` | Clip length cap (clamped 1–20) |
| `SOUND_STICKER_MAX_MB` | `50` | Max accepted source-video size |

### Sending from your own sticker + sound files

If you already have a sticker/sound pair (for example a sticker-pack library where every item is `sticker.webp` + `sound.ogg`), send it natively with the reusable sender:

```js
const fs = require('fs');
const { sendNativeSoundSticker } = require('./lib/nativeSoundSend');

await sendNativeSoundSticker(
  sock,
  jid,                                   // user, group or channel JID
  fs.readFileSync('sticker.webp'),       // animated or static WebP
  fs.readFileSync('sound.ogg'),          // Ogg/Opus audio
  { quoted: message }                    // optional
);
```

### `-ffw` — forward media without downloading

Reply to any media (image / video / audio / document / sticker / voice note):

```
-ffw <phone number>        forward to a user
-ffw <group JID>           forward to a group
-ffw <channel JID>         forward to a channel (bot must be an admin)
-ffw me                    forward to your own DM
-ffw 923001234567 923007654321     multiple targets at once
```

Channel & group helpers:

```
-ffw cid                   list the channels the bot knows (numbered)
-ffw c <list number>       forward the replied media to that channel
-ffw gclist                list the bot's groups (numbered)
-ffw <group JID|list no> <n>   forward the last n messages of THIS chat to that group (uses lib/recentCache.js)
```

Because forwarding reuses the media handle already on WhatsApp's servers (`{ forward: msg }`), nothing is downloaded or re-uploaded — large files forward instantly.

## How it works (the sound-sticker wire format)

Current Baileys builds cannot express a sound sticker:

- `StickerMessage` in the bundled protobuf only has fields 1–23 — there is no audio field.
- Sending `{ audioSticker: ... }` is rejected with `Invalid media type`.
- Sending `{ sticker, audio }` together silently drops the audio — on the wire it is just a plain sticker.

The observed native format (verified live: the receiving phone shows one sticker with a working sound icon) is:

- The sticker travels inside **Message field 134** (`audioStickerMessage`), a FutureProof-style wrapper: field 134 → field 1 → field 26 → the `StickerMessage`.
- That `StickerMessage` carries two extra fields: **field 24 = 0** and **field 26 = the complete uploaded `AudioMessage`**.

Implementation (`lib/nativeSoundSend.js`, same technique in `lib/soundstickerNative.js`):

1. Upload the sticker and the audio separately with `prepareWAMessageMedia`, so both get real WhatsApp media URLs/keys.
2. Register the sticker's `fileSha256` → the uploaded `AudioMessage` in a small map.
3. A one-time patch on `proto.Message.encode` rewrites the encoding of *registered* stickers into the field-134 shape above; every other message encodes exactly as before.
4. The message is built with `generateWAMessageFromContent` and sent with `relayMessage`; the registration is removed right after.

Because the patch only intercepts stickers whose hash it registered, the rest of the bot is unaffected — and the two modules' patches stack safely if both are loaded.

## Notes & limitations

- Playback depends on the **recipient's** WhatsApp version — the sound-sticker feature is rolling out gradually (first seen in Android beta 2.26.x), so older clients may show a plain animated sticker.
- Sticker packs and downloaded files do **not** carry the sound; the sound only survives inside the native message (and when forwarding that message from inside WhatsApp).
- Keep clips short (≤ ~10 s) and stickers under ~500 KB, matching WhatsApp's own creation flow.
- `-ffw`'s bulk mode can only forward messages the bot has actually seen since it started (WhatsApp gives bots no chat history); the cache holds the last 60 forwardable messages per chat, in memory.

## Credits

Built by **ABIX LAB**. The native format implementation is based on a reverse-engineered plugin shared with the project, verified end-to-end on a live bot.

## License

MIT — use it, fork it, ship it. Attribution appreciated.
