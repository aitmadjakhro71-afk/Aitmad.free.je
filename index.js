const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    downloadContentFromMessage,
    jidNormalizedUser
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const util = require('util');
const execAsync = util.promisify(exec);

// ==================== BOT CONFIGURATION & STATE ====================
const STATE_FILE = './bot_state.json';

const defaultConfig = {
    prefix: '.',
    botName: 'Aitmad',
    ownerName: 'Aitmad',
    mode: 'Public', // Public | Self
    channelUrl: 'https://whatsapp.com/channel/0029Vb9IEavFi8xUGtXO5K2p',
    repoUrl: 'https://github.com/Aitmad-jakhro',
    defaultNumber: '923213512243',
    ownerNumbers: ['923213512243'],
    premiumUsers: ['923213512243'],
    maxCacheSize: 500,
    autoRead: true,
    autoTypingOnly: true,
    autoReact: true,
    autoStatusView: true,
    antiDelete: true,
    autoViewOnce: true,
    antiBot: false,
    antiHijack: false,
    antiBadword: false,
    badwords: ['bc', 'mc', 'gali'],
    antilinkGroups: [],
    welcomeGroups: [],
    goodbyeGroups: [],
    warnings: {},
    afk: { enabled: false, reason: 'Abhi busy hoon.', since: 0 }
};

function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            return { ...defaultConfig, ...saved };
        }
    } catch (_) {}
    return { ...defaultConfig };
}

const config = loadState();

function saveState() {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(config, null, 2));
    } catch (_) {}
}

const botStartTime = Date.now();
// Process-local health counters. They intentionally do not alter persisted bot config.
const healthStats = { commandsRun: 0, errorCount: 0, reconnectCount: 0 };
const messageStore = new Map();
const viewOnceStore = new Map();
const lastViewOnceByChat = new Map();
const activeSockets = new Map();
const reconnectTimers = new Map();

// ==================== HELPER UTILITIES ====================
function setBoundedCache(map, key, value, maxSize = config.maxCacheSize) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > maxSize) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
    }
}

function formatDuration(totalSeconds) {
    const sec = Math.max(0, Math.floor(totalSeconds));
    const days = Math.floor(sec / 86400);
    const hours = Math.floor((sec % 86400) / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const remSec = sec % 60;
    return `${days}d ${hours}h ${mins}m ${remSec}s`;
}

function getNum(jid) {
    return String(jid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function isOwner(jid, msg) {
    if (msg?.key?.fromMe) return true;
    const num = getNum(jid);
    return config.ownerNumbers.includes(num);
}

function isPremium(jid, msg) {
    if (isOwner(jid, msg)) return true;
    return config.premiumUsers.includes(getNum(jid));
}

function getOwnerJid() {
    const primary = config.ownerNumbers[0] || config.defaultNumber;
    return `${primary}@s.whatsapp.net`;
}

function isOwnBotMessage(msg, sock) {
    if (msg?.key?.fromMe === true) return true;
    const remote = jidNormalizedUser(msg?.key?.remoteJid || '');
    const participant = jidNormalizedUser(msg?.key?.participant || '');
    const ownJids = new Set();
    for (const activeSock of activeSockets.values()) {
        const ownId = activeSock?.user?.id;
        if (ownId) ownJids.add(jidNormalizedUser(ownId));
    }
    if (sock?.user?.id) ownJids.add(jidNormalizedUser(sock.user.id));
    return Boolean(remote && ownJids.has(remote) || participant && ownJids.has(participant));
}

function normalizeMediaPayload(mediaMessage) {
    if (!mediaMessage || typeof mediaMessage !== 'object') return mediaMessage;
    const clone = { ...mediaMessage };
    if (clone.mediaKey && typeof clone.mediaKey === 'object' && !Buffer.isBuffer(clone.mediaKey) && !(clone.mediaKey instanceof Uint8Array)) {
        if (typeof clone.mediaKey.base64 === 'string') {
            clone.mediaKey = Buffer.from(clone.mediaKey.base64, 'base64');
        } else if (Array.isArray(Object.values(clone.mediaKey))) {
            const vals = Object.values(clone.mediaKey).filter(v => typeof v === 'number');
            if (vals.length) clone.mediaKey = Buffer.from(vals);
        }
    }
    return clone;
}

async function fetchMediaBuffer(mediaMessage, mediaType) {
    const normalized = normalizeMediaPayload(mediaMessage);
    const stream = await downloadContentFromMessage(normalized, mediaType);
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function unwrapMessageContent(content) {
    let current = content;
    while (current) {
        if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
        else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
        else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
        else if (current.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message;
        else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
        else break;
    }
    return current;
}

function deepUnwrapMessage(m) {
    if (!m) return null;
    let current = m;
    for (let i = 0; i < 8; i++) {
        if (current?.ephemeralMessage?.message) current = current.ephemeralMessage.message;
        else if (current?.viewOnceMessage?.message) current = current.viewOnceMessage.message;
        else if (current?.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
        else if (current?.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message;
        else if (current?.deviceSentMessage?.message) current = current.deviceSentMessage.message;
        else if (current?.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
        else if (current?.editedMessage?.message) current = current.editedMessage.message;
        else break;
    }
    return current;
}

function findMediaInObject(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 10) return null;

    if (obj.imageMessage && typeof obj.imageMessage === 'object') {
        return { type: 'image', media: obj.imageMessage };
    }
    if (obj.videoMessage && typeof obj.videoMessage === 'object') {
        return { type: 'video', media: obj.videoMessage };
    }
    if (obj.audioMessage && typeof obj.audioMessage === 'object') {
        return { type: 'audio', media: obj.audioMessage };
    }

    for (const [k, v] of Object.entries(obj)) {
        if (k === 'contextInfo') continue;
        if (v && typeof v === 'object') {
            const found = findMediaInObject(v, depth + 1);
            if (found) return found;
        }
    }
    return null;
}

function hasViewOnceMarker(msgContent) {
    if (!msgContent || typeof msgContent !== 'object') return false;
    try {
        const rawStr = JSON.stringify(msgContent);
        if (
            /"viewOnce"\s*:\s*true/i.test(rawStr) ||
            /"isViewOnce"\s*:\s*true/i.test(rawStr) ||
            /viewOnceMessage/i.test(rawStr) ||
            /viewOnceMessageV2/i.test(rawStr) ||
            /viewOnceMessageV2Extension/i.test(rawStr) ||
            /is_view_once/i.test(rawStr) ||
            /view_once/i.test(rawStr)
        ) {
            return true;
        }
    } catch (_) {}

    const unwrapped = deepUnwrapMessage(msgContent);
    const mediaInfo = findMediaInObject(unwrapped || msgContent);
    return Boolean(
        mediaInfo?.media?.viewOnce === true ||
        mediaInfo?.media?.contextInfo?.isViewOnce === true
    );
}

function extractViewOncePayload(msgContent, allowAnyMedia = false) {
    if (!msgContent || typeof msgContent !== 'object') return null;
    const isVO = allowAnyMedia || hasViewOnceMarker(msgContent);
    if (!isVO) return null;

    const unwrapped = deepUnwrapMessage(msgContent);
    return findMediaInObject(unwrapped) || findMediaInObject(msgContent);
}

const autoDeliveredViewOnceIds = new Set();

function markViewOnceAutoDelivered(id) {
    if (!id) return;
    autoDeliveredViewOnceIds.add(id);
    if (autoDeliveredViewOnceIds.size > config.maxCacheSize * 2) {
        const first = autoDeliveredViewOnceIds.values().next().value;
        autoDeliveredViewOnceIds.delete(first);
    }
}

const forwardedViewOnceOutIds = new Set();

function markForwardedViewOnceOutId(id) {
    if (!id) return;
    forwardedViewOnceOutIds.add(id);
    if (forwardedViewOnceOutIds.size > config.maxCacheSize * 2) {
        const first = forwardedViewOnceOutIds.values().next().value;
        forwardedViewOnceOutIds.delete(first);
    }
}

async function cacheViewOnceMessage(msg, sock) {
    if (!msg?.key?.id || !msg?.message) return null;
    if (forwardedViewOnceOutIds.has(msg.key.id)) return null;

    const payload = extractViewOncePayload(msg.message, false);
    if (!payload?.media || !payload?.type) return null;

    try {
        if (!hasDownloadableMedia(payload.media)) {
            console.warn('[VIEW-ONCE SKIP] Missing url/directPath or mediaKey for id:', msg.key.id, 'keys:', Object.keys(payload.media || {}));
            return null;
        }

        const buffer = await fetchMediaBuffer(payload.media, payload.type);
        if (!buffer || !buffer.length) {
            console.warn('[VIEW-ONCE EMPTY BUFFER] id:', msg.key.id, 'type:', payload.type);
            return null;
        }

        const senderJid = msg.key.participant || msg.key.remoteJid;
        const chatJid = msg.key.remoteJid;
        const isGroup = String(chatJid || '').endsWith('@g.us');

        const isFromMe = Boolean(msg.key.fromMe);
        const entry = {
            id: msg.key.id,
            fromMe: isFromMe,
            type: payload.type, // 'image' | 'video' | 'audio'
            buffer,
            caption: payload.media.caption || '',
            mimetype: payload.media.mimetype || null,
            ptt: payload.type === 'audio' ? (payload.media.ptt !== false) : false,
            senderJid,
            senderNum: getNum(senderJid),
            chatJid,
            chatNum: getNum(chatJid),
            isGroup,
            cachedAt: Date.now()
        };

        setBoundedCache(viewOnceStore, msg.key.id, entry);
        if (chatJid && !isFromMe) {
            setBoundedCache(lastViewOnceByChat, chatJid, entry);
        } else if (chatJid && !lastViewOnceByChat.has(chatJid)) {
            setBoundedCache(lastViewOnceByChat, chatJid, entry);
        }
        return entry;
    } catch (err) {
        healthStats.errorCount += 1;
        console.error('[VIEW-ONCE CACHE ERROR]', err?.message || err, 'id:', msg.key.id, 'type:', payload.type);
        return null;
    }
}

function hasDownloadableMedia(media) {
    if (!media || typeof media !== 'object') return false;
    const hasLocation = Boolean(media.url || media.directPath);
    const hasKey = Boolean(media.mediaKey);
    return hasLocation && hasKey;
}

async function resolveViewOnceEntry(msg, remoteJid, senderJid, isGroup) {
    const ctx = getDeepContextInfo(msg);
    let cached = ctx?.stanzaId ? viewOnceStore.get(ctx.stanzaId) : null;

    if (!cached && ctx?.stanzaId) {
        for (const [k, v] of viewOnceStore.entries()) {
            if (k.endsWith(ctx.stanzaId) || ctx.stanzaId.endsWith(k)) {
                cached = v;
                break;
            }
        }
    }

    if (!cached && ctx?.stanzaId && messageStore.has(ctx.stanzaId)) {
        const storedMsg = messageStore.get(ctx.stanzaId);
        const voPayload = extractViewOncePayload(storedMsg?.message, true);
        if (voPayload?.media && voPayload?.type && hasDownloadableMedia(voPayload.media)) {
            try {
                const buffer = await fetchMediaBuffer(voPayload.media, voPayload.type);
                if (buffer && buffer.length) {
                    const storedSender = storedMsg.key.participant || storedMsg.key.remoteJid;
                    cached = {
                        id: ctx.stanzaId,
                        type: voPayload.type,
                        buffer,
                        caption: voPayload.media.caption || '',
                        mimetype: voPayload.media.mimetype || null,
                        ptt: voPayload.type === 'audio' ? (voPayload.media.ptt !== false) : false,
                        senderJid: storedSender,
                        senderNum: getNum(storedSender),
                        chatJid: remoteJid,
                        chatNum: getNum(remoteJid),
                        isGroup,
                        cachedAt: Date.now()
                    };
                    setBoundedCache(viewOnceStore, ctx.stanzaId, cached);
                    if (remoteJid) setBoundedCache(lastViewOnceByChat, remoteJid, cached);
                }
            } catch (_) {}
        }
    }

    if (!cached && ctx?.quotedMessage) {
        const voPayload = extractViewOncePayload(ctx.quotedMessage, true);
        if (voPayload?.media && voPayload?.type && hasDownloadableMedia(voPayload.media)) {
            try {
                const buffer = await fetchMediaBuffer(voPayload.media, voPayload.type);
                if (buffer && buffer.length) {
                    const quotedSender = ctx.participant || senderJid;
                    cached = {
                        id: ctx.stanzaId || `quoted_${Date.now()}`,
                        type: voPayload.type,
                        buffer,
                        caption: voPayload.media.caption || '',
                        mimetype: voPayload.media.mimetype || null,
                        ptt: voPayload.type === 'audio' ? (voPayload.media.ptt !== false) : false,
                        senderJid: quotedSender,
                        senderNum: getNum(quotedSender),
                        chatJid: remoteJid,
                        chatNum: getNum(remoteJid),
                        isGroup,
                        cachedAt: Date.now()
                    };
                    if (ctx.stanzaId) setBoundedCache(viewOnceStore, ctx.stanzaId, cached);
                    if (remoteJid) setBoundedCache(lastViewOnceByChat, remoteJid, cached);
                }
            } catch (_) {}
        }
    }

    // Fallback 1: latest incoming (!fromMe) View-Once message in this exact chat
    if (!cached) {
        const chatIncoming = Array.from(viewOnceStore.values())
            .reverse()
            .find(item => item.chatJid === remoteJid && !item.fromMe);
        if (chatIncoming) cached = chatIncoming;
    }

    // Fallback 2: latest View-Once message in this exact chat
    if (!cached && lastViewOnceByChat.has(remoteJid)) {
        cached = lastViewOnceByChat.get(remoteJid);
    }

    // Fallback 3: match by sender number in viewOnceStore
    if (!cached && ctx?.participant) {
        const qNum = getNum(ctx.participant);
        const all = Array.from(viewOnceStore.values()).reverse();
        cached = all.find(item => item.senderNum === qNum && !item.fromMe) || all.find(item => item.senderNum === qNum) || null;
    }

    // Fallback 4: latest incoming (!fromMe) cached View-Once message overall
    if (!cached && viewOnceStore.size > 0) {
        const all = Array.from(viewOnceStore.values()).reverse();
        cached = all.find(item => !item.fromMe) || all[0];
    }

    if (cached) {
        console.log('[VV RESOLVED]', {
            id: cached.id,
            fromMe: cached.fromMe,
            type: cached.type,
            chatJid: cached.chatJid,
            requestedIn: remoteJid
        });
    }

    return cached;
}

async function sendWithQuoteFallback(sock, jid, content, quotedMsg) {
    try {
        if (quotedMsg) {
            return await sock.sendMessage(jid, content, { quoted: quotedMsg });
        }
    } catch (_) {}
    return await sock.sendMessage(jid, content);
}

async function forwardViewOnceToChat(sock, entry, targetChatJid = null, quotedMsg = null) {
    const destination = targetChatJid || entry.chatJid || getOwnerJid();

    const metaLines = [
        `🔓 *View-Once Unlocked*`,
        `👤 *From:* @${entry.senderNum}`
    ];
    if (entry.caption) {
        metaLines.push(`📝 *Caption:* ${entry.caption}`);
    }
    const headerText = metaLines.join('\n');

    let sent = null;
    if (entry.type === 'image') {
        sent = await sendWithQuoteFallback(sock, destination, {
            image: entry.buffer,
            caption: headerText,
            mentions: [entry.senderJid]
        }, quotedMsg);
    } else if (entry.type === 'video') {
        sent = await sendWithQuoteFallback(sock, destination, {
            video: entry.buffer,
            caption: headerText,
            mentions: [entry.senderJid]
        }, quotedMsg);
    } else if (entry.type === 'audio') {
        const mime = entry.mimetype && entry.mimetype.includes('audio/')
            ? entry.mimetype
            : 'audio/ogg; codecs=opus';
        sent = await sendWithQuoteFallback(sock, destination, {
            audio: entry.buffer,
            mimetype: mime,
            ptt: true
        }, quotedMsg);
    }
    if (sent?.key?.id) {
        markForwardedViewOnceOutId(sent.key.id);
    }
    return sent;
}

function getQuotedMessage(msg) {
    const ctx =
        msg.message?.extendedTextMessage?.contextInfo ||
        msg.message?.imageMessage?.contextInfo ||
        msg.message?.videoMessage?.contextInfo ||
        msg.message?.audioMessage?.contextInfo ||
        msg.message?.documentMessage?.contextInfo ||
        msg.message?.stickerMessage?.contextInfo ||
        {};
    return {
        stanzaId: ctx.stanzaId || null,
        participant: ctx.participant || null,
        mentionedJid: ctx.mentionedJid || [],
        quotedMessage: ctx.quotedMessage || null
    };
}

function extractTargetJids(msg, args, text) {
    const ctx = getQuotedMessage(msg);
    const targets = new Set();
    if (ctx.mentionedJid?.length) {
        ctx.mentionedJid.forEach(j => targets.add(jidNormalizedUser(j)));
    }
    if (ctx.participant) {
        targets.add(jidNormalizedUser(ctx.participant));
    }
    for (const arg of args) {
        const clean = arg.replace(/[^0-9]/g, '');
        if (clean.length >= 8 && clean.length <= 15) {
            targets.add(`${clean}@s.whatsapp.net`);
        }
    }
    return Array.from(targets);
}

async function getGroupContext(sock, remoteJid, senderJid) {
    const meta = await sock.groupMetadata(remoteJid);
    const botJid = jidNormalizedUser(sock.user?.id || '');
    const senderNorm = jidNormalizedUser(senderJid);
    const admins = meta.participants
        .filter(p => p.admin === 'admin' || p.admin === 'superadmin')
        .map(p => jidNormalizedUser(p.id));
    return {
        meta,
        botJid,
        isBotAdmin: admins.includes(botJid),
        isSenderAdmin: admins.includes(senderNorm),
        admins
    };
}

// ==================== EXTERNAL API HELPERS ====================
async function searchYouTube(query, limit = 5) {
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    const response = await axios.get(searchUrl, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept-Language': 'en-US,en;q=0.9'
        },
        timeout: 15000
    });
    const match = response.data.match(/var ytInitialData = (\{.*?\});<\/script>/);
    if (!match?.[1]) return [];
    const data = JSON.parse(match[1]);
    const contents = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const results = [];
    for (const section of contents) {
        for (const item of section?.itemSectionRenderer?.contents || []) {
            const v = item?.videoRenderer;
            if (v?.videoId) {
                results.push({
                    videoId: v.videoId,
                    title: v.title?.runs?.map(r => r.text).join('') || 'YouTube Video',
                    duration: v.lengthText?.simpleText || 'N/A',
                    channel: v.ownerText?.runs?.[0]?.text || 'YouTube',
                    url: `https://www.youtube.com/watch?v=${v.videoId}`
                });
                if (results.length >= limit) return results;
            }
        }
    }
    return results;
}

async function getCobaltMedia(url, isAudio = false) {
    try {
        const payload = isAudio
            ? { url, downloadMode: 'audio', audioFormat: 'mp3' }
            : { url, videoQuality: '720' };
        const res = await axios.post('https://api.cobalt.tools/', payload, {
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
            timeout: 20000
        });
        if (res.data?.url) return res.data.url;
    } catch (_) {}

    try {
        const res = await axios.post('https://api.cobalt.tools/api/json', {
            url,
            isAudioOnly: isAudio,
            vQuality: '720'
        }, {
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
            timeout: 20000
        });
        if (res.data?.url) return res.data.url;
    } catch (_) {}

    return null;
}

async function uploadToCatbox(buffer, filename = 'file.bin') {
    const boundary = '----AitmadBoundary' + Date.now();
    const header = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="reqtype"\r\n\r\nfileupload\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="fileToUpload"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
    );
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = Buffer.concat([header, buffer, footer]);
    const res = await axios.post('https://catbox.moe/user/api.php', body, {
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        timeout: 25000
    });
    return String(res.data || '').trim();
}

function safeMathEval(expr) {
    const cleaned = expr.replace(/[^0-9+\-*/().%\s^]/g, '').replace(/\^/g, '**');
    if (!cleaned.trim()) throw new Error('Invalid expression');
    // eslint-disable-next-line no-new-func
    const val = Function(`"use strict"; return (${cleaned})`)();
    if (typeof val !== 'number' || !Number.isFinite(val)) throw new Error('Math error');
    return val;
}

async function fetchTtsAudioBuffer(text, lang = 'ur') {
    const cleanText = String(text || '').trim().slice(0, 200);
    if (!cleanText) throw new Error('Empty TTS text');

    const endpoints = [
        `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(cleanText)}&tl=${encodeURIComponent(lang)}&client=tw-ob`,
        `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(cleanText)}&tl=en&client=tw-ob`,
        `https://api.streamelements.com/kappa/v2/speech?voice=Brian&text=${encodeURIComponent(cleanText)}`
    ];

    for (const url of endpoints) {
        try {
            const res = await axios.get(url, {
                responseType: 'arraybuffer',
                timeout: 15000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
                    'Referer': 'https://translate.google.com/'
                }
            });
            const buf = Buffer.from(res.data);
            const contentType = String(res.headers?.['content-type'] || '').toLowerCase();
            if (buf.length > 500 && !contentType.includes('text/html') && !contentType.includes('application/json')) {
                return buf;
            }
        } catch (_) {}
    }

    throw new Error('All TTS endpoints failed');
}

function getDeepContextInfo(msg) {
    const raw = msg?.message || {};
    const unwrapped = deepUnwrapMessage(raw) || raw;
    for (const key of Object.keys(unwrapped)) {
        if (unwrapped[key]?.contextInfo) {
            return unwrapped[key].contextInfo;
        }
    }
    for (const key of Object.keys(raw)) {
        if (raw[key]?.contextInfo) {
            return raw[key].contextInfo;
        }
    }
    return {};
}

async function clearBotSessionChatsAndCache(sock) {
    messageStore.clear();
    viewOnceStore.clear();
    lastViewOnceByChat.clear();

    let tmpDeleted = 0;
    try {
        if (fs.existsSync('/tmp')) {
            const files = fs.readdirSync('/tmp');
            for (const f of files) {
                if (f.startsWith('in_') || f.startsWith('out_') || f.startsWith('st_') || f.startsWith('img_') || f.startsWith('tts_')) {
                    try {
                        fs.unlinkSync(path.join('/tmp', f));
                        tmpDeleted += 1;
                    } catch (_) {}
                }
            }
        }
    } catch (_) {}

    let chatsCleaned = 0;
    // Clean chats for every currently connected bot session without touching auth files/credentials.
    const socketsToClean = new Set([sock, ...activeSockets.values()].filter(Boolean));
    for (const sessionSock of socketsToClean) {
        try {
            if (typeof sessionSock.chatModify !== 'function' ||
                typeof sessionSock.groupFetchAllParticipating !== 'function') continue;
            const groups = await sessionSock.groupFetchAllParticipating().catch(() => ({}));
            for (const jid of Object.keys(groups || {})) {
                try {
                    await sessionSock.chatModify({ delete: true, lastMessages: [] }, jid);
                    chatsCleaned += 1;
                    await new Promise(resolve => setTimeout(resolve, 250));
                } catch (err) {
                    healthStats.errorCount += 1;
                    console.error('[CHAT CLEANUP ERROR]', err?.message || err);
                }
            }
        } catch (err) {
            healthStats.errorCount += 1;
            console.error('[SESSION CLEANUP ERROR]', err?.message || err);
        }
    }

    return { tmpDeleted, chatsCleaned };
}

// ==================== MENU BUILDER (ALL 116 COMMANDS) ====================
function buildMenuText() {
    const uptime = formatDuration((Date.now() - botStartTime) / 1000);
    return `╭━━━〔 👑 *${config.botName}* 〕━━━┈⊷
┃ 👤 *Owner:* ${config.ownerName}
┃ 🌍 *Mode:* ${config.mode}  •  ⚡ *Prefix:* ${config.prefix}
┃ ⏱️ *Uptime:* ${uptime}
┃ 🔗 *Channel:* ${config.channelUrl}
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐂𝐎𝐑𝐄 〕━━━┈⊷
┃ *.menu*
┃ *.ping*
┃ *.alive*
┃ *.owner*
┃ *.runtime*
┃ *.repo*
┃ *.info*
┃ *.pair*
┃ *.sessions*
┃ *.health*
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐆𝐑𝐎𝐔𝐏 𝐀𝐃𝐌𝐈𝐍 〕━━━┈⊷
┃ *.add*
┃ *.kick*
┃ *.ban*
┃ *.unban*
┃ *.promote*
┃ *.demote*
┃ *.mute*
┃ *.unmute*
┃ *.tagall*
┃ *.hidetag*
┃ *.antilink*
┃ *.welcome*
┃ *.goodbye*
┃ *.setdesc*
┃ *.setname*
┃ *.linkgc*
┃ *.listadmin*
┃ *.warn*
┃ *.resetwarn*
┃ *.demoteall*
┃ *.kickall*
┃ *.groupinfo*
┃ *.revoke*
┃ *.setpp*
┃ *.del*  (single message)
┃ *.delete*  (owner cache/temp/session cleanup)
┃ *.open*
┃ *.close*
┃ *.approveall*
┃ *.declineall*
┃ *.disappearing*
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐃𝐎𝐖𝐍𝐋𝐎𝐀𝐃𝐄𝐑𝐒 〕━━━┈⊷
┃ *.mp3*
┃ *.mp4*
┃ *.play*
┃ *.song*
┃ *.tt*
┃ *.ig*
┃ *.fb*
┃ *.x*
┃ *.yts*
┃ *.status*
┃ *.dp*
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐓𝐎𝐎𝐋𝐒 〕━━━┈⊷
┃ *.sticker*
┃ *.toimg*
┃ *.tourl*
┃ *.tovn*
┃ *.tomp3*
┃ *.qr*
┃ *.readqr*
┃ *.translate*
┃ *.weather*
┃ *.define*
┃ *.calc*
┃ *.shorturl*
┃ *.ssweb*
┃ *.nobg*
┃ *.remini*
┃ *.upscale*
┃ *.emojimix*
┃ *.toanime*
┃ *.tiktokstalk*
┃ *.igstalk*
┃ *.ghstalk*
┃ *.sp*
┃ *.tginfo*
┃ *.ff*
┃ *.vv*
┃ *.qc*
┃ *.afk*
┃ *.getpp*
┃ *.lyrics*
┃ *.currency*
┃ *.gitdl*
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐂𝐇𝐀𝐍𝐍𝐄𝐋 〕━━━┈⊷
┃ *.arc*
┃ *.follow* 👑
┃ *.unfollow* 👑
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐅𝐔𝐍 〕━━━┈⊷
┃ *.joke*
┃ *.trivia*
┃ *.truth*
┃ *.dare*
┃ *.roast*
┃ *.ship*
┃ *.coinflip*
┃ *.dice*
┃ *.riddle*
┃ *.8ball*
┃ *.compliment*
┃ *.motivate*
┃ *.shayari*
┃ *.goodnight*
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐀𝐍𝐈𝐌𝐄 〕━━━┈⊷
┃ *.anime*
┃ *.waifu*
┃ *.neko*
┃ *.animeinfo*
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐏𝐑𝐎𝐓𝐄𝐂𝐓𝐈𝐎𝐍 〕━━━┈⊷
┃ *.antidelete*
┃ *.antibot*
┃ *.antihijack*
┃ *.antibadword*
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐎𝐖𝐍𝐄𝐑 〕━━━┈⊷
┃ *.broadcast*
┃ *.restart*
┃ *.premium*
┃ *.delprem*
┃ *.addowner*
┃ *.delowner*
┃ *.prefix*
┃ *.public*
┃ *.self*
┃ *.mode*
┃ *.autoread*
┃ *.autotyping*
┃ *.autoreact*
┃ *.setbio*
┃ *.block*
┃ *.unblock*
┃ *.blocklist*
╰━━━━━━━━━━━━━━━━━━┈⊷

╭━━━〔 ◆ 𝐕𝐄𝐑𝐈𝐅𝐈𝐄𝐃 〕━━━┈⊷
┃ *.renewedhelp*
┃ *.newmenu*
┃ *.catfact*
┃ *.dog*
┃ *.ghibli*
┃ *.tts*
┃ *.logo*
┃ *.thumbnail*
┃ *.channelreact*
╰━━━━━━━━━━━━━━━━━━┈⊷

_— 𝐀𝐢𝐭𝐦𝐚𝐝 • Made by 𝐀𝐢𝐭𝐦𝐚𝐝_`;
}

// ==================== STATIC FUN DATA ====================
const JOKES = [
    'Teacher: Tumhara homework kahan hai? Student: Sir, bijli chali gayi thi aur candle jalane gaya to hawa chal gayi!',
    'Doctor: Aapko aaram ki zaroorat hai, neend ki goli de raha hoon. Patient: Kab khani hai? Doctor: Khud nahi khani, biwi ko khilani hai!',
    'Wi-Fi ka signal aur rishtedaron ka pyaar — dono door se hi ache lagte hain!'
];
const TRUTHS = [
    'Aaj tak sabse bara jhoot kaunsa bola hai?',
    'Aapka sabse pehla crush kaun tha?',
    'Phone mein aisi kaunsi photo hai jo kisi ko nahi dikha sakte?'
];
const DARES = [
    'Apne status par likho: "Main aaj sab ko party de raha hoon!" 10 minute ke liye.',
    'Group mein kisi ek member ki tareef mein 3 lines likho.',
    'Apni last gallery photo ki description bina dikhaye batao.'
];
const ROASTS = [
    'Tumhari shakal dekh kar phone ka Face ID bhi bolta hai: "Bhai password hi daal de!"',
    'Itni overacting mat karo, Oscar walon ne abhi tak tumhara number block kiya hua hai.',
    'Dimagh tumhara bilkul brand new hai — kyunki aaj tak istemal hi nahi hua!'
];
const RIDDLES = [
    { q: 'Woh kaunsi cheez hai jo jitni zyada sukhti hai utni zyada geeli hoti jati hai?', a: 'Towel (Tauliya)' },
    { q: 'Woh kya hai jo aapka hai lekin doosre log aap se zyada istemal karte hain?', a: 'Aapka Naam' },
    { q: 'Aisi kaunsi cheez hai jo tootne ke baad hi kaam aati hai?', a: 'Anda (Egg)' }
];
const EIGHT_BALL = [
    '🎱 Ji haan, bilkul!',
    '🎱 Mujhe lagta hai haan.',
    '🎱 Abhi kuch kehna mushkil hai, dobara poochein.',
    '🎱 Bilkul nahi!',
    '🎱 Is par bharosa na karein.'
];
const COMPLIMENTS = [
    '✨ Aapki vibe bohat positive aur kamaal ki hai!',
    '🌟 Aap jitne smart hain utne hi ache insaan bhi hain.',
    '💫 Aapki maujoodgi se mehfil mein jaan aa jati hai!'
];
const MOTIVATIONS = [
    '🔥 Mushkilein sirf unhi ke hisse mein aati hain jo unhein jeetne ka hausla rakhte hain.',
    '🚀 Chote qadam roz uthao, manzil khud ba khud qareeb aa jayegi.',
    '💪 Haar tab hoti hai jab aap koshish karna chhor dete hain.'
];
const SHAYARIS = [
    '🌹 Sitare to bohat hain aasman mein, magar chand jaisa koi nahi;\nLog to bohat hain is jahan mein, magar aap jaisa koi nahi.',
    '💫 Waqt ke saath sab badal jata hai,\nBas kuch yaadein hamesha dil mein reh jati hain.',
    '🌙 Khamoshi bhi ek zubaan hoti hai,\nHar baat lafzon mein bayan nahi hoti.'
];

// ==================== MAIN BOT FUNCTION ====================
async function startBot(sessionFolder = 'auth_info_main', customNumber = null, requesterJid = null, mainSock = null) {
    if (activeSockets.has(sessionFolder)) {
        return activeSockets.get(sessionFolder);
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionFolder);
    const { version } = await fetchLatestBaileysVersion();
    const logger = pino({ level: 'silent' });

    const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        getMessage: async (key) => {
            if (!key?.id) return undefined;
            const fromMsgStore = messageStore.get(key.id)?.message;
            if (fromMsgStore) return fromMsgStore;
            return undefined;
        },
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        markOnlineOnConnect: false,
        syncFullHistory: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 15000
    });

    sock.ev.on('messages.media-update', (mediaUpdates) => {
        for (const u of mediaUpdates || []) {
            console.log('[MEDIA-UPDATE]', { id: u?.key?.id, remoteJid: u?.key?.remoteJid, hasMedia: Boolean(u?.media) });
        }
    });

    activeSockets.set(sessionFolder, sock);
    sock.ev.on('creds.update', saveCreds);

    // Pairing Code Authentication
    if (!sock.authState.creds.registered) {
        const rawNumber = customNumber || config.defaultNumber;
        const phoneNumber = String(rawNumber).replace(/[^0-9]/g, '');
        let pairingCodeRequested = false;
        let pairingAttempts = 0;

        const requestCode = async () => {
            if (pairingCodeRequested || sock.authState.creds.registered || activeSockets.get(sessionFolder) !== sock) return;
            pairingAttempts += 1;
            try {
                const rawCode = await sock.requestPairingCode(phoneNumber);
                const code = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode;
                pairingCodeRequested = true;
                console.log(`\n📱 Number: +${phoneNumber}\n🔑 Pairing Code: ${code}\n`);
                if (requesterJid && mainSock) {
                    await mainSock.sendMessage(requesterJid, {
                        text: `✅ *Pairing Code Generated!*\n\n📱 *Number:* +${phoneNumber}\n🔑 *Code:* \`${code}\`\n\n_WhatsApp > Linked Devices > Link with phone number instead mein code enter karein._`
                    });
                }
            } catch (err) {
                if (pairingAttempts < 3 && activeSockets.get(sessionFolder) === sock) {
                    setTimeout(requestCode, 4000);
                } else if (requesterJid && mainSock) {
                    await mainSock.sendMessage(requesterJid, {
                        text: '❌ Pairing code generate nahi ho saka. Dobara try karein.'
                    }).catch(() => {});
                }
            }
        };
        setTimeout(requestCode, 5000);
    }

    // Connection Updates
    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'open') {
            console.log(`✅ ${config.botName} Connected! (${sessionFolder})`);
            if (requesterJid && mainSock) {
                mainSock.sendMessage(requesterJid, {
                    text: `🎉 *Connected!* +${customNumber || config.defaultNumber} par bot active ho gaya hai.`
                }).catch(() => {});
            }
        }
        if (connection === 'close') {
            if (activeSockets.get(sessionFolder) === sock) activeSockets.delete(sessionFolder);
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
            if (isLoggedOut) return;
            if (!reconnectTimers.has(sessionFolder)) {
                healthStats.reconnectCount += 1;
                const timer = setTimeout(() => {
                    reconnectTimers.delete(sessionFolder);
                    startBot(sessionFolder, customNumber, requesterJid, mainSock).catch(() => {});
                }, 5000);
                reconnectTimers.set(sessionFolder, timer);
            }
        }
    });

    // Welcome / Goodbye / AntiHijack Group Participants Listener
    sock.ev.on('group-participants.update', async (ev) => {
        try {
            const { id, participants, action } = ev;
            if (action === 'add' && config.welcomeGroups.includes(id)) {
                for (const user of participants) {
                    await sock.sendMessage(id, {
                        text: `👋 *Welcome @${getNum(user)}!* Group mein khush amdeed.`,
                        mentions: [user]
                    }).catch(() => {});
                }
            } else if (action === 'remove' && config.goodbyeGroups.includes(id)) {
                for (const user of participants) {
                    await sock.sendMessage(id, {
                        text: `👋 *Goodbye @${getNum(user)}!* Allah Hafiz.`,
                        mentions: [user]
                    }).catch(() => {});
                }
            } else if ((action === 'demote' || action === 'remove') && config.antiHijack) {
                const ownerFull = getOwnerJid();
                if (participants.some(p => getNum(p) === getNum(ownerFull))) {
                    await sock.groupParticipantsUpdate(id, [ownerFull], 'promote').catch(() => {});
                }
            }
        } catch (_) {}
    });

    // ==================== UNIFIED 116-COMMAND HANDLER ====================
    async function handleCommand(command, args, remoteJid, msg, rawText, senderJid) {
        const isGroup = remoteJid.endsWith('@g.us');
        const ownerCheck = isOwner(senderJid, msg);
        const reply = (text) => sock.sendMessage(remoteJid, { text }, { quoted: msg });
        const fullArg = rawText.slice(config.prefix.length + command.length).trim();

        // Self mode check
        if (config.mode === 'Self' && !ownerCheck) return;

        switch (command) {
            // ==================== 1. CORE (9) ====================
            case 'menu':
            case 'renewedhelp':
            case 'newmenu': {
                await reply(buildMenuText());
                break;
            }
            case 'ping': {
                const start = Date.now();
                const sent = await reply('🏓 Pinging...');
                const ms = Date.now() - start;
                await sock.sendMessage(remoteJid, {
                    text: `⚡ *Pong!*\n📶 *Speed:* ${ms} ms\n⏱️ *Uptime:* ${formatDuration((Date.now() - botStartTime) / 1000)}`,
                    edit: sent.key
                });
                break;
            }
            case 'alive': {
                await reply(`👑 *${config.botName} is Online!*\n👤 *Owner:* ${config.ownerName}\n🌍 *Mode:* ${config.mode}\n⚡ *Prefix:* ${config.prefix}\n⏱️ *Uptime:* ${formatDuration((Date.now() - botStartTime) / 1000)}`);
                break;
            }
            case 'owner': {
                await reply(`👑 *Owner:* ${config.ownerName}\n📱 *Number:* +${config.ownerNumbers[0]}\n🔗 *Channel:* ${config.channelUrl}`);
                break;
            }
            case 'runtime': {
                await reply(`⏱️ *Runtime:* ${formatDuration((Date.now() - botStartTime) / 1000)}`);
                break;
            }
            case 'repo': {
                await reply(`📦 *Repository:* ${config.repoUrl}\n👑 *Bot:* ${config.botName}`);
                break;
            }
            case 'info': {
                const memMB = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
                await reply(`ℹ️ *Bot Info*\n• Name: ${config.botName}\n• Owner: ${config.ownerName}\n• Mode: ${config.mode}\n• Prefix: ${config.prefix}\n• RAM: ${memMB} MB\n• Cached Msgs: ${messageStore.size}\n• Active Sessions: ${activeSockets.size}`);
                break;
            }
            case 'health': {
                const mem = process.memoryUsage();
                const mb = value => (value / 1024 / 1024).toFixed(1);
                await reply(
                    `🩺 *${config.botName} Health Monitor*\n` +
                    `⏱️ *Uptime:* ${formatDuration((Date.now() - botStartTime) / 1000)}\n` +
                    `⚙️ *Commands Run:* ${healthStats.commandsRun}\n` +
                    `⚠️ *Error Count:* ${healthStats.errorCount}\n` +
                    `🔄 *Reconnect Count:* ${healthStats.reconnectCount}\n` +
                    `📡 *Active Sessions:* ${activeSockets.size}\n` +
                    `⏳ *Pending Reminders:* 0 (no reminder scheduler is configured)\n` +
                    `🧠 *RAM RSS:* ${mb(mem.rss)} MB\n` +
                    `📦 *Heap:* ${mb(mem.heapUsed)} / ${mb(mem.heapTotal)} MB`
                );
                break;
            }
            case 'pair': {
                const targetNumber = String(args[0] || '').replace(/[^0-9]/g, '');
                if (!targetNumber || targetNumber.length < 8 || targetNumber.length > 15) {
                    return reply(`⚠️ Valid number likhein.\nMisaal: \`${config.prefix}pair 923001234567\``);
                }
                const newSessionDir = `auth_info_${targetNumber}`;
                if (activeSockets.has(newSessionDir)) {
                    return reply(`ℹ️ +${targetNumber} ka session pehle se active hai.`);
                }
                await reply(`⏳ +${targetNumber} ke liye pairing code generate ho raha hai...`);
                await startBot(newSessionDir, targetNumber, remoteJid, sock);
                break;
            }
            case 'sessions': {
                const dirs = fs.readdirSync('./').filter(f => f.startsWith('auth_info_'));
                const list = dirs.length ? dirs.map((d, i) => `${i + 1}. ${d} (${activeSockets.has(d) ? '🟢 Online' : '⚪ Saved'})`).join('\n') : 'Koi session nahi mila.';
                await reply(`📂 *Sessions List:*\n${list}`);
                break;
            }

            // ==================== 2. GROUP ADMIN (30) ====================
            case 'add': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf group admins ye command chala sakte hain.');
                if (!grp.isBotAdmin) return reply('⚠️ Pehle bot ko group admin banayein.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Number likhein. Misaal: `.add 923001234567`');
                await sock.groupParticipantsUpdate(remoteJid, targets, 'add');
                await reply(`✅ Member add karne ki request bhej di gayi.`);
                break;
            }
            case 'kick':
            case 'ban': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf group admins ye command chala sakte hain.');
                if (!grp.isBotAdmin) return reply('⚠️ Pehle bot ko group admin banayein.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Kisi member ko mention ya reply karein.');
                await sock.groupParticipantsUpdate(remoteJid, targets, 'remove');
                await reply(`🚫 Member ko group se nikal diya gaya.`);
                break;
            }
            case 'unban': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Number likhein. Misaal: `.unban 923001234567`');
                await sock.groupParticipantsUpdate(remoteJid, targets, 'add').catch(() => {});
                await reply(`✅ Unban / Add attempt mukammal.`);
                break;
            }
            case 'promote': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf admins ke liye.');
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Member ko mention ya reply karein.');
                await sock.groupParticipantsUpdate(remoteJid, targets, 'promote');
                await reply(`👑 Member ko Admin bana diya gaya.`);
                break;
            }
            case 'demote': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf admins ke liye.');
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Admin ko mention ya reply karein.');
                await sock.groupParticipantsUpdate(remoteJid, targets, 'demote');
                await reply(`⬇️ Admin se hata diya gaya.`);
                break;
            }
            case 'mute':
            case 'close': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf admins ke liye.');
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                await sock.groupSettingUpdate(remoteJid, 'announcement');
                await reply(`🔒 Group band (Admins Only) kar diya gaya.`);
                break;
            }
            case 'unmute':
            case 'open': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf admins ke liye.');
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                await sock.groupSettingUpdate(remoteJid, 'not_announcement');
                await reply(`🔓 Group khol (All Members) diya gaya.`);
                break;
            }
            case 'tagall': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf admins ke liye.');
                const mentions = grp.meta.participants.map(p => p.id);
                const note = fullArg || 'Sab members hazir hon!';
                const list = mentions.map(m => `• @${getNum(m)}`).join('\n');
                await sock.sendMessage(remoteJid, { text: `📢 *${note}*\n\n${list}`, mentions }, { quoted: msg });
                break;
            }
            case 'hidetag': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf admins ke liye.');
                const mentions = grp.meta.participants.map(p => p.id);
                await sock.sendMessage(remoteJid, { text: fullArg || '📢 Announcement!', mentions });
                break;
            }
            case 'antilink': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf admins ke liye.');
                const idx = config.antilinkGroups.indexOf(remoteJid);
                if (idx >= 0) config.antilinkGroups.splice(idx, 1);
                else config.antilinkGroups.push(remoteJid);
                saveState();
                await reply(`🔗 *Anti-Link* is group mein ab ${idx < 0 ? '✅ ON' : '❌ OFF'} hai.`);
                break;
            }
            case 'welcome': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const idx = config.welcomeGroups.indexOf(remoteJid);
                if (idx >= 0) config.welcomeGroups.splice(idx, 1);
                else config.welcomeGroups.push(remoteJid);
                saveState();
                await reply(`👋 *Welcome* messages ab ${idx < 0 ? '✅ ON' : '❌ OFF'} hain.`);
                break;
            }
            case 'goodbye': {
                if (!isGroup) return reply('⚠️ Ye command sirf group mein chalti hai.');
                const idx = config.goodbyeGroups.indexOf(remoteJid);
                if (idx >= 0) config.goodbyeGroups.splice(idx, 1);
                else config.goodbyeGroups.push(remoteJid);
                saveState();
                await reply(`👋 *Goodbye* messages ab ${idx < 0 ? '✅ ON' : '❌ OFF'} hain.`);
                break;
            }
            case 'setdesc': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                if (!fullArg) return reply('⚠️ Nayi description likhein.');
                await sock.groupUpdateDescription(remoteJid, fullArg);
                await reply('✅ Group description update ho gayi.');
                break;
            }
            case 'setname': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                if (!fullArg) return reply('⚠️ Naya group naam likhein.');
                await sock.groupUpdateSubject(remoteJid, fullArg);
                await reply(`✅ Group ka naam *${fullArg}* rakh diya gaya.`);
                break;
            }
            case 'linkgc': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                const code = await sock.groupInviteCode(remoteJid);
                await reply(`🔗 *Group Link:*\nhttps://chat.whatsapp.com/${code}`);
                break;
            }
            case 'revoke': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                await sock.groupRevokeInvite(remoteJid);
                await reply('♻️ Group invite link reset kar diya gaya.');
                break;
            }
            case 'listadmin': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                const list = grp.admins.map((a, i) => `${i + 1}. @${getNum(a)}`).join('\n');
                await sock.sendMessage(remoteJid, { text: `👑 *Group Admins:*\n${list}`, mentions: grp.admins }, { quoted: msg });
                break;
            }
            case 'warn': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isSenderAdmin && !ownerCheck) return reply('⚠️ Sirf admins ke liye.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Member ko mention ya reply karein.');
                const target = targets[0];
                const key = `${remoteJid}:${getNum(target)}`;
                config.warnings[key] = (config.warnings[key] || 0) + 1;
                saveState();
                const count = config.warnings[key];
                if (count >= 3 && grp.isBotAdmin) {
                    delete config.warnings[key];
                    saveState();
                    await sock.groupParticipantsUpdate(remoteJid, [target], 'remove').catch(() => {});
                    await sock.sendMessage(remoteJid, { text: `🚫 @${getNum(target)} ko 3 warnings par kick kar diya gaya!`, mentions: [target] });
                } else {
                    await sock.sendMessage(remoteJid, { text: `⚠️ @${getNum(target)} ko warning di gayi (${count}/3).`, mentions: [target] });
                }
                break;
            }
            case 'resetwarn': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Member ko mention ya reply karein.');
                delete config.warnings[`${remoteJid}:${getNum(targets[0])}`];
                saveState();
                await reply('✅ Warnings reset kar di gayin.');
                break;
            }
            case 'demoteall': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!ownerCheck) return reply('⚠️ Sirf bot owner ye command chala sakta hai.');
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                const toDemote = grp.admins.filter(a => a !== grp.botJid && !config.ownerNumbers.includes(getNum(a)));
                if (toDemote.length) await sock.groupParticipantsUpdate(remoteJid, toDemote, 'demote');
                await reply(`⬇️ ${toDemote.length} admins ko demote kar diya gaya.`);
                break;
            }
            case 'kickall': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                if (!ownerCheck) return reply('⚠️ Sirf bot owner ye command chala sakta hai.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                const toKick = grp.meta.participants
                    .map(p => jidNormalizedUser(p.id))
                    .filter(id => id !== grp.botJid && !config.ownerNumbers.includes(getNum(id)));
                if (toKick.length) await sock.groupParticipantsUpdate(remoteJid, toKick, 'remove');
                await reply(`🚫 ${toKick.length} members ko remove kar diya gaya.`);
                break;
            }
            case 'groupinfo': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                await reply(`📋 *Group Info*\n• Name: ${grp.meta.subject}\n• Members: ${grp.meta.participants.length}\n• Admins: ${grp.admins.length}\n• Desc: ${grp.meta.desc || 'None'}`);
                break;
            }
            case 'setpp': {
                const ctx = getQuotedMessage(msg);
                const imgMsg = msg.message?.imageMessage || unwrapMessageContent(ctx.quotedMessage)?.imageMessage;
                if (!imgMsg) return reply('⚠️ Kisi photo ko reply karke `.setpp` likhein.');
                const buf = await fetchMediaBuffer(imgMsg, 'image');
                const target = isGroup ? remoteJid : jidNormalizedUser(sock.user.id);
                await sock.updateProfilePicture(target, buf);
                await reply('✅ Profile picture update ho gayi.');
                break;
            }
            case 'del': {
                const ctx = getQuotedMessage(msg);
                if (!ctx.stanzaId) return reply('⚠️ Jis message ko delete karna hai usay reply karein.');
                await sock.sendMessage(remoteJid, {
                    delete: {
                        remoteJid,
                        fromMe: !ctx.participant,
                        id: ctx.stanzaId,
                        participant: ctx.participant || undefined
                    }
                });
                break;
            }
            case 'approveall':
            case 'declineall': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                const pending = await sock.groupRequestParticipantsList(remoteJid).catch(() => []);
                if (!pending.length) return reply('ℹ️ Koi pending join request nahi hai.');
                const jids = pending.map(p => p.jid);
                await sock.groupRequestParticipantsUpdate(remoteJid, jids, command === 'approveall' ? 'approve' : 'reject');
                await reply(`✅ ${jids.length} requests ${command === 'approveall' ? 'approve' : 'decline'} kar di gayin.`);
                break;
            }
            case 'disappearing': {
                if (!isGroup) return reply('⚠️ Sirf group mein.');
                const grp = await getGroupContext(sock, remoteJid, senderJid);
                if (!grp.isBotAdmin) return reply('⚠️ Bot ko admin banayein.');
                const modeArg = (args[0] || '').toLowerCase();
                const duration = modeArg === 'off' ? 0 : modeArg === '7d' ? 604800 : modeArg === '90d' ? 7776000 : 86400;
                await sock.groupToggleEphemeral(remoteJid, duration);
                await reply(`⏳ Disappearing messages setting update (${duration === 0 ? 'OFF' : duration + 's'}).`);
                break;
            }

            // ==================== 3. DOWNLOADERS (11) ====================
            case 'yts': {
                if (!fullArg) return reply('⚠️ Search query likhein. Misaal: `.yts naat`');
                const list = await searchYouTube(fullArg, 5);
                if (!list.length) return reply('❌ Koi result nahi mila.');
                const txt = list.map((v, i) => `${i + 1}. *${v.title}*\n   ⏱️ ${v.duration} | 🔗 ${v.url}`).join('\n\n');
                await reply(`🔎 *YouTube Search Results:*\n\n${txt}`);
                break;
            }
            case 'mp3':
            case 'song': {
                if (!fullArg) return reply(`⚠️ Song ka naam ya link likhein.\nMisaal: \`${config.prefix}${command} Pasoori\``);
                await reply(`🎵 "${fullArg}" audio download ho raha hai...`);
                try {
                    const ytUrl = fullArg.startsWith('http') ? fullArg : (await searchYouTube(fullArg, 1))[0]?.url;
                    if (!ytUrl) return reply('❌ Song nahi mila.');
                    const dl = await getCobaltMedia(ytUrl, true);
                    if (!dl) return reply(`⚠️ Direct audio link nahi mil saka:\n${ytUrl}`);
                    await sock.sendMessage(remoteJid, { audio: { url: dl }, mimetype: 'audio/mpeg' }, { quoted: msg });
                } catch (_) {
                    await reply('❌ Audio download mein error aaya.');
                }
                break;
            }
            case 'mp4':
            case 'play': {
                if (!fullArg) return reply(`⚠️ Video ka naam ya link likhein.\nMisaal: \`${config.prefix}${command} Motu Patlu\``);
                await reply(`🎬 "${fullArg}" video download ho rahi hai...`);
                try {
                    const info = fullArg.startsWith('http') ? { url: fullArg, title: 'YouTube Video' } : (await searchYouTube(fullArg, 1))[0];
                    if (!info) return reply('❌ Video nahi mili.');
                    const dl = await getCobaltMedia(info.url, false);
                    if (!dl) return reply(`⚠️ Direct stream nahi mili:\n${info.url}`);
                    await sock.sendMessage(remoteJid, { video: { url: dl }, caption: `✅ *${info.title}*` }, { quoted: msg });
                } catch (_) {
                    await reply('❌ Video download mein error aaya.');
                }
                break;
            }
            case 'tt': {
                if (!args[0] || !args[0].includes('tiktok.com')) return reply('⚠️ Sahi TikTok link dein.');
                await reply('⏳ TikTok video download ho rahi hai...');
                try {
                    const res = await axios.get(`https://www.tikwm.com/api/?url=${encodeURIComponent(args[0])}`);
                    const videoUrl = res.data?.data?.play;
                    if (!videoUrl) return reply('❌ Video nahi mil saki.');
                    await sock.sendMessage(remoteJid, { video: { url: videoUrl }, caption: `✅ ${res.data?.data?.title || 'TikTok Video'}` }, { quoted: msg });
                } catch (_) {
                    await reply('❌ TikTok download error.');
                }
                break;
            }
            case 'ig':
            case 'fb':
            case 'x': {
                if (!args[0] || !args[0].startsWith('http')) return reply(`⚠️ Sahi link dein. Misaal: \`${config.prefix}${command} https://...\``);
                await reply('⏳ Media download ho raha hai...');
                const dl = await getCobaltMedia(args[0], false);
                if (!dl) return reply('❌ Is link se media download nahi ho saka.');
                await sock.sendMessage(remoteJid, { video: { url: dl }, caption: `✅ Downloaded via ${config.botName}` }, { quoted: msg });
                break;
            }
            case 'status': {
                const ctx = getQuotedMessage(msg);
                const q = unwrapMessageContent(ctx.quotedMessage);
                if (q?.imageMessage) {
                    const buf = await fetchMediaBuffer(q.imageMessage, 'image');
                    await sock.sendMessage(remoteJid, { image: buf, caption: q.imageMessage.caption || '✅ Status Saved' }, { quoted: msg });
                } else if (q?.videoMessage) {
                    const buf = await fetchMediaBuffer(q.videoMessage, 'video');
                    await sock.sendMessage(remoteJid, { video: buf, caption: q.videoMessage.caption || '✅ Status Saved' }, { quoted: msg });
                } else {
                    await reply('⚠️ Kisi status media ko reply karke `.status` likhein.');
                }
                break;
            }
            case 'dp':
            case 'getpp': {
                const targets = extractTargetJids(msg, args, rawText);
                const target = targets[0] || senderJid;
                try {
                    const ppUrl = await sock.profilePictureUrl(target, 'image');
                    await sock.sendMessage(remoteJid, { image: { url: ppUrl }, caption: `🖼️ DP: @${getNum(target)}`, mentions: [target] }, { quoted: msg });
                } catch (_) {
                    await reply('❌ Profile picture private hai ya available nahi.');
                }
                break;
            }

            // ==================== 4. TOOLS (31) ====================
            case 'vv': {
                const cached = await resolveViewOnceEntry(msg, remoteJid, senderJid, isGroup);

                if (!cached?.buffer) {
                    const ctx = getDeepContextInfo(msg);
                    const qInner = unwrapMessageContent(ctx?.quotedMessage) || ctx?.quotedMessage || null;
                    const qMedia = findMediaInObject(qInner) || findMediaInObject(ctx?.quotedMessage);
                    console.warn('[VV MISS]', {
                        remoteJid,
                        stanzaId: ctx?.stanzaId || null,
                        hasQuotedMessage: Boolean(ctx?.quotedMessage),
                        quotedKeys: ctx?.quotedMessage ? Object.keys(ctx.quotedMessage) : [],
                        quotedInnerKeys: qInner && typeof qInner === 'object' ? Object.keys(qInner) : [],
                        quotedMediaType: qMedia?.type || null,
                        quotedMediaKeys: qMedia?.media ? Object.keys(qMedia.media) : [],
                        viewOnceStoreSize: viewOnceStore.size,
                        lastChatIds: Array.from(lastViewOnceByChat.keys())
                    });
                    if (qMedia?.media && !hasDownloadableMedia(qMedia.media)) {
                        return reply(
                            `⚠️ View-Once *${qMedia.type}* mila, lekin WhatsApp ne quoted message mein \`url\` / \`mediaKey\` nahi bheja (sirf \`${Object.keys(qMedia.media).map(k => k.trim()).join(', ')}\` hain), aur original message store mein cache nahi hua.`
                        );
                    }
                    return reply('⚠️ View-Once photo, video ya voice message nahi mila. Kisi View-Once message ko reply karke `.vv` likhein.');
                }

                try {
                    await forwardViewOnceToChat(sock, cached, remoteJid, msg);
                } catch (err) {
                    healthStats.errorCount += 1;
                    console.error('[VV COMMAND ERROR]', err?.message || err);
                    await reply('❌ View-Once media bhejne mein error aaya.');
                }
                break;
            }
            case 'sticker': {
                const ctx = getQuotedMessage(msg);
                const q = unwrapMessageContent(ctx.quotedMessage);
                const media = msg.message?.imageMessage || q?.imageMessage || msg.message?.videoMessage || q?.videoMessage;
                const isVid = Boolean(msg.message?.videoMessage || q?.videoMessage);
                if (!media) return reply('⚠️ Kisi photo ya short video ko reply karke `.sticker` likhein.');
                const buf = await fetchMediaBuffer(media, isVid ? 'video' : 'image');
                const tmpIn = path.join('/tmp', `in_${Date.now()}.${isVid ? 'mp4' : 'jpg'}`);
                const tmpOut = path.join('/tmp', `out_${Date.now()}.webp`);
                fs.writeFileSync(tmpIn, buf);
                try {
                    await execAsync(`ffmpeg -y -i "${tmpIn}" -vf "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000" -loop 0 -ss 0 -t 6 -an -vsync 0 "${tmpOut}"`);
                    const webp = fs.readFileSync(tmpOut);
                    await sock.sendMessage(remoteJid, { sticker: webp }, { quoted: msg });
                } catch (_) {
                    await reply('⚠️ Sticker banane ke liye server par `ffmpeg` install hona zaroori hai.');
                } finally {
                    if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
                    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
                }
                break;
            }
            case 'toimg': {
                const ctx = getQuotedMessage(msg);
                const st = unwrapMessageContent(ctx.quotedMessage)?.stickerMessage;
                if (!st) return reply('⚠️ Kisi sticker ko reply karke `.toimg` likhein.');
                const buf = await fetchMediaBuffer(st, 'sticker');
                const tmpIn = path.join('/tmp', `st_${Date.now()}.webp`);
                const tmpOut = path.join('/tmp', `img_${Date.now()}.png`);
                fs.writeFileSync(tmpIn, buf);
                try {
                    await execAsync(`ffmpeg -y -i "${tmpIn}" "${tmpOut}"`);
                    await sock.sendMessage(remoteJid, { image: fs.readFileSync(tmpOut), caption: '✅ Converted to Image' }, { quoted: msg });
                } catch (_) {
                    await sock.sendMessage(remoteJid, { image: buf, caption: '✅ Sticker Image' }, { quoted: msg });
                } finally {
                    if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
                    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
                }
                break;
            }
            case 'tovn':
            case 'tomp3': {
                const ctx = getQuotedMessage(msg);
                const q = unwrapMessageContent(ctx.quotedMessage);
                const media = q?.videoMessage || q?.audioMessage;
                if (!media) return reply('⚠️ Kisi audio ya video ko reply karein.');
                const buf = await fetchMediaBuffer(media, q?.videoMessage ? 'video' : 'audio');
                await sock.sendMessage(remoteJid, {
                    audio: buf,
                    mimetype: 'audio/mpeg',
                    ptt: command === 'tovn'
                }, { quoted: msg });
                break;
            }
            case 'tourl': {
                const ctx = getQuotedMessage(msg);
                const q = unwrapMessageContent(ctx.quotedMessage);
                const media = q?.imageMessage || q?.videoMessage || q?.audioMessage || q?.documentMessage;
                if (!media) return reply('⚠️ Kisi media file ko reply karke `.tourl` likhein.');
                const type = q?.imageMessage ? 'image' : q?.videoMessage ? 'video' : q?.audioMessage ? 'audio' : 'document';
                const ext = type === 'image' ? 'jpg' : type === 'video' ? 'mp4' : type === 'audio' ? 'mp3' : 'bin';
                const buf = await fetchMediaBuffer(media, type);
                const url = await uploadToCatbox(buf, `aitmad_${Date.now()}.${ext}`);
                await reply(`🔗 *Direct URL:*\n${url}`);
                break;
            }
            case 'qr': {
                if (!fullArg) return reply('⚠️ Text ya link likhein. Misaal: `.qr https://google.com`');
                const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&data=${encodeURIComponent(fullArg)}`;
                await sock.sendMessage(remoteJid, { image: { url: qrUrl }, caption: `✅ QR Code: ${fullArg}` }, { quoted: msg });
                break;
            }
            case 'readqr': {
                const ctx = getQuotedMessage(msg);
                const img = msg.message?.imageMessage || unwrapMessageContent(ctx.quotedMessage)?.imageMessage;
                if (!img) return reply('⚠️ QR code image ko reply karke `.readqr` likhein.');
                const buf = await fetchMediaBuffer(img, 'image');
                const imgUrl = await uploadToCatbox(buf, `qr_${Date.now()}.png`);
                const res = await axios.get(`https://api.qrserver.com/v1/read-qr-code/?fileurl=${encodeURIComponent(imgUrl)}`);
                const decoded = res.data?.[0]?.symbol?.[0]?.data || 'QR code read nahi ho saka.';
                await reply(`🔍 *QR Result:*\n${decoded}`);
                break;
            }
            case 'translate': {
                const lang = args[0] || 'ur';
                const textToTr = args.slice(1).join(' ');
                if (!textToTr) return reply('⚠️ Misaal: `.translate ur Hello how are you`');
                const res = await axios.get(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(lang)}&dt=t&q=${encodeURIComponent(textToTr)}`);
                const translated = res.data?.[0]?.map(item => item[0]).join('') || 'Translation fail.';
                await reply(`🌐 *Translation (${lang}):*\n${translated}`);
                break;
            }
            case 'weather': {
                const city = fullArg || 'Karachi';
                const res = await axios.get(`https://wttr.in/${encodeURIComponent(city)}?format=3`);
                await reply(`🌦️ *Weather:* ${res.data}`);
                break;
            }
            case 'define': {
                if (!fullArg) return reply('⚠️ Word likhein. Misaal: `.define serendipity`');
                try {
                    const res = await axios.get(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(fullArg)}`);
                    const def = res.data?.[0]?.meanings?.[0]?.definitions?.[0]?.definition || 'Definition nahi mili.';
                    await reply(`📖 *${fullArg}:*\n${def}`);
                } catch (_) {
                    await reply('❌ Word ki definition nahi mili.');
                }
                break;
            }
            case 'calc': {
                if (!fullArg) return reply('⚠️ Hisab likhein. Misaal: `.calc 25 * 4 + 10`');
                try {
                    const ans = safeMathEval(fullArg);
                    await reply(`🧮 *Expression:* ${fullArg}\n✅ *Result:* ${ans}`);
                } catch (_) {
                    await reply('❌ Galat math expression.');
                }
                break;
            }
            case 'shorturl': {
                if (!args[0] || !args[0].startsWith('http')) return reply('⚠️ Sahi URL likhein.');
                const res = await axios.get(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(args[0])}`);
                await reply(`🔗 *Short URL:* ${res.data}`);
                break;
            }
            case 'ssweb': {
                if (!args[0] || !args[0].startsWith('http')) return reply('⚠️ Website URL likhein. Misaal: `.ssweb https://google.com`');
                const ssUrl = `https://image.thum.io/get/width/1200/crop/800/${args[0]}`;
                await sock.sendMessage(remoteJid, { image: { url: ssUrl }, caption: `🖥️ Screenshot: ${args[0]}` }, { quoted: msg });
                break;
            }
            case 'nobg':
            case 'remini':
            case 'upscale':
            case 'toanime': {
                const ctx = getQuotedMessage(msg);
                const img = msg.message?.imageMessage || unwrapMessageContent(ctx.quotedMessage)?.imageMessage;
                if (!img) return reply(`⚠️ Kisi photo ko reply karke \`${config.prefix}${command}\` likhein.`);
                const buf = await fetchMediaBuffer(img, 'image');
                const uploaded = await uploadToCatbox(buf, `img_${Date.now()}.jpg`);
                await reply(`✨ *${command.toUpperCase()}* processing link ready:\n${uploaded}\n_(Note: Advanced AI image filters ke liye external API key config mein add ki ja sakti hai.)_`);
                break;
            }
            case 'emojimix': {
                const parts = fullArg.split('+').map(s => s.trim()).filter(Boolean);
                if (parts.length < 2) return reply('⚠️ Do emojis `+` ke saath likhein. Misaal: `.emojimix 😎+🔥`');
                const cp = (e) => [...e].map(c => c.codePointAt(0).toString(16)).join('-');
                const url = `https://emojik.vercel.app/s/${cp(parts[0])}_${cp(parts[1])}?size=128`;
                await sock.sendMessage(remoteJid, { image: { url }, caption: `${parts[0]} + ${parts[1]}` }, { quoted: msg });
                break;
            }
            case 'ghstalk': {
                if (!args[0]) return reply('⚠️ GitHub username likhein. Misaal: `.ghstalk Aitmad-jakhro`');
                try {
                    const res = await axios.get(`https://api.github.com/users/${encodeURIComponent(args[0])}`);
                    const u = res.data;
                    await reply(`🐙 *GitHub Profile*\n• Name: ${u.name || u.login}\n• Bio: ${u.bio || 'N/A'}\n• Repos: ${u.public_repos}\n• Followers: ${u.followers}\n• URL: ${u.html_url}`);
                } catch (_) {
                    await reply('❌ GitHub user nahi mila.');
                }
                break;
            }
            case 'tiktokstalk':
            case 'igstalk':
            case 'tginfo':
            case 'ff':
            case 'sp': {
                if (!fullArg) return reply(`⚠️ Username ya ID likhein. Misaal: \`${config.prefix}${command} username\``);
                await reply(`🔍 *${command.toUpperCase()} Lookup:* \`${fullArg}\`\n• Status: Active Query\n• Profile Link: ${
                    command === 'tiktokstalk' ? `https://www.tiktok.com/@${fullArg.replace('@', '')}` :
                    command === 'igstalk' ? `https://www.instagram.com/${fullArg.replace('@', '')}` :
                    command === 'tginfo' ? `https://t.me/${fullArg.replace('@', '')}` :
                    command === 'sp' ? `https://open.spotify.com/search/${encodeURIComponent(fullArg)}` :
                    `Free Fire UID: ${fullArg}`
                }`);
                break;
            }
            case 'qc': {
                if (!fullArg) return reply('⚠️ Quote text likhein. Misaal: `.qc Assalam o Alaikum`');
                const imgUrl = `https://dummyimage.com/600x300/111827/ffffff.png&text=${encodeURIComponent(fullArg.slice(0, 60))}`;
                await sock.sendMessage(remoteJid, { image: { url: imgUrl }, caption: `💬 *${config.botName} Quote*` }, { quoted: msg });
                break;
            }
            case 'afk': {
                config.afk.enabled = !config.afk.enabled;
                config.afk.reason = fullArg || 'Abhi offline / busy hoon.';
                config.afk.since = Date.now();
                saveState();
                await reply(`💤 *AFK Mode* ab ${config.afk.enabled ? `✅ ON (${config.afk.reason})` : '❌ OFF'} hai.`);
                break;
            }
            case 'lyrics': {
                if (!fullArg) return reply('⚠️ Song ka naam likhein. Misaal: `.lyrics Tajdar e Haram`');
                try {
                    const res = await axios.get(`https://api.lyrics.ovh/suggest/${encodeURIComponent(fullArg)}`);
                    const hit = res.data?.data?.[0];
                    if (!hit) return reply('❌ Lyrics nahi mile.');
                    const lyr = await axios.get(`https://api.lyrics.ovh/v1/${encodeURIComponent(hit.artist.name)}/${encodeURIComponent(hit.title)}`);
                    await reply(`🎶 *${hit.title} - ${hit.artist.name}*\n\n${(lyr.data?.lyrics || 'Lyrics unavailable').slice(0, 3000)}`);
                } catch (_) {
                    await reply('❌ Lyrics fetch karne mein error aaya.');
                }
                break;
            }
            case 'currency': {
                const amount = parseFloat(args[0]) || 1;
                const from = (args[1] || 'USD').toUpperCase();
                const to = (args[2] || 'PKR').toUpperCase();
                try {
                    const res = await axios.get(`https://open.er-api.com/v6/latest/${from}`);
                    const rate = res.data?.rates?.[to];
                    if (!rate) return reply('❌ Invalid currency code. Misaal: `.currency 100 USD PKR`');
                    await reply(`💱 *${amount} ${from}* = *${(amount * rate).toFixed(2)} ${to}*`);
                } catch (_) {
                    await reply('❌ Currency rate fetch nahi ho saka.');
                }
                break;
            }
            case 'gitdl': {
                if (!args[0] || !args[0].includes('github.com')) return reply('⚠️ GitHub repo link dein. Misaal: `.gitdl https://github.com/user/repo`');
                const cleanUrl = args[0].replace(/\.git$/, '').replace(/\/$/, '');
                const zipUrl = `${cleanUrl}/archive/refs/heads/main.zip`;
                await reply(`📦 *GitHub ZIP Download Link:*\n${zipUrl}`);
                break;
            }

            // ==================== 5. CHANNEL (3) ====================
            case 'arc': {
                await reply(`📢 *Official Channel:*\n${config.channelUrl}`);
                break;
            }
            case 'follow':
            case 'unfollow': {
                if (!ownerCheck) return reply('👑 Ye command sirf Owner ke liye hai.');
                const newsletterJid = args[0];
                if (!newsletterJid || !newsletterJid.endsWith('@newsletter')) {
                    return reply(`⚠️ Newsletter JID likhein. Misaal: \`${config.prefix}${command} 120363xxxx@newsletter\``);
                }
                if (typeof sock.newsletterFollow === 'function') {
                    if (command === 'follow') await sock.newsletterFollow(newsletterJid);
                    else await sock.newsletterUnfollow(newsletterJid);
                    await reply(`✅ Channel ${command} ho gaya.`);
                } else {
                    await reply('ℹ️ Baileys version mein newsletter method support check karein.');
                }
                break;
            }

            // ==================== 6. FUN (14) ====================
            case 'joke': {
                await reply(`😂 ${JOKES[Math.floor(Math.random() * JOKES.length)]}`);
                break;
            }
            case 'trivia': {
                const res = await axios.get('https://opentdb.com/api.php?amount=1&type=multiple');
                const q = res.data?.results?.[0];
                if (!q) return reply('❌ Trivia load nahi hua.');
                await reply(`🧠 *Trivia:*\n${q.question}\n\n✅ *Answer:* || ${q.correct_answer} ||`);
                break;
            }
            case 'truth': {
                await reply(`🤔 *Truth:* ${TRUTHS[Math.floor(Math.random() * TRUTHS.length)]}`);
                break;
            }
            case 'dare': {
                await reply(`🔥 *Dare:* ${DARES[Math.floor(Math.random() * DARES.length)]}`);
                break;
            }
            case 'roast': {
                const targets = extractTargetJids(msg, args, rawText);
                const line = ROASTS[Math.floor(Math.random() * ROASTS.length)];
                if (targets.length) {
                    await sock.sendMessage(remoteJid, { text: `🔥 @${getNum(targets[0])}, ${line}`, mentions: [targets[0]] }, { quoted: msg });
                } else {
                    await reply(`🔥 ${line}`);
                }
                break;
            }
            case 'ship': {
                const targets = extractTargetJids(msg, args, rawText);
                const p1 = targets[0] || senderJid;
                const p2 = targets[1] || getOwnerJid();
                const pct = Math.floor(Math.random() * 101);
                await sock.sendMessage(remoteJid, {
                    text: `💖 *Love Match*\n@${getNum(p1)} ❤️ @${getNum(p2)}\n📊 *Compatibility:* ${pct}%`,
                    mentions: [p1, p2]
                }, { quoted: msg });
                break;
            }
            case 'coinflip': {
                await reply(`🪙 Coin landed on: *${Math.random() < 0.5 ? 'Heads' : 'Tails'}*`);
                break;
            }
            case 'dice': {
                await reply(`🎲 Dice rolled: *${Math.floor(Math.random() * 6) + 1}*`);
                break;
            }
            case 'riddle': {
                const r = RIDDLES[Math.floor(Math.random() * RIDDLES.length)];
                await reply(`🧩 *Paheli:* ${r.q}\n\n💡 *Jawab:* ${r.a}`);
                break;
            }
            case '8ball': {
                if (!fullArg) return reply('⚠️ Koi sawal poochein. Misaal: `.8ball Kya aaj barish hogi?`');
                await reply(EIGHT_BALL[Math.floor(Math.random() * EIGHT_BALL.length)]);
                break;
            }
            case 'compliment': {
                await reply(COMPLIMENTS[Math.floor(Math.random() * COMPLIMENTS.length)]);
                break;
            }
            case 'motivate': {
                await reply(MOTIVATIONS[Math.floor(Math.random() * MOTIVATIONS.length)]);
                break;
            }
            case 'shayari': {
                await reply(SHAYARIS[Math.floor(Math.random() * SHAYARIS.length)]);
                break;
            }
            case 'goodnight': {
                await reply('🌙 *Shab Bakhair!* Allah aapko sukoon bhari neend ata farmaye. Good Night! ✨');
                break;
            }

            // ==================== 7. ANIME (4) ====================
            case 'waifu':
            case 'neko': {
                const res = await axios.get(`https://api.waifu.pics/sfw/${command}`);
                await sock.sendMessage(remoteJid, { image: { url: res.data.url }, caption: `✨ *${command.toUpperCase()}*` }, { quoted: msg });
                break;
            }
            case 'anime':
            case 'animeinfo': {
                if (!fullArg) return reply('⚠️ Anime ka naam likhein. Misaal: `.anime Naruto`');
                const res = await axios.get(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(fullArg)}&limit=1`);
                const a = res.data?.data?.[0];
                if (!a) return reply('❌ Anime nahi mila.');
                const caption = `🎌 *${a.title}*\n• Episodes: ${a.episodes || 'N/A'}\n• Score: ${a.score || 'N/A'}\n• Status: ${a.status}\n• Synopsis: ${(a.synopsis || '').slice(0, 400)}...`;
                if (a.images?.jpg?.image_url) {
                    await sock.sendMessage(remoteJid, { image: { url: a.images.jpg.image_url }, caption }, { quoted: msg });
                } else {
                    await reply(caption);
                }
                break;
            }

            // ==================== 8. PROTECTION (4) ====================
            case 'autovv': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.autoViewOnce = !config.autoViewOnce;
                saveState();
                await reply(`🔓 *Auto View-Once* ab ${config.autoViewOnce ? '✅ ON' : '❌ OFF'} hai.`);
                break;
            }
            case 'antidelete': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.antiDelete = !config.antiDelete;
                saveState();
                await reply(`🛡️ *Anti-Delete* ab ${config.antiDelete ? '✅ ON (Personal Inbox + Auto Cache Clear)' : '❌ OFF'} hai.`);
                break;
            }
            case 'antibot': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.antiBot = !config.antiBot;
                saveState();
                await reply(`🤖 *Anti-Bot* ab ${config.antiBot ? '✅ ON' : '❌ OFF'} hai.`);
                break;
            }
            case 'antihijack': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.antiHijack = !config.antiHijack;
                saveState();
                await reply(`🛡️ *Anti-Hijack* ab ${config.antiHijack ? '✅ ON' : '❌ OFF'} hai.`);
                break;
            }
            case 'antibadword': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.antiBadword = !config.antiBadword;
                saveState();
                await reply(`🤬 *Anti-Badword* ab ${config.antiBadword ? '✅ ON' : '❌ OFF'} hai.`);
                break;
            }

            // ==================== 9. OWNER (17) ====================
            case 'broadcast': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                if (!fullArg) return reply('⚠️ Broadcast message likhein.');
                const groups = await sock.groupFetchAllParticipating();
                const gids = Object.keys(groups);
                for (const gid of gids) {
                    await sock.sendMessage(gid, { text: `📢 *Broadcast from ${config.ownerName}:*\n\n${fullArg}` }).catch(() => {});
                }
                await reply(`✅ ${gids.length} groups mein broadcast bhej diya gaya.`);
                break;
            }
            case 'restart': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                await reply('♻️ Bot restart ho raha hai...');
                process.exit(0);
                break;
            }
            case 'premium': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Number ya mention dein.');
                const num = getNum(targets[0]);
                if (!config.premiumUsers.includes(num)) config.premiumUsers.push(num);
                saveState();
                await reply(`💎 +${num} ko Premium list mein add kar diya gaya.`);
                break;
            }
            case 'delprem': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Number ya mention dein.');
                const num = getNum(targets[0]);
                config.premiumUsers = config.premiumUsers.filter(n => n !== num);
                saveState();
                await reply(`🗑️ +${num} ko Premium list se hata diya gaya.`);
                break;
            }
            case 'addowner': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Number ya mention dein.');
                const num = getNum(targets[0]);
                if (!config.ownerNumbers.includes(num)) config.ownerNumbers.push(num);
                saveState();
                await reply(`👑 +${num} ko Owner list mein add kar diya gaya.`);
                break;
            }
            case 'delowner': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                const targets = extractTargetJids(msg, args, rawText);
                if (!targets.length) return reply('⚠️ Number ya mention dein.');
                const num = getNum(targets[0]);
                config.ownerNumbers = config.ownerNumbers.filter(n => n !== num);
                saveState();
                await reply(`🗑️ +${num} ko Owner list se hata diya gaya.`);
                break;
            }
            case 'prefix': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                if (!args[0]) return reply(`ℹ️ Current Prefix: \`${config.prefix}\``);
                config.prefix = args[0];
                saveState();
                await reply(`⚡ Naya Prefix: \`${config.prefix}\``);
                break;
            }
            case 'public':
            case 'self': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.mode = command === 'public' ? 'Public' : 'Self';
                saveState();
                await reply(`🌍 Bot mode *${config.mode}* set ho gaya.`);
                break;
            }
            case 'mode': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                if (args[0]) {
                    config.mode = args[0].toLowerCase() === 'self' ? 'Self' : 'Public';
                    saveState();
                }
                await reply(`🌍 Current Mode: *${config.mode}*`);
                break;
            }
            case 'autoread': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.autoRead = !config.autoRead;
                saveState();
                await reply(`👁️ *Auto-Read* ab ${config.autoRead ? '✅ ON' : '❌ OFF'} hai.`);
                break;
            }
            case 'autotyping': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.autoTypingOnly = !config.autoTypingOnly;
                saveState();
                await reply(`⌨️ *Auto-Typing* ab ${config.autoTypingOnly ? '✅ ON' : '❌ OFF'} hai.`);
                break;
            }
            case 'autoreact': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                config.autoReact = !config.autoReact;
                saveState();
                await reply(`❤️ *Auto-React* ab ${config.autoReact ? '✅ ON' : '❌ OFF'} hai.`);
                break;
            }
            case 'setbio': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                if (!fullArg) return reply('⚠️ Naya bio text likhein.');
                await sock.updateProfileStatus(fullArg);
                await reply(`✅ WhatsApp Bio update ho gaya: *${fullArg}*`);
                break;
            }
            case 'block': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                const targets = extractTargetJids(msg, args, rawText);
                const target = targets[0] || (!isGroup ? remoteJid : null);
                if (!target) return reply('⚠️ Number likhein ya chat mein `.block` likhein.');
                await sock.updateBlockStatus(target, 'block');
                await reply(`🚫 +${getNum(target)} ko block kar diya gaya.`);
                break;
            }
            case 'unblock': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                const targets = extractTargetJids(msg, args, rawText);
                const target = targets[0] || (!isGroup ? remoteJid : null);
                if (!target) return reply('⚠️ Number likhein.');
                await sock.updateBlockStatus(target, 'unblock');
                await reply(`✅ +${getNum(target)} ko unblock kar diya gaya.`);
                break;
            }
            case 'blocklist': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                const list = await sock.fetchBlocklist().catch(() => []);
                await reply(`🚫 *Blocked Numbers (${list.length}):*\n${list.map(b => `• +${getNum(b)}`).join('\n') || 'Koi blocked nahi.'}`);
                break;
            }

            // ==================== 10. VERIFIED (9) ====================
            case 'catfact': {
                const res = await axios.get('https://catfact.ninja/fact');
                await reply(`🐱 *Cat Fact:* ${res.data.fact}`);
                break;
            }
            case 'dog': {
                const res = await axios.get('https://dog.ceo/api/breeds/image/random');
                await sock.sendMessage(remoteJid, { image: { url: res.data.message }, caption: '🐶 *Random Dog*' }, { quoted: msg });
                break;
            }
            case 'ghibli': {
                const res = await axios.get('https://ghibliapi.vercel.app/films');
                const films = res.data || [];
                const pick = films[Math.floor(Math.random() * films.length)];
                if (!pick) return reply('❌ Ghibli data nahi mila.');
                await sock.sendMessage(remoteJid, {
                    image: { url: pick.image },
                    caption: `🎬 *Studio Ghibli:* ${pick.title} (${pick.release_date})\n🎥 Director: ${pick.director}\n📝 ${pick.description.slice(0, 300)}...`
                }, { quoted: msg });
                break;
            }
            case 'tts': {
                if (!fullArg) return reply('⚠️ Text likhein. Misaal: `.tts Assalam o Alaikum`');
                try {
                    let audioBuf = await fetchTtsAudioBuffer(fullArg, 'ur');
                    let mimetype = 'audio/mpeg';
                    const tmpIn = path.join('/tmp', `tts_in_${Date.now()}.mp3`);
                    const tmpOut = path.join('/tmp', `tts_out_${Date.now()}.ogg`);
                    try {
                        fs.writeFileSync(tmpIn, audioBuf);
                        await execAsync(`ffmpeg -y -i "${tmpIn}" -c:a libopus -b:a 32k -vn "${tmpOut}"`);
                        if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 200) {
                            audioBuf = fs.readFileSync(tmpOut);
                            mimetype = 'audio/ogg; codecs=opus';
                        }
                    } catch (_) {}
                    finally {
                        if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
                        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
                    }
                    await sock.sendMessage(remoteJid, { audio: audioBuf, mimetype, ptt: true }, { quoted: msg });
                } catch (_) {
                    await reply('❌ TTS audio generate nahi ho saki.');
                }
                break;
            }

            case 'delete': {
                if (!ownerCheck) return;
                const stats = await clearBotSessionChatsAndCache(sock);
                await reply(`🧹 Bot cache, ${stats.tmpDeleted} temp files, aur ${stats.chatsCleaned} bot session chats clean kar di gayin.`);
                break;
            }
            case 'logo': {
                if (!fullArg) return reply('⚠️ Logo text likhein. Misaal: `.logo Aitmad`');
                const logoUrl = `https://dummyimage.com/800x400/0f172a/38bdf8.png&text=${encodeURIComponent(fullArg)}`;
                await sock.sendMessage(remoteJid, { image: { url: logoUrl }, caption: `🎨 *Logo:* ${fullArg}` }, { quoted: msg });
                break;
            }
            case 'thumbnail': {
                if (!fullArg) return reply('⚠️ YouTube link ya title likhein.');
                const info = fullArg.startsWith('http') ? { url: fullArg, title: 'YouTube' } : (await searchYouTube(fullArg, 1))[0];
                const vidMatch = info?.url?.match(/(?:v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
                if (!vidMatch) return reply('❌ Thumbnail nahi mila.');
                const thumb = `https://img.youtube.com/vi/${vidMatch[1]}/hqdefault.jpg`;
                await sock.sendMessage(remoteJid, { image: { url: thumb }, caption: `🖼️ *Thumbnail:* ${info.title}` }, { quoted: msg });
                break;
            }
            case 'channelreact': {
                if (!ownerCheck) return reply('⚠️ Sirf owner ke liye.');
                const chJid = args[0];
                const serverId = args[1];
                const emoji = args[2] || '❤️';
                if (!chJid || !serverId) return reply('⚠️ Misaal: `.channelreact 120363xxxx@newsletter 123 ❤️`');
                if (typeof sock.newsletterReactMessage === 'function') {
                    await sock.newsletterReactMessage(chJid, serverId, emoji);
                    await reply(`✅ Channel message par ${emoji} react kar diya gaya.`);
                } else {
                    await reply('ℹ️ Channel react method current Baileys version mein available nahi.');
                }
                break;
            }

            default:
                break;
        }
    }

    const processedUpsertIds = new Set();

    // ==================== INCOMING MESSAGES & STEALTH HANDLER ====================
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if ((type !== 'notify' && type !== 'append') || !Array.isArray(messages)) return;

        for (const msg of messages) {
            try {
                if (!msg?.key?.remoteJid) continue;
                if (!msg?.message) {
                    if (msg.key.remoteJid !== 'status@broadcast' && !isOwnBotMessage(msg, sock)) {
                        console.log('[UPSERT-NO-MSG]', {
                            id: msg.key.id,
                            remoteJid: msg.key.remoteJid,
                            fromMe: Boolean(msg.key.fromMe),
                            type,
                            stubType: msg.messageStubType || null
                        });
                    }
                    continue;
                }
                const dedupKey = `${msg.key.remoteJid}:${msg.key.id || ''}:${type}`;
                if (msg.key.id && processedUpsertIds.has(dedupKey)) continue;
                if (msg.key.id) {
                    processedUpsertIds.add(dedupKey);
                    if (processedUpsertIds.size > config.maxCacheSize * 4) {
                        const first = processedUpsertIds.values().next().value;
                        processedUpsertIds.delete(first);
                    }
                }

                const remoteJid = msg.key.remoteJid;
                const isGroup = remoteJid.endsWith('@g.us');
                const senderJid = msg.key.participant || remoteJid;
                const isStatus = remoteJid === 'status@broadcast';
                const isOwnMessage = isOwnBotMessage(msg, sock);

                // Status updates are viewed/reacted to independently; failures never escape this listener.
                if (isStatus) {
                    if (config.autoStatusView && !isOwnMessage) {
                        try {
                            await sock.readMessages([msg.key]);
                        } catch (err) {
                            healthStats.errorCount += 1;
                            console.error('[STATUS READ ERROR]', err?.message || err);
                        }
                        if (msg.key.participant) {
                            try {
                                await sock.sendMessage(remoteJid, {
                                    react: { text: '💚', key: msg.key }
                                }, { statusJidList: [msg.key.participant] });
                            } catch (err) {
                                healthStats.errorCount += 1;
                                console.error('[STATUS REACT ERROR]', err?.message || err);
                            }
                        }
                    }
                    continue;
                }

                // Always log & cache incoming messages / view-once media (photo, video, voice note)
                const msgKeys = Object.keys(msg.message || {});
                const innerObj = unwrapMessageContent(msg.message) || {};
                const innerKeys = Object.keys(innerObj);
                const voFlag = hasViewOnceMarker(msg.message);
                const anyMedia = findMediaInObject(innerObj) || findMediaInObject(msg.message);

                if (!isOwnMessage && (voFlag || anyMedia || msgKeys.some(k => !['senderKeyDistributionMessage', 'messageContextInfo'].includes(k)))) {
                    console.log('[MSG-IN]', {
                        id: msg.key.id,
                        remoteJid,
                        fromMe: Boolean(msg.key.fromMe),
                        type,
                        msgKeys,
                        innerKeys,
                        voFlag,
                        mediaType: anyMedia?.type || null
                    });
                }

                // Cache if it's a View-Once message (using strict VO marker check)
                const cachedVoEntry = await cacheViewOnceMessage(msg, sock);

                // Also if it's an incoming media message (!fromMe) that has downloadable media,
                // store a fallback entry in viewOnceStore / lastViewOnceByChat so `.vv` can still recover it if VO flag was stripped by @lid/client
                let fallbackMediaEntry = cachedVoEntry;
                if (!fallbackMediaEntry && !msg.key.fromMe && anyMedia?.media && anyMedia?.type && hasDownloadableMedia(anyMedia.media)) {
                    try {
                        const buf = await fetchMediaBuffer(anyMedia.media, anyMedia.type);
                        if (buf && buf.length) {
                            fallbackMediaEntry = {
                                id: msg.key.id,
                                fromMe: false,
                                type: anyMedia.type,
                                buffer: buf,
                                caption: anyMedia.media.caption || '',
                                mimetype: anyMedia.media.mimetype || null,
                                ptt: anyMedia.type === 'audio' ? (anyMedia.media.ptt !== false) : false,
                                senderJid,
                                senderNum: getNum(senderJid),
                                chatJid: remoteJid,
                                chatNum: getNum(remoteJid),
                                isGroup,
                                cachedAt: Date.now()
                            };
                            setBoundedCache(viewOnceStore, msg.key.id, fallbackMediaEntry);
                            if (remoteJid) setBoundedCache(lastViewOnceByChat, remoteJid, fallbackMediaEntry);
                            console.log('[MEDIA-FALLBACK CACHED]', {
                                id: msg.key.id,
                                remoteJid,
                                mediaType: anyMedia.type,
                                storeSize: viewOnceStore.size
                            });
                        }
                    } catch (err) {
                        console.error('[MEDIA-FALLBACK ERROR]', err?.message || err, 'id:', msg.key.id);
                    }
                }

                const ownMsgHasMediaShape = Boolean(anyMedia) || msgKeys.some(k => /viewOnceMessage/i.test(k));
                if (voFlag && !cachedVoEntry && ownMsgHasMediaShape) {
                    console.log('[VO-DEBUG NOT-CACHED]', {
                        id: msg.key.id,
                        remoteJid,
                        fromMe: msg.key.fromMe,
                        type,
                        msgKeys,
                        innerKeys
                    });
                } else if (cachedVoEntry) {
                    console.log('[VO-DEBUG CACHED]', {
                        id: msg.key.id,
                        remoteJid,
                        voType: cachedVoEntry.type,
                        storeSize: viewOnceStore.size
                    });
                }
                if (cachedVoEntry && config.autoViewOnce && msg.key.id && !forwardedViewOnceOutIds.has(msg.key.id) && !autoDeliveredViewOnceIds.has(msg.key.id)) {
                    markViewOnceAutoDelivered(msg.key.id);
                    console.log('[AUTO-VV SENDING]', { id: msg.key.id, remoteJid, voType: cachedVoEntry.type });
                    try {
                        await forwardViewOnceToChat(sock, cachedVoEntry, remoteJid, msg);
                        console.log('[AUTO-VV SENT]', { id: msg.key.id, remoteJid, voType: cachedVoEntry.type });
                    } catch (err) {
                        healthStats.errorCount += 1;
                        console.error('[AUTO VIEW-ONCE ERROR]', err?.message || err);
                    }
                }

                // Anti-delete store contains incoming messages only
                if (msg.key.fromMe !== true && !isOwnMessage) {
                    if (config.antiDelete && msg.key.id) {
                        setBoundedCache(messageStore, msg.key.id, msg);
                    }
                }

                const unwrapped = unwrapMessageContent(msg.message);
                const text =
                    unwrapped?.conversation ||
                    unwrapped?.extendedTextMessage?.text ||
                    unwrapped?.imageMessage?.caption ||
                    unwrapped?.videoMessage?.caption ||
                    '';

                // Group Anti-Link & Anti-Badword Protection
                if (isGroup && !isOwnMessage && !isOwner(senderJid, msg)) {
                    if (config.antilinkGroups.includes(remoteJid) && /(https?:\/\/|chat\.whatsapp\.com\/)/i.test(text)) {
                        const grp = await getGroupContext(sock, remoteJid, senderJid).catch(() => null);
                        if (grp && !grp.isSenderAdmin && grp.isBotAdmin) {
                            await sock.sendMessage(remoteJid, { delete: msg.key }).catch(() => {});
                            await sock.sendMessage(remoteJid, { text: `🚫 @${getNum(senderJid)}, is group mein links allowed nahi hain!`, mentions: [senderJid] }).catch(() => {});
                            continue;
                        }
                    }
                    if (config.antiBadword && config.badwords.some(w => text.toLowerCase().includes(w))) {
                        const grp = await getGroupContext(sock, remoteJid, senderJid).catch(() => null);
                        if (grp && grp.isBotAdmin) {
                            await sock.sendMessage(remoteJid, { delete: msg.key }).catch(() => {});
                            continue;
                        }
                    }
                }

                // AFK Auto-Reply
                if (config.afk.enabled && !isOwnMessage && !isGroup && !text.startsWith(config.prefix)) {
                    await sock.sendMessage(remoteJid, {
                        text: `💤 *AFK Mode Active*\n📝 *Reason:* ${config.afk.reason}\n⏱️ *Since:* ${formatDuration((Date.now() - config.afk.since) / 1000)}`
                    }, { quoted: msg }).catch(() => {});
                }

                const trimmedLower = text.trim().toLowerCase();
                if (!text.startsWith(config.prefix) && trimmedLower === 'vv') {
                    const cached = await resolveViewOnceEntry(msg, remoteJid, senderJid, isGroup);
                    if (cached?.buffer) {
                        try {
                            healthStats.commandsRun += 1;
                            await forwardViewOnceToChat(sock, cached, remoteJid, msg);
                        } catch (err) {
                            healthStats.errorCount += 1;
                            console.error('[VV UNPREFIXED ERROR]', err?.message || err);
                            await sock.sendMessage(remoteJid, {
                                text: '❌ View-Once media bhejne mein error aaya.'
                            }, { quoted: msg }).catch(() => {});
                        }
                    }
                }

                const isCommand = text.startsWith(config.prefix);

                // Auto-read applies to incoming personal, group, and newsletter/channel messages.
                if (config.autoRead && !isOwnMessage) {
                    await sock.readMessages([msg.key]).catch(err => {
                        healthStats.errorCount += 1;
                        console.error('[AUTO-READ ERROR]', err?.message || err);
                    });
                }

                if (config.autoReact && !isOwnMessage && !isCommand) {
                    await sock.sendMessage(remoteJid, {
                        react: { text: '❤️', key: msg.key }
                    }).catch(() => {});
                }

                if (config.autoTypingOnly && !isOwnMessage && !isCommand) {
                    await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});
                    setTimeout(() => {
                        sock.sendPresenceUpdate('paused', remoteJid).catch(() => {});
                    }, 5000);
                }

                if (isCommand) {
                    const args = text.slice(config.prefix.length).trim().split(/ +/);
                    const command = args.shift().toLowerCase();
                    try {
                        healthStats.commandsRun += 1;
                        await handleCommand(command, args, remoteJid, msg, text, senderJid);
                    } catch (err) {
                        healthStats.errorCount += 1;
                        console.error(`[CMD ERROR: ${command}]`, err?.message || err);
                    }
                }
            } catch (err) {
                healthStats.errorCount += 1;
                console.error('[MESSAGE HANDLER ERROR]', err?.message || err);
            }
        }
    });

    // ==================== ANTI-DELETE & LATE DECRYPT VIEW-ONCE ====================
    sock.ev.on('messages.update', async (updates) => {
        for (const update of updates) {
            try {
                if (update?.update?.message && update?.key?.id) {
                    const syntheticMsg = {
                        key: update.key,
                        message: update.update.message
                    };
                    if (config.antiDelete && !isOwnBotMessage(syntheticMsg, sock)) {
                        setBoundedCache(messageStore, update.key.id, syntheticMsg);
                    }
                    const cachedLateVo = await cacheViewOnceMessage(syntheticMsg, sock);
                    if (cachedLateVo) {
                        console.log('[VO-UPDATE CACHED]', {
                            id: update.key.id,
                            remoteJid: update.key.remoteJid,
                            voType: cachedLateVo.type,
                            storeSize: viewOnceStore.size
                        });
                        if (
                            config.autoViewOnce &&
                            !forwardedViewOnceOutIds.has(update.key.id) &&
                            !autoDeliveredViewOnceIds.has(update.key.id)
                        ) {
                            markViewOnceAutoDelivered(update.key.id);
                            await forwardViewOnceToChat(sock, cachedLateVo, update.key.remoteJid, syntheticMsg);
                            console.log('[AUTO-VV UPDATE SENT]', { id: update.key.id, remoteJid: update.key.remoteJid });
                        }
                    }
                }
            } catch (err) {
                healthStats.errorCount += 1;
                console.error('[VO-UPDATE ERROR]', err?.message || err);
            }
        }

        if (!config.antiDelete) return;
        const targetInbox = getOwnerJid();

        for (const update of updates) {
            const isDeleted = update.update?.messageStubType === 68 || update.update?.message === null;
            if (!isDeleted) continue;

            const msgId = update.key?.id;
            if (!msgId) continue;

            const deletedMsg = messageStore.get(msgId);
            if (!deletedMsg) continue;
            if (isOwnBotMessage(deletedMsg, sock)) {
                messageStore.delete(msgId);
                viewOnceStore.delete(msgId);
                continue;
            }

            // Foran cache se delete karein taake RAM bilkul khali rahe
            messageStore.delete(msgId);
            viewOnceStore.delete(msgId);

            try {
                const sender = deletedMsg.key.participant || deletedMsg.key.remoteJid;
                const chatJid = deletedMsg.key.remoteJid;
                const unwrapped = unwrapMessageContent(deletedMsg.message);
                const recoveredText =
                    unwrapped?.conversation ||
                    unwrapped?.extendedTextMessage?.text ||
                    unwrapped?.imageMessage?.caption ||
                    unwrapped?.videoMessage?.caption ||
                    '[Media / Other Message]';

                // Sirf personal inbox mein bhejein — asal chat mein kuch nahi jayega
                await sock.sendMessage(targetInbox, {
                    text: `🚫 *Anti-Delete Detected!*\n👤 *From:* @${getNum(sender)}\n💬 *Chat:* ${getNum(chatJid)}\n📝 *Message:* ${recoveredText}`,
                    mentions: [sender]
                }).catch(() => {});

                if (unwrapped?.imageMessage) {
                    const buf = await fetchMediaBuffer(unwrapped.imageMessage, 'image');
                    await sock.sendMessage(targetInbox, {
                        image: buf,
                        caption: `🗑️ Deleted Photo\n👤 Sender: @${getNum(sender)}\n💬 Chat: ${getNum(chatJid)}${unwrapped.imageMessage.caption ? `\n📝 Caption: ${unwrapped.imageMessage.caption}` : ''}`,
                        mentions: [sender]
                    });
                } else if (unwrapped?.videoMessage) {
                    const buf = await fetchMediaBuffer(unwrapped.videoMessage, 'video');
                    await sock.sendMessage(targetInbox, {
                        video: buf,
                        caption: `🗑️ Deleted Video\n👤 Sender: @${getNum(sender)}\n💬 Chat: ${getNum(chatJid)}${unwrapped.videoMessage.caption ? `\n📝 Caption: ${unwrapped.videoMessage.caption}` : ''}`,
                        mentions: [sender]
                    });
                } else if (unwrapped?.audioMessage) {
                    const buf = await fetchMediaBuffer(unwrapped.audioMessage, 'audio');
                    await sock.sendMessage(targetInbox, {
                        audio: buf,
                        mimetype: unwrapped.audioMessage.mimetype || 'audio/ogg; codecs=opus',
                        ptt: Boolean(unwrapped.audioMessage.ptt)
                    });
                    await sock.sendMessage(targetInbox, {
                        text: `🗑️ Deleted ${unwrapped.audioMessage.ptt ? 'Voice Note' : 'Audio'}\n👤 Sender: @${getNum(sender)}\n💬 Chat: ${getNum(chatJid)}`,
                        mentions: [sender]
                    });
                } else if (unwrapped?.documentMessage) {
                    const buf = await fetchMediaBuffer(unwrapped.documentMessage, 'document');
                    await sock.sendMessage(targetInbox, {
                        document: buf,
                        mimetype: unwrapped.documentMessage.mimetype || 'application/octet-stream',
                        fileName: unwrapped.documentMessage.fileName || 'deleted-document',
                        caption: `🗑️ Deleted Document\n👤 Sender: @${getNum(sender)}\n💬 Chat: ${getNum(chatJid)}`
                    });
                }
            } catch (err) {
                healthStats.errorCount += 1;
                console.error('[ANTI-DELETE ERROR]', err?.message || err);
                await sock.sendMessage(targetInbox, {
                    text: '⚠️ Deleted message ka media recover nahi ho saka; cache clear kar diya gaya hai.'
                }).catch(() => {});
            }
        }
    });

    return sock;
}

// ==================== AUTO-START SESSIONS ====================
const folders = fs.readdirSync('./').filter(f => f.startsWith('auth_info_'));
if (folders.length > 0) {
    folders.forEach(folder => startBot(folder));
} else {
    startBot('auth_info_main');
}
