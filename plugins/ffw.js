/**
 * -ffw — Forward replied media to another chat/group/channel WITHOUT downloading it.
 *
 * Uses Baileys' native forward ({ forward: msg }), which re-uses the media
 * handle (mediaKey/directPath) already on WhatsApp's servers, so even a 1 GB
 * video/document is forwarded instantly — no download, no re-upload.
 *
 * Usage:
 *   Reply to any media (image / video / audio / document / sticker / voice)
 *   with:  -ffw <number>            e.g. -ffw 923001234567
 *          -ffw <group jid>         e.g. -ffw 120363000000000000@g.us
 *          -ffw <channel jid>       e.g. -ffw 120363000000000000@newsletter (bot must be channel admin)
 *          -ffw me                  forward to your own DM
 *          -ffw c <number>          forward to a channel from the -ffw cid list
 *          -ffw c <channel id>      forward to a channel by its numeric ID
 *   Channel list: -ffw cid          (no media reply needed)
 *   Multiple targets: -ffw 923xxxxxxxxx 923yyyyyyyyy
 *
 * Channel discovery: Baileys has no "list my channels" API, so the list is
 * built from (1) the bot's own chat store (every newsletter chat it has),
 * (2) your SEED_CHANNELS below, (3) any channel a forward succeeds to.
 * Names are resolved live via newsletterMetadata and cached in
 * database/ffw_channels.json.
 */

const fs = require('fs');
const path = require('path');

const MEDIA_KEYS = [
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage',
  'ptvMessage',
  'documentWithCaptionMessage',
];

const REGISTRY_PATH = path.join(__dirname, '..', 'database', 'ffw_channels.json');
const STORE_PATH = path.join(__dirname, '..', 'baileys_store.json');

/* Your own channels — always listed first, in this order. Add yours:
   ['120363000000000000@newsletter', 'My Channel'],                  */
const SEED_CHANNELS = [];

function loadRegistry() {
  try {
    return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8')) || {};
  } catch {
    return {};
  }
}

function saveRegistry(reg) {
  try {
    fs.mkdirSync(path.dirname(REGISTRY_PATH), { recursive: true });
    fs.writeFileSync(REGISTRY_PATH, JSON.stringify(reg, null, 1));
  } catch (e) {
    console.error('ffw registry save failed:', e?.message || e);
  }
}

function storeNewsletterJids() {
  const out = new Map(); // jid -> name (may be '')
  try {
    const store = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    const chats = store?.chats || {};
    const items = Array.isArray(chats) ? chats : Object.values(chats);
    for (const c of items) {
      const id = c?.id || '';
      if (id.endsWith('@newsletter')) out.set(id, c?.name || '');
    }
  } catch { /* store unavailable — seeds + registry still work */ }
  return out;
}

async function discoverChannels(sock, fetchBudget = 8) {
  const reg = loadRegistry();
  let dirty = false;
  const add = (jid, name) => {
    if (!reg[jid]) { reg[jid] = { name: name || '', updated: 0 }; dirty = true; }
    else if (name && (!reg[jid].name || reg[jid].name === '[object Object]')) { reg[jid].name = name; dirty = true; }
  };
  for (const [jid, name] of SEED_CHANNELS) add(jid, name);
  for (const [jid, name] of storeNewsletterJids()) add(jid, name);

  /* resolve missing names live, a few per call */
  if (sock && typeof sock.newsletterMetadata === 'function') {
    let budget = fetchBudget;
    for (const jid of Object.keys(reg)) {
      if (budget <= 0) break;
      // '[object Object]' is a poisoned name saved by an old bug (the raw
      // thread_metadata.name OBJECT was stringified) — treat it as missing
      // so the real name is fetched again.
      if (reg[jid].name && reg[jid].name !== '[object Object]') continue;
      budget--;
      try {
        const meta = await sock.newsletterMetadata('jid', jid);
        // Baileys shape: thread_metadata.name is { id, text, update_time } —
        // the channel name is its .text, NOT the object itself.
        const rawName = meta?.thread_metadata?.name ?? meta?.name ?? meta?.subject ?? '';
        const name = typeof rawName === 'string' ? rawName : (rawName && typeof rawName.text === 'string' ? rawName.text : '');
        if (name && name !== '[object Object]') { reg[jid].name = name; reg[jid].updated = Date.now(); dirty = true; }
      } catch { /* name stays blank; a later call retries */ }
    }
  }
  if (dirty) saveRegistry(reg);

  const seedOrder = new Map(SEED_CHANNELS.map(([jid], i) => [jid, i]));
  return Object.keys(reg)
    .map(jid => ({ jid, name: reg[jid].name || '' }))
    .sort((a, b) => {
      const sa = seedOrder.has(a.jid) ? seedOrder.get(a.jid) : 999;
      const sb = seedOrder.has(b.jid) ? seedOrder.get(b.jid) : 999;
      if (sa !== sb) return sa - sb;
      return a.jid.localeCompare(b.jid);
    });
}

function rememberChannel(jid) {
  if (!jid || !jid.endsWith('@newsletter')) return;
  const reg = loadRegistry();
  if (!reg[jid]) {
    reg[jid] = { name: '', updated: 0 };
    saveRegistry(reg);
  }
}

function unwrap(msg) {
  if (!msg) return msg;
  if (msg.viewOnceMessage?.message) return unwrap(msg.viewOnceMessage.message);
  if (msg.viewOnceMessageV2?.message) return unwrap(msg.viewOnceMessageV2.message);
  if (msg.viewOnceMessageV2Extension?.message) return unwrap(msg.viewOnceMessageV2Extension.message);
  if (msg.ephemeralMessage?.message) return unwrap(msg.ephemeralMessage.message);
  return msg;
}

function mediaTypeOf(msg) {
  if (!msg) return null;
  for (const k of MEDIA_KEYS) if (msg[k]) return k;
  return null;
}

function parseTarget(token, senderJid) {
  const t = String(token || '').trim();
  if (!t) return null;
  if (t.toLowerCase() === 'me') return senderJid || null;
  if (t.endsWith('@g.us') || t.endsWith('@s.whatsapp.net') || t.endsWith('@newsletter')) return t;
  const digits = t.replace(/\D/g, '');
  if (digits.length >= 10 && digits.length <= 15) return digits + '@s.whatsapp.net';
  return null;
}

/* ------------------------------------------------------------------ */
/* Group list + recent-message cache (owner's order, 2026-11-27):
   -ffw gclist                    -> all groups (numbered, name + JID)
   -ffw <group jid|list no> <n>   -> forward the last n messages of
                                     THIS chat to that group.
   Baileys cannot fetch chat history on demand, so a rolling cache of
   the messages the bot SEES is kept on the sock (survives hot reload,
   one listener only).                                             */
/* ------------------------------------------------------------------ */
const FFW_CACHE_PER_CHAT = 60;
const FFW_MAX_BULK = 50;
const FFW_SKIP_TYPES = new Set([
  'protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage',
  'messageContextInfo', 'keepInChatMessage', 'pollUpdateMessage',
]);

function ffwForwardable(msgContent) {
  const inner = unwrap(msgContent);
  if (!inner) return false;
  for (const k of Object.keys(inner)) {
    if (FFW_SKIP_TYPES.has(k)) return false;
  }
  if (mediaTypeOf(inner)) return true;
  if (typeof inner.conversation === 'string' && inner.conversation.trim()) {
    return !inner.conversation.trim().toLowerCase().startsWith('-ffw');
  }
  const ext = inner.extendedTextMessage?.text;
  if (typeof ext === 'string' && ext.trim()) {
    return !ext.trim().toLowerCase().startsWith('-ffw');
  }
  return false;
}

// The cache lives in lib/recentCache.js, filled by lib/messageHandler.js
// for EVERY incoming message. It cannot live in this plugin module: the
// plugin loader cache-busts plugin files, so a plugin-local cache is a
// different (always empty) instance from the one the pipeline fills
// (fixed 2026-11-27).
const { getRecentMessages } = require('../lib/recentCache');

async function listGroups(sock) {
  const out = new Map(); // jid -> name
  try {
    if (sock && typeof sock.groupFetchAllParticipating === 'function') {
      const map = await sock.groupFetchAllParticipating();
      for (const [jid, g] of Object.entries(map || {})) {
        if (jid.endsWith('@g.us')) out.set(jid, g?.subject || '');
      }
    }
  } catch { /* fall back to the store below */ }
  if (!out.size) {
    try {
      const store = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      const chats = store?.chats || {};
      const items = Array.isArray(chats) ? chats : Object.values(chats);
      for (const c of items) {
        const id = c?.id || '';
        if (id.endsWith('@g.us')) out.set(id, c?.name || '');
      }
    } catch { /* store unavailable */ }
  }
  return [...out.entries()]
    .map(([jid, name]) => ({ jid, name }))
    .sort((a, b) => (a.name || a.jid).localeCompare(b.name || b.jid));
}

module.exports = {
  command: 'ffw',
  aliases: ['forwardmedia', 'fwdmedia'],
  category: 'tools',
  description: 'Forward replied media to a number/group/channel without downloading it; -ffw cid lists channels, -ffw gclist lists groups, -ffw <group> <n> forwards the last n messages of this chat',
  usage: '-ffw <number|group jid|channel jid|me> (media reply) • -ffw c <no|id> • -ffw cid • -ffw gclist • -ffw <group jid|list no> <n>',
  discoverChannels,

  async handler(sock, message, args, context = {}) {
    const chatId = context.chatId || message.key.remoteJid;
    const senderJid = context.senderId || message.key.participant || message.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: message });

    try {
      const tokensIn = (args || []).filter(Boolean);
      const first = String(tokensIn[0] || '').toLowerCase();

      /* ---------- -ffw cid : list all known channels ---------- */
      if (first === 'cid') {
        const channels = await discoverChannels(sock, 50);
        if (!channels.length) {
          return await reply('📢 Abhi koi channel nahi mila.\n> *POWERED BY ABIX LAB*');
        }
        const lines = channels.map((c, i) =>
          `${i + 1}. *${c.name || 'Unknown channel'}*\n\`${c.jid}\``);
        return await reply(
          `📢 *Channels (${channels.length})* — jin mein bot add hai:\n\n${lines.join('\n')}\n\n` +
          'Media ko reply karke `-ffw c <number>` bhejo, wo channel mein forward ho jayega.\n' +
          '> *POWERED BY ABIX LAB*'
        );
      }

      /* ---------- -ffw gclist : list all groups ---------- */
      if (first === 'gclist') {
        const groups = await listGroups(sock);
        if (!groups.length) {
          return await reply('👥 Abhi koi group nahi mila jisme bot ho.\n> *POWERED BY ABIX LAB*');
        }
        const lines = groups.map((g, i) =>
          `${i + 1}. *${g.name || 'Unknown group'}*\n\`${g.jid}\``);
        return await reply(
          `👥 *Groups (${groups.length})* — jin mein bot hai:\n\n${lines.join('\n')}\n\n` +
          'Is chat ke last messages kisi group mein forward karne ke liye:\n`-ffw <list number> <kitne messages>` ya `-ffw <group jid> <kitne messages>`\n' +
          '> *POWERED BY ABIX LAB*'
        );
      }

      /* ---------- -ffw <group jid|list no|me> <n> : forward last n messages ---------- */
      if (tokensIn.length >= 2 && first !== 'c' && /^\d+$/.test(String(tokensIn[1]))) {
        const count = Math.min(parseInt(tokensIn[1], 10) || 0, FFW_MAX_BULK);
        let targetJid = null;
        const t0 = String(tokensIn[0]);
        if (t0.endsWith('@g.us')) {
          targetJid = t0;
        } else if (t0.toLowerCase() === 'me') {
          targetJid = senderJid;
        } else if (/^\d+$/.test(t0) && t0.length <= 3) {
          const groups = await listGroups(sock);
          const idx = parseInt(t0, 10) - 1;
          if (idx < 0 || idx >= groups.length) {
            return await reply(`❌ Group list mein #${t0} nahi hai. \`-ffw gclist\` se list dekho (1–${groups.length}).\n> *POWERED BY ABIX LAB*`);
          }
          targetJid = groups[idx].jid;
        }
        if (targetJid && count > 0) {
          if (targetJid === chatId) {
            return await reply('⚠️ Target group yehi chat hai — messages yahin pehle se hain.\n> *POWERED BY ABIX LAB*');
          }
          const cache = getRecentMessages(chatId);
          const batch = cache.slice(-count);
          if (!batch.length) {
            return await reply('⚠️ *Is chat ke recent messages cache mein nahi hain.*\n\n`-ffw <group> <n>` sirf woh messages forward karta hai jo bot ke online hone ke baad is chat mein aye hon. Pehle kuch messages bhejo, phir try karo.\n> *POWERED BY ABIX LAB*');
          }
          await reply(`⏳ Last ${batch.length} messages forward ho rahe hain…`);
          let sent = 0;
          const failedAt = [];
          for (let i = 0; i < batch.length; i++) {
            try {
              await sock.sendMessage(targetJid, {
                forward: { key: batch[i].key, message: batch[i].message },
              });
              sent++;
            } catch (e) {
              failedAt.push(i + 1);
              console.error('ffw bulk forward failed at', i + 1, e?.message || e);
            }
            if (i < batch.length - 1) await new Promise((r) => setTimeout(r, 350));
          }
          let out = `✅ *Forward complete* — ${sent}/${batch.length} messages bhej diye gaye.`;
          if (failedAt.length) out += `\n❌ Fail hue: #${failedAt.join(', #')}`;
          if (count >= FFW_MAX_BULK) out += `\n_Note: aik dafa mein max ${FFW_MAX_BULK} messages._`;
          out += '\n> *POWERED BY ABIX LAB*';
          return await reply(out);
        }
        // Not a resolvable bulk target: fall through to the single-forward
        // flow, which prints the usage help when there is no media reply.
      }

      /* ---------- -ffw c <number|id> : resolve channel target ---------- */
      let forcedTarget = null;
      if (first === 'c') {
        const sel = String(tokensIn[1] || '').trim();
        if (!sel) {
          return await reply(
            '⚠️ Channel select karo:\n`-ffw c <number>` — `-ffw cid` wali list ka number\n`-ffw c <channel id>` — channel ki numeric ID\n' +
            '> *POWERED BY ABIX LAB*'
          );
        }
        if (sel.endsWith('@newsletter')) {
          forcedTarget = sel;
        } else if (/^\d+$/.test(sel) && sel.length <= 3) {
          const channels = await discoverChannels(sock, 0);
          const idx = parseInt(sel, 10) - 1;
          if (idx < 0 || idx >= channels.length) {
            return await reply(`❌ List mein #${sel} nahi hai. \`-ffw cid\` se list dekho (1–${channels.length}).\n> *POWERED BY ABIX LAB*`);
          }
          forcedTarget = channels[idx].jid;
        } else if (/^\d{10,}$/.test(sel.replace(/\D/g, ''))) {
          forcedTarget = sel.replace(/\D/g, '') + '@newsletter';
        } else {
          return await reply('❌ Samajh nahi aya. `-ffw c <list number>` ya `-ffw c <channel id>` bhejo.\n> *POWERED BY ABIX LAB*');
        }
      }

      const ctxInfo =
        message.message?.extendedTextMessage?.contextInfo ||
        message.message?.imageMessage?.contextInfo ||
        message.message?.videoMessage?.contextInfo ||
        null;

      const quotedRaw = ctxInfo?.quotedMessage;
      if (!quotedRaw) {
        return await reply(
          '⚠️ *Reply to a media message* with -ffw to forward it.\n\n' +
          'Usage:\n' +
          '`-ffw 923xxxxxxxxx` — forward to a number\n' +
          '`-ffw 1203...@g.us` — forward to a group\n' +
          '`-ffw 1203...@newsletter` — forward to a channel (bot must be admin)\n' +
          '`-ffw c <number>` — forward to a channel from the list\n' +
          '`-ffw cid` — list all channels\n' +
          '`-ffw me` — forward to your own DM\n\n' +
          'No download happens — even a 1 GB file forwards instantly.\n' +
          '> *POWERED BY ABIX LAB*'
        );
      }

      const quoted = unwrap(quotedRaw);
      const mType = mediaTypeOf(quoted);
      if (!mType) {
        return await reply(
          '⚠️ The replied message is not media. Reply to an *image, video, audio, document, sticker or voice note* and try again.\n' +
          '> *POWERED BY ABIX LAB*'
        );
      }

      const tokens = forcedTarget ? [forcedTarget] : tokensIn;
      if (!tokens.length) {
        return await reply(
          '⚠️ Where should I forward it?\n\n' +
          '`-ffw 923xxxxxxxxx` — a number\n' +
          '`-ffw 1203...@g.us` — a group\n' +
          '`-ffw 1203...@newsletter` — a channel (bot must be admin)\n' +
          '`-ffw c <number>` — a channel from the `-ffw cid` list\n' +
          '`-ffw me` — your own DM\n' +
          '> *POWERED BY ABIX LAB*'
        );
      }

      const targets = [];
      const bad = [];
      for (const tok of tokens) {
        const jid = parseTarget(tok, senderJid);
        if (jid) targets.push(jid);
        else bad.push(tok);
      }
      if (!targets.length) {
        return await reply(
          `❌ No valid target found. Use a phone number (e.g. 923001234567), a group JID (…@g.us), a channel JID (…@newsletter) or *me*.\n` +
          '> *POWERED BY ABIX LAB*'
        );
      }

      // The message object Baileys needs to build a native forward.
      const forwardMsg = {
        key: {
          remoteJid: chatId,
          id: ctxInfo.stanzaId,
          participant: ctxInfo.participant,
        },
        message: quoted,
      };

      let okCount = 0;
      const failed = [];
      const unverified = [];
      for (const jid of targets) {
        // Channels only accept posts from their admins. Baileys' relay
        // accepts a forward even when the bot is NOT an admin and WhatsApp
        // then silently drops it — counting that as success produced a fake
        // ✅ (reported by the owner 2026-11-20). Check the bot's role first.
        if (jid.endsWith('@newsletter')) {
          let role = null;
          try {
            const meta = await sock.newsletterMetadata('jid', jid);
            role = meta?.viewer_metadata?.role || null;
          } catch { /* role unknown — still send, but mark it unverified */ }
          if (role && role !== 'ADMIN' && role !== 'OWNER') {
            failed.push(`${jid} (bot is channel mein admin nahi hai — pehle bot number ko is channel ka admin banao)`);
            continue;
          }
          if (!role) unverified.push(jid);
        }
        try {
          await sock.sendMessage(jid, { forward: forwardMsg });
          okCount++;
          rememberChannel(jid);
        } catch (e) {
          failed.push(jid);
          console.error('ffw forward failed to', jid, e?.message || e);
        }
      }

      let out = okCount
        ? `✅ *Forwarded* (${mType.replace('Message', '')}) to *${okCount}* chat${okCount === 1 ? '' : 's'} — no download needed.`
        : '❌ *Forward nahi hua.*';
      if (unverified.length) out += `\n⚠️ In channels ka admin check nahi ho saka: ${unverified.join(', ')} — channel mein ja kar confirm kar lo; agar bot admin na ho to post nahi hota.`;
      if (failed.length) out += `\n❌ Failed: ${failed.join(', ')}`;
      if (bad.length) out += `\n⚠️ Skipped invalid: ${bad.join(', ')}`;
      out += '\n> *POWERED BY ABIX LAB*';
      return await reply(out);
    } catch (err) {
      console.error('ffw error:', err);
      return await reply('❌ Forward failed. Please try again.\n> *POWERED BY ABIX LAB*');
    }
  },
};

