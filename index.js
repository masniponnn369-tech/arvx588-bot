import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import dns from 'dns/promises';
import net from 'net';
import * as yaml from 'js-yaml';
import makeWASocket, {
  Browsers,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadContentFromMessage,
} from 'baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import NodeCache from 'node-cache';
import sharp from 'sharp';
import webp from 'node-webpmux';
import { fileTypeFromBuffer } from 'file-type';
import axios from 'axios';
import * as cheerio from 'cheerio';
import {
  getLibraryCatalog,
  checkForUpdates,
  checkAndApplyUpdates,
} from './updater.js';

// ============ DIRECTORY & CONFIG ============
const RVO_DIR = path.resolve('./rvo_cache');
const DB_PATH = path.resolve('./database.json');
const CONFIG_PATH = path.resolve('./config.yml');
const MAX_RVO_FILES = 100;
const MAX_RVO_AGE_MS = 2 * 60 * 60 * 1000;
const MAX_MEDIA_CACHE_BYTES = 5 * 1024 * 1024;
const DISAPPEARING_NOTICE_COOLDOWN_MS = 30 * 60 * 1000;

if (!fs.existsSync(RVO_DIR)) fs.mkdirSync(RVO_DIR, { recursive: true });

const cfg = yaml.load(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
const BOT_NAME = cfg.bot?.name || 'ARVX 588 Defense Shield';
const BOT_TIMEZONE = cfg.bot?.timezone || 'Asia/Jakarta';
const BOT_NUMBER = String(process.env.BOT_NUMBER || cfg.owner?.bot_number || '').replace(/[^0-9]/g, '');
const OWNER_NUMBER = String(process.env.OWNER_NUMBER || cfg.owner?.number || '').replace(/[^0-9]/g, '');
const OWNER_JID = OWNER_NUMBER ? `${OWNER_NUMBER}@s.whatsapp.net` : '';
const PREFIX = process.env.PREFIX || cfg.bot?.prefix || '.';
const GROUP_NAME_DEFAULT = cfg.group?.name || 'ARVX 588';
const GROUP_LINK = cfg.group?.invite_link || '';
const WHITELIST_CODE = String(cfg.group?.whitelist_invite_code || '').trim();
const CHANNEL_JID = process.env.CHANNEL_JID || cfg.group?.channel_jid || '';
const USE_PAIRING_CODE = process.env.USE_PAIRING_CODE !== undefined
  ? process.env.USE_PAIRING_CODE !== 'false'
  : cfg.bot?.use_pairing_code !== false;

const AUTO_UPDATE_CFG = {
  enabled: cfg.auto_update?.enabled !== false,
  checkIntervalMinutes: Math.max(5, Number(cfg.auto_update?.check_interval_minutes || 60)),
  autoInstall: cfg.auto_update?.auto_install !== false,
  autoRestart: cfg.auto_update?.auto_restart === true,
  checkGitRepo: cfg.auto_update?.check_git_repo === true,
  repoUrl: String(cfg.auto_update?.repo_url || '').trim(),
  branch: String(cfg.auto_update?.branch || 'main').trim(),
  notifyOwner: cfg.auto_update?.notify_owner !== false,
};

const DEFENSE_KEYS = [
  'welcome',
  'antilink',
  'antispam',
  'antivirtex',
  'antitag',
  'antiraid',
  'antidelete',
  'autokickintro',
  'lockdown',
  'antiall',
  'antiedit',
  'antiviewonce',
  'antizap',
  'antistickerspam',
  'antifakeadmin',
  'antiimpersonasi',
  'scamcheck',
  'antipromosi',
  'antidisappearing',
  'antihapusreaksi',
  'antipollpalsu',
  'smarttext',
];

const logger = pino({ level: 'silent' });

// Filter hanya log berisik libsignal yang diketahui
const _origLog = console.log;
console.log = (...args) => {
  try {
    const txt = args.map((a) => (typeof a === 'string' ? a : (a && typeof a === 'object' ? JSON.stringify(a).slice(0, 200) : String(a)))).join(' ');
    if (
      txt.includes('Closing session') ||
      txt.includes('SessionEntry') ||
      txt.includes('Removing old closed session') ||
      txt.includes('Decrypted message with closed session') ||
      txt.includes('ephemeralKeyPair') ||
      txt.includes('privKey') ||
      txt.includes('currentRatchet') ||
      txt.includes('pendingPreKey')
    ) return;
  } catch {}
  _origLog(...args);
};

// ============ CACHES & TRACKERS ============
const groupCache = new NodeCache({ stdTTL: 300, useClones: false });
const msgRetryCounterCache = new NodeCache({ stdTTL: 600, useClones: false });
const raidTracker = new NodeCache({ stdTTL: 10, checkperiod: 2 });
const messageStore = new NodeCache({ stdTTL: 1800, checkperiod: 120, useClones: false, maxKeys: 500 });
const cooldown = new NodeCache({ stdTTL: 2, checkperiod: 1 });

const RVO_CACHE = new Map(); // id -> { file, type, mimetype, from, at }
const reactionLog = new Map(); // key -> { emoji, at }
const muteUntil = new Map(); // key -> expiresAt
const spamWindows = new Map(); // key -> number[]
const stickerWindows = new Map(); // key -> number[]
const reactionWindows = new Map(); // key -> number[]
const disappearingNoticeAt = new Map(); // gid -> lastNoticeAt

let maintenanceTimer = null;
let updateTimer = null;
let reconnectTimer = null;
let saveDbTimer = null;
let activeSock = null;
let isShuttingDown = false;

// ============ DATABASE (ATOMIC + DEBOUNCED) ============
function createEmptyDB() {
  return {
    global: { dmLog: cfg.owner?.dm_security_log !== false },
    groups: {},
    intros: {},
    pendingIntros: {},
    warns: {},
    blacklist: {},
    disabled: {},
    polls: {},
    events: {},
    scheduled: [],
    usernames: {},
    verifCodes: {},
    reports: [],
    channelPosts: [],
    reacts: {},
    smart: {},
  };
}

function loadDB() {
  if (!fs.existsSync(DB_PATH)) {
    const empty = createEmptyDB();
    writeDbAtomic(empty);
    return empty;
  }
  const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
  const base = createEmptyDB();
  for (const [k, v] of Object.entries(base)) {
    parsed[k] ??= v;
  }
  parsed.global.dmLog ??= cfg.owner?.dm_security_log !== false;
  return parsed;
}

function writeDbAtomic(data) {
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, DB_PATH);
}

let db = loadDB();

function saveDB(immediate = false) {
  if (immediate) {
    if (saveDbTimer) {
      clearTimeout(saveDbTimer);
      saveDbTimer = null;
    }
    try {
      writeDbAtomic(db);
    } catch (err) {
      console.error('[db] Gagal menyimpan database:', err.message);
    }
    return;
  }
  if (saveDbTimer) return;
  saveDbTimer = setTimeout(() => {
    saveDbTimer = null;
    try {
      writeDbAtomic(db);
    } catch (err) {
      console.error('[db] Gagal menyimpan database:', err.message);
    }
  }, 500);
}

function getGroupSettings(gid) {
  if (!db.groups[gid]) {
    const defaults = {};
    for (const key of DEFENSE_KEYS) {
      defaults[key] = cfg.defense_defaults?.[key] !== undefined
        ? Boolean(cfg.defense_defaults[key])
        : key !== 'autokickintro' && key !== 'lockdown';
    }
    db.groups[gid] = defaults;
    saveDB();
  }
  const s = db.groups[gid];
  // Migrasi aman key camelCase lama jika database sudah ada sebelumnya
  const legacyMap = {
    antiAll: 'antiall',
    antiEdit: 'antiedit',
    antiViewOnce: 'antiviewonce',
    antiZap: 'antizap',
    antiStickerSpam: 'antistickerspam',
    antiFakeAdmin: 'antifakeadmin',
    antiImpersonasi: 'antiimpersonasi',
    scamCheck: 'scamcheck',
    antiPromosi: 'antipromosi',
    antipromo: 'antipromosi',
    antiDisappearing: 'antidisappearing',
    antiHapusReaksi: 'antihapusreaksi',
    antiPollPalsu: 'antipollpalsu',
    smartText: 'smarttext',
  };
  for (const [oldKey, newKey] of Object.entries(legacyMap)) {
    if (s[oldKey] !== undefined) {
      if (s[newKey] === undefined) s[newKey] = Boolean(s[oldKey]);
      delete s[oldKey];
    }
  }
  for (const key of DEFENSE_KEYS) {
    if (s[key] === undefined) {
      s[key] = cfg.defense_defaults?.[key] !== undefined
        ? Boolean(cfg.defense_defaults[key])
        : key !== 'autokickintro' && key !== 'lockdown';
    }
  }
  delete s.antitoxic;
  delete s.badwords;
  return s;
}

const isBotDisabled = (gid) => Boolean(db.disabled?.[gid]);

// ============ JID / MEMBER HELPERS ============
function normalizeJid(x) {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (typeof x === 'object') return String(x.id || x.jid || x.author || x.participant || '');
  return String(x);
}

function pnOf(jid) {
  const s = normalizeJid(jid);
  if (!s) return '';
  if (s.endsWith('@lid')) return s;
  return `${s.split('@')[0].split(':')[0]}@s.whatsapp.net`;
}

function numOf(jid) {
  return normalizeJid(jid).split('@')[0].split(':')[0];
}

function isLidJid(jid) {
  return normalizeJid(jid).endsWith('@lid');
}

function mentionsOf(j) {
  return (Array.isArray(j) ? j : [j]).map(normalizeJid).filter(Boolean);
}

function getContextInfo(msgContent) {
  if (!msgContent) return null;
  return (
    msgContent.extendedTextMessage?.contextInfo ||
    msgContent.imageMessage?.contextInfo ||
    msgContent.videoMessage?.contextInfo ||
    msgContent.documentMessage?.contextInfo ||
    msgContent.audioMessage?.contextInfo ||
    null
  );
}

function extractBody(msgContent) {
  if (!msgContent) return '';
  return (
    msgContent.conversation ||
    msgContent.extendedTextMessage?.text ||
    msgContent.imageMessage?.caption ||
    msgContent.videoMessage?.caption ||
    msgContent.documentMessage?.caption ||
    ''
  );
}

function isParticipantAdmin(parts, jid) {
  const tn = numOf(jid);
  const njid = normalizeJid(jid);
  if (!njid && !tn) return false;
  return (parts || []).some((p) => {
    const pid = normalizeJid(p.id || p.jid);
    const adm = p.admin === 'admin' || p.admin === 'superadmin';
    if (!adm) return false;
    if (pid === njid) return true;
    if (tn && numOf(pid) === tn) return true;
    if (p.lid && tn && numOf(p.lid) === tn) return true;
    if (p.pn && tn && numOf(p.pn) === tn) return true;
    return false;
  });
}

function isBotAdminIn(participants, sock) {
  const botJid = sock.user?.id ? normalizeJid(sock.user.id) : '';
  const botLid = sock.user?.lid ? normalizeJid(sock.user.lid) : '';
  return (
    (botJid && isParticipantAdmin(participants, botJid)) ||
    (botLid && isParticipantAdmin(participants, botLid)) ||
    (BOT_NUMBER && isParticipantAdmin(participants, `${BOT_NUMBER}@s.whatsapp.net`)) ||
    (BOT_NUMBER && isParticipantAdmin(participants, `${BOT_NUMBER}@lid`))
  );
}

function isOwnerJid(jid, participants = []) {
  if (!OWNER_NUMBER) return false;
  const num = numOf(jid);
  if (num === OWNER_NUMBER) return true;
  const njid = normalizeJid(jid);
  const found = (participants || []).find((p) => normalizeJid(p.id || p.jid) === njid || numOf(p.id || p.jid) === num);
  if (!found) return false;
  return numOf(found.pn || '') === OWNER_NUMBER || numOf(found.id || found.jid || '') === OWNER_NUMBER;
}

async function isOwnerSender(m, sender, participants = [], sock = null) {
  if (!OWNER_NUMBER) return false;
  const candidates = [
    sender,
    m?.key?.participant,
    m?.key?.participantAlt,
    m?.key?.participantPn,
    m?.key?.senderPn,
    m?.key?.remoteJid,
    m?.key?.remoteJidAlt,
  ].filter(Boolean);

  for (const c of candidates) {
    if (numOf(c) === OWNER_NUMBER) return true;
  }

  const njid = normalizeJid(sender);
  const num = numOf(sender);
  const found = (participants || []).find(
    (p) => normalizeJid(p.id || p.jid) === njid || numOf(p.id || p.jid) === num
  );
  if (found) {
    if (numOf(found.pn || '') === OWNER_NUMBER) return true;
    if (numOf(found.phoneNumber || '') === OWNER_NUMBER) return true;
    if (numOf(found.id || found.jid || '') === OWNER_NUMBER) return true;
  }

  if (njid.endsWith('@lid') && sock?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const pn = await sock.signalRepository.lidMapping.getPNForLID(njid);
      if (pn && numOf(pn) === OWNER_NUMBER) return true;
    } catch {}
  }
  return false;
}

function resolveMemberJid(metadata, num) {
  const found = (metadata?.participants || []).find(
    (p) => numOf(p.id || p.jid) === num || numOf(p.pn || '') === num || numOf(p.lid || '') === num
  );
  if (found) return normalizeJid(found.id || found.jid);
  return `${num}@s.whatsapp.net`;
}

function sanitizeFileId(id) {
  return path.basename(String(id || 'unknown')).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function pruneRvoCache() {
  const now = Date.now();
  for (const [id, info] of RVO_CACHE.entries()) {
    if (now - info.at > MAX_RVO_AGE_MS || !fs.existsSync(info.file)) {
      try {
        if (fs.existsSync(info.file)) fs.unlinkSync(info.file);
      } catch {}
      RVO_CACHE.delete(id);
    }
  }
  try {
    const files = fs.readdirSync(RVO_DIR)
      .map((name) => {
        const full = path.join(RVO_DIR, name);
        const stat = fs.statSync(full);
        return { full, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 0; i < files.length; i++) {
      if (i >= MAX_RVO_FILES || now - files[i].mtimeMs > MAX_RVO_AGE_MS) {
        try {
          fs.unlinkSync(files[i].full);
        } catch {}
      }
    }
  } catch {}
}

function pruneMemoryMaps() {
  const now = Date.now();
  for (const [k, exp] of muteUntil.entries()) {
    if (now >= exp) muteUntil.delete(k);
  }
  for (const [k, entry] of reactionLog.entries()) {
    if (now - entry.at > 6 * 3600 * 1000) reactionLog.delete(k);
  }
  if (reactionLog.size > 5000) {
    const excess = reactionLog.size - 5000;
    let removed = 0;
    for (const k of reactionLog.keys()) {
      reactionLog.delete(k);
      if (++removed >= excess) break;
    }
  }
  const pruneWindow = (map, maxAgeMs) => {
    for (const [k, arr] of map.entries()) {
      const kept = arr.filter((ts) => now - ts <= maxAgeMs);
      if (!kept.length) map.delete(k);
      else map.set(k, kept);
    }
  };
  pruneWindow(spamWindows, (cfg.thresholds?.spam_window_sec || 5) * 1000);
  pruneWindow(stickerWindows, (cfg.thresholds?.sticker_spam_window_sec || 15) * 1000);
  pruneWindow(reactionWindows, (cfg.thresholds?.reaction_spam_window_sec || 60) * 1000);
}

function recordWindowEvent(map, key, windowSec) {
  const now = Date.now();
  const windowMs = windowSec * 1000;
  const arr = (map.get(key) || []).filter((ts) => now - ts <= windowMs);
  arr.push(now);
  map.set(key, arr);
  return arr.length;
}

// ============ SEND QUEUE & LOG ============
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeSend(sock, jid, content, opts) {
  try {
    return await sock.sendMessage(normalizeJid(jid), content, opts);
  } catch (err) {
    console.log('[safeSend]', err.message);
    return null;
  }
}

async function sendOwnerLog(sock, groupName, title, targetNum, detail) {
  if (!db.global.dmLog || !OWNER_JID) return;
  try {
    const w = new Date().toLocaleString('id-ID', { timeZone: BOT_TIMEZONE });
    await safeSend(sock, OWNER_JID, {
      text: `🛡️ *${BOT_NAME} LOG*\nGrup: ${groupName}\nTindakan: ${title}\nTarget: +${targetNum}\nDetail: ${detail}\nWaktu: ${w}`,
    });
  } catch {}
}

// ============ SSRF PROTECTION FOR .cekweb ============
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) return true;
    if (lower.startsWith('::ffff:')) return isPrivateIp(lower.slice(7));
    return false;
  }
  return true;
}

async function validatePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Format URL tidak valid.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Hanya protokol http:// atau https:// yang diizinkan.');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.local')) {
    throw new Error('Akses ke host lokal diblokir.');
  }
  const addrs = await dns.lookup(hostname, { all: true });
  if (!addrs.length) throw new Error('Host tidak ditemukan.');
  for (const addr of addrs) {
    if (isPrivateIp(addr.address)) {
      throw new Error('Akses ke IP privat/internal diblokir.');
    }
  }
  return parsed.toString();
}

// ============ MEDIA, STICKER, INTRO & HELPERS ============
const INTRO_CARD_TEXT =
  `『  𝐈𝐍𝐓𝐑𝐎 𝐂𝐀𝐑𝐃 — ${GROUP_NAME_DEFAULT}  』\n` +
  `Welcome to ${GROUP_NAME_DEFAULT}.\n` +
  `━━━━━━━━━━━━━━\n` +
  `Nama :\nUmur :\nGender :\nAsal :\nTag admin :\n` +
  `Kode Verif : ketik ${PREFIX}verif [kode]\n` +
  `━━━━━━━━━━━━━━\n` +
  `📸 Kirim poto 1× liat (bebas)\n` +
  (GROUP_LINK ? `Link grup : ${GROUP_LINK}` : '');

async function downloadMedia(msg, type) {
  const stream = await downloadContentFromMessage(msg, type);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > MAX_MEDIA_CACHE_BYTES * 4) {
      throw new Error('Ukuran media melebihi batas aman.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function createSticker(buf, pack = GROUP_NAME_DEFAULT, author = 'ARVX') {
  const webpBuf = await sharp(buf, { failOn: 'error' })
    .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ quality: 80 })
    .toBuffer();
  const img = new webp.Image();
  await img.load(webpBuf);
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const jb = Buffer.from(
    JSON.stringify({
      'sticker-pack-id': 'com.arvx588',
      'sticker-pack-name': pack,
      'sticker-pack-publisher': author,
      emojis: ['🛡️', '🔥'],
    }),
    'utf-8'
  );
  const exif = Buffer.concat([exifAttr, jb]);
  exif.writeUIntLE(jb.length, 14, 4);
  img.exif = exif;
  return await img.save(null);
}

function makeVerifCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function isSimilarUsername(a, b) {
  if (!a || !b) return false;
  const x = a.toLowerCase().replace(/[^a-z0-9]/g, '');
  const y = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  return x === y && a.toLowerCase() !== b.toLowerCase();
}

function extractViewOnce(mc) {
  if (!mc) return null;
  const inner =
    mc.viewOnceMessage?.message ||
    mc.viewOnceMessageV2?.message ||
    mc.viewOnceMessageV2Extension?.message ||
    mc.ephemeralMessage?.message?.viewOnceMessage?.message ||
    mc.ephemeralMessage?.message?.viewOnceMessageV2?.message ||
    mc.ephemeralMessage?.message?.viewOnceMessageV2Extension?.message ||
    mc;

  const isWrapped = inner !== mc;
  for (const key of ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'extendedTextMessage', 'conversation']) {
    const payload = inner[key];
    if (!payload) continue;
    if (isWrapped || (typeof payload === 'object' && payload.viewOnce === true)) {
      return { inner, mediaKey: key, payload };
    }
  }
  return null;
}

function scamScoreFor(num) {
  let score = 0;
  const why = [];
  if (!num.startsWith('62')) {
    score += 2;
    why.push('Kode negara bukan +62');
  }
  if (num.length < 10) {
    score += 2;
    why.push('Nomor pendek / mencurigakan');
  }
  return { score, max: 4, why: why.join(', ') || 'Normal' };
}

function parseEventDate(whenStr) {
  const now = new Date();
  const full = String(whenStr || '').match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s+(\d{1,2})[:.](\d{2}))?/);
  if (full) {
    const [, d, m, y, hh = '09', mm = '00'] = full;
    const dt = new Date(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), 0);
    if (!Number.isNaN(dt.getTime())) return dt.getTime();
  }
  const timeOnly = String(whenStr || '').match(/(\d{1,2})[:.](\d{2})/);
  if (timeOnly) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(timeOnly[1]), Number(timeOnly[2]), 0);
    if (dt.getTime() <= now.getTime()) dt.setDate(dt.getDate() + 1);
    return dt.getTime();
  }
  return Date.now() + 24 * 3600 * 1000;
}

// ============ VIOLATION HANDLER ============
async function removeParticipantSafe(sock, gid, sender) {
  try {
    await sock.groupParticipantsUpdate(gid, [sender], 'remove');
  } catch {
    try {
      await sock.groupParticipantsUpdate(gid, [pnOf(sender)], 'remove');
    } catch {}
  }
}

async function handleViolation(sock, gid, gname, senderRaw, snum, msgKey, reason, isBotAdmin, instant = false) {
  const sender = normalizeJid(senderRaw);
  if (isBotAdmin && msgKey) {
    try {
      await sock.sendMessage(gid, { delete: msgKey });
    } catch {}
  }
  db.warns[gid] ??= {};
  db.warns[gid][snum] ??= 0;
  const maxWarn = cfg.thresholds?.max_warn || 3;

  if (instant) {
    if (isBotAdmin) {
      await safeSend(sock, gid, {
        text: `🚨 *EKSEKUSI SEKETIKA*\n👤 @${snum}\n⚠️ ${reason}\n🔨 Dikick otomatis.`,
        mentions: [sender],
      });
      await removeParticipantSafe(sock, gid, sender);
      await sendOwnerLog(sock, gname, 'INSTANT KICK', snum, reason);
    }
    return;
  }

  db.warns[gid][snum] += 1;
  const cur = db.warns[gid][snum];
  saveDB();

  if (cur >= maxWarn) {
    db.warns[gid][snum] = 0;
    saveDB();
    if (isBotAdmin) {
      await safeSend(sock, gid, {
        text: `⛔ *WARN ${maxWarn}/${maxWarn} — AUTO KICK*\n👤 @${snum}\n📌 ${reason}`,
        mentions: [sender],
      });
      await removeParticipantSafe(sock, gid, sender);
      await sendOwnerLog(sock, gname, 'AUTO-KICK', snum, reason);
    } else {
      await safeSend(sock, gid, {
        text: `⚠️ @${snum} udah ${maxWarn}/${maxWarn} warn (${reason}), tapi bot belum Admin.`,
        mentions: [sender],
      });
    }
  } else {
    await safeSend(sock, gid, {
      text: `🛡️ *WARNING (${cur}/${maxWarn})*\n👤 @${snum}\n⚠️ ${reason}\n_Warn ke-${maxWarn} = auto kick._`,
      mentions: [sender],
    });
    await sendOwnerLog(sock, gname, `WARNING ${cur}/${maxWarn}`, snum, reason);
  }
}

// ============ AUTO-UPDATE RUNNER ============
function formatUpdateReport({ check, installResult, repoCheck }) {
  const lines = [`🔄 *AUTO-UPDATE LIBRARY — ${BOT_NAME}*`];
  if (check.updates.length > 0) {
    lines.push(`Ditemukan ${check.updates.length} pembaruan dari repo/npm resmi:`);
    for (const u of check.updates) {
      lines.push(`• ${u.pkg}: ${u.current} → ${u.latest}`);
    }
  }
  if (installResult) {
    lines.push(installResult.ok ? `✅ ${installResult.message}` : `❌ ${installResult.message}`);
  }
  if (repoCheck?.hasUpdate) {
    lines.push(`📦 Commit baru di repositori bot: ${repoCheck.remoteSha.slice(0, 7)}\n${repoCheck.url}`);
  }
  return lines.join('\n');
}

async function runAutoUpdateCheck(sock, forceInstall = false) {
  return checkAndApplyUpdates({
    autoInstall: forceInstall || AUTO_UPDATE_CFG.autoInstall,
    autoRestart: AUTO_UPDATE_CFG.autoRestart,
    checkGitRepo: AUTO_UPDATE_CFG.checkGitRepo,
    repoUrl: AUTO_UPDATE_CFG.repoUrl,
    branch: AUTO_UPDATE_CFG.branch,
    onReport: async (report) => {
      if (AUTO_UPDATE_CFG.notifyOwner && OWNER_JID && sock) {
        await safeSend(sock, OWNER_JID, { text: formatUpdateReport(report) });
      } else {
        console.log(formatUpdateReport(report));
      }
    },
  });
}

function clearAllTimers() {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
  if (updateTimer) {
    clearInterval(updateTimer);
    updateTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

// ============ MAIN BOT ============
async function startBot() {
  if (isShuttingDown) return;
  clearAllTimers();

  const { state, saveCreds } = await useMultiFileAuthState('./session');
  let version;
  try {
    const fetched = await fetchLatestBaileysVersion();
    version = fetched.version;
  } catch (err) {
    console.warn('[baileys] Gagal mengambil versi terbaru, memakai default:', err.message);
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    browser: Browsers.android('13'),
    logger,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    msgRetryCounterCache,
    cachedGroupMetadata: async (jid) => groupCache.get(jid),
    generateHighQualityLinkPreview: false,
    syncFullHistory: false,
    markOnlineOnConnect: true,
  });
  activeSock = sock;

  // Real sequential send queue (250ms spacing) kecuali delete agar moderasi tetap cepat
  const origSend = sock.sendMessage.bind(sock);
  let sendQueue = Promise.resolve();
  sock.sendMessage = (jid, content, opts) => {
    if (content && typeof content === 'object' && 'delete' in content && Object.keys(content).length === 1) {
      return origSend(jid, content, opts);
    }
    const task = sendQueue.then(async () => {
      await sleep(250);
      return origSend(jid, content, opts);
    });
    sendQueue = task.catch(() => {});
    return task;
  };

  if (USE_PAIRING_CODE && !sock.authState.creds.registered) {
    if (!BOT_NUMBER) {
      console.error('❌ BOT_NUMBER kosong! Isi di .env atau config.yml untuk pairing code.');
    } else {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(BOT_NUMBER);
          console.log(`\n🔑 PAIRING CODE: ${code}\n`);
        } catch (err) {
          console.error('Pairing gagal:', err.message);
        }
      }, 3000);
    }
  }

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', (u) => {
    const { connection, lastDisconnect } = u;
    if (connection === 'close') {
      if (isShuttingDown) return;
      const sc = new Boom(lastDisconnect?.error)?.output?.statusCode;
      if (sc !== DisconnectReason.loggedOut) {
        reconnectTimer = setTimeout(startBot, 5000);
      } else {
        console.log('Logout terdeteksi. Hapus folder ./session lalu pairing ulang.');
      }
    } else if (connection === 'open') {
      console.log(`✅ ${BOT_NAME} aktif (${BOT_NUMBER || 'tanpa nomor'})`);
    }
  });

  // Interval pemeliharaan: intro timeout, jadwal, reminder event, cleanup RAM/disk
  maintenanceTimer = setInterval(async () => {
    try {
      pruneMemoryMaps();
      pruneRvoCache();

      const now = Date.now();
      const limitMs = (cfg.group?.intro_timeout_hours || 24) * 3600 * 1000;

      for (const [gid, pend] of Object.entries(db.pendingIntros)) {
        const s = getGroupSettings(gid);
        if (!s.autokickintro) continue;
        for (const [num, joinedAt] of Object.entries(pend)) {
          if (db.intros[gid]?.[num]) {
            delete db.pendingIntros[gid][num];
            saveDB();
            continue;
          }
          if (now - joinedAt >= limitMs) {
            const meta = groupCache.get(gid) || (await sock.groupMetadata(gid).catch(() => null));
            const targetJid = resolveMemberJid(meta, num);
            await safeSend(sock, gid, {
              text: `⏰ *WAKTU INTRO HABIS*\n@${num} dikick otomatis.`,
              mentions: [targetJid],
            });
            await removeParticipantSafe(sock, gid, targetJid);
            delete db.pendingIntros[gid][num];
            saveDB();
          }
        }
      }

      for (const job of [...(db.scheduled || [])]) {
        if (now >= job.at) {
          await safeSend(sock, job.groupId, { text: `⏰ *JADWAL PESAN ARVX*\n${job.text}` });
          db.scheduled = db.scheduled.filter((x) => x.id !== job.id);
          saveDB();
        }
      }

      for (const [gid, evs] of Object.entries(db.events || {})) {
        for (const ev of evs) {
          if (!ev.reminded && ev.at && now >= ev.at - 3600 * 1000 && now < ev.at) {
            ev.reminded = true;
            saveDB();
            await safeSend(sock, gid, {
              text: `📅 *REMINDER EVENT - 1 JAM LAGI*\n🎯 ${ev.title}\n🕐 ${ev.when}\nSiap-siap!`,
            });
          }
        }
      }
    } catch (err) {
      console.error('[maintenance]', err.message);
    }
  }, 30 * 1000);

  // Interval auto-update seluruh library dari repo/npm resmi
  if (AUTO_UPDATE_CFG.enabled) {
    const intervalMs = AUTO_UPDATE_CFG.checkIntervalMinutes * 60 * 1000;
    updateTimer = setInterval(() => {
      runAutoUpdateCheck(sock).catch((err) => console.error('[updater]', err.message));
    }, intervalMs);
  }

  sock.ev.on('groups.update', async ([ev]) => {
    if (!ev?.id) return;
    try {
      const m = await sock.groupMetadata(ev.id);
      groupCache.set(ev.id, m);
    } catch {}
  });

  // ============ GROUP PARTICIPANTS ============
  sock.ev.on('group-participants.update', async (anu) => {
    try {
      const gid = normalizeJid(anu.id);
      if (isBotDisabled(gid)) return;
      const settings = getGroupSettings(gid);
      const metadata = await sock.groupMetadata(gid).catch(() => null);
      if (!metadata) return;
      groupCache.set(gid, metadata);
      const gname = metadata.subject || GROUP_NAME_DEFAULT;
      const isBotAdmin = isBotAdminIn(metadata.participants, sock);
      const parts = (anu.participants || []).map(normalizeJid).filter(Boolean);

      if (anu.action === 'add') {
        if (settings.antiraid && isBotAdmin) {
          const cur = (raidTracker.get(gid) || 0) + parts.length;
          raidTracker.set(gid, cur);
          if (cur >= (cfg.thresholds?.raid_max_joins || 5) && !settings.lockdown) {
            settings.lockdown = true;
            saveDB();
            try {
              await sock.groupSettingUpdate(gid, 'announcement');
            } catch {}
            await safeSend(sock, gid, {
              text: `🚨 *ANTI-RAID LOCKDOWN*\n${cur} akun masuk barengan. Ketik *${PREFIX}lockdown off*`,
            });
          }
        }

        for (const participant of parts) {
          const metaP = metadata.participants.find((x) => normalizeJid(x.id || x.jid) === participant);
          const realPn = metaP?.pn ? numOf(metaP.pn) : '';
          const userNum = realPn || numOf(participant);
          if (!userNum) continue;

          if (db.blacklist[gid]?.[userNum]) {
            if (isBotAdmin) {
              await safeSend(sock, gid, {
                text: `⛔ *BLACKLIST*\n@${userNum} diblokir permanen.`,
                mentions: [participant],
              });
              await removeParticipantSafe(sock, gid, participant);
            }
            continue;
          }

          const code = makeVerifCode();
          db.verifCodes[gid] ??= {};
          db.verifCodes[gid][userNum] = code;
          db.pendingIntros[gid] ??= {};
          db.pendingIntros[gid][userNum] = Date.now();
          saveDB();

          if (settings.scamcheck && realPn) {
            const { score, why } = scamScoreFor(realPn);
            if (score >= 2) {
              await safeSend(sock, gid, {
                text: `⚠️ *SCAM CHECK*\n👤 @${userNum}\n🔍 ${why}\nAdmin pantau!`,
                mentions: [participant],
              });
            }
          }

          if (settings.antifakeadmin && metaP?.tag && /admin|owner/i.test(metaP.tag) && !isParticipantAdmin(metadata.participants, participant)) {
            await safeSend(sock, gid, {
              text: `⚠️ @${userNum} pake tag "${metaP.tag}" tapi BUKAN admin!`,
              mentions: [participant],
            });
          }

          if (settings.welcome) {
            await safeSend(sock, gid, {
              text: `Halo @${userNum}! 👋\nKode verif kamu: *${code}*\nKetik *${PREFIX}verif ${code}* setelah isi intro.\n\n${INTRO_CARD_TEXT}`,
              mentions: [participant],
            });
          }
        }
      } else if (anu.action === 'remove' || anu.action === 'leave') {
        for (const participant of parts) {
          const metaP = metadata.participants.find((x) => normalizeJid(x.id || x.jid) === participant);
          const userNum = (metaP?.pn ? numOf(metaP.pn) : '') || numOf(participant);
          if (db.pendingIntros[gid]?.[userNum]) {
            delete db.pendingIntros[gid][userNum];
            saveDB();
          }
          await safeSend(sock, gid, {
            text: `👋 Selamat tinggal @${userNum}! Semoga betah di luar sana!`,
            mentions: [participant],
          });
        }
      } else if (anu.action === 'promote' || anu.action === 'demote') {
        for (const participant of parts) {
          await sendOwnerLog(sock, gname, anu.action.toUpperCase(), numOf(participant), 'Perubahan admin di grup');
        }
      }
    } catch (err) {
      console.error('[group-participants]', err.message);
    }
  });

  // ============ REACTIONS ============
  sock.ev.on('messages.reaction', async (reactions) => {
    try {
      for (const r of reactions) {
        const gid = normalizeJid(r.key.remoteJid);
        if (!gid.endsWith('@g.us') || isBotDisabled(gid)) continue;
        const s = getGroupSettings(gid);
        const sender = normalizeJid(r.key.participant || '');
        const snum = numOf(sender);
        const emoji = r.reaction?.text || '';
        const key = `${gid}_${snum}_${r.key.id}`;

        if (!emoji) {
          const old = reactionLog.get(key);
          if (old && s.antihapusreaksi) {
            await safeSend(sock, gid, {
              text: `🗑️ *ANTI-HAPUS REAKSI*\n👤 @${snum} ngehapus reaksi "${old.emoji}"`,
              mentions: [sender],
            });
          }
          reactionLog.delete(key);
          continue;
        }

        reactionLog.set(key, { emoji, at: Date.now() });

        if (s.antistickerspam) {
          const maxReact = cfg.thresholds?.reaction_spam_max || 10;
          const winSec = cfg.thresholds?.reaction_spam_window_sec || 60;
          const count = recordWindowEvent(reactionWindows, `${gid}_${snum}`, winSec);
          if (count > maxReact) {
            reactionWindows.delete(`${gid}_${snum}`);
            const meta = groupCache.get(gid) || (await sock.groupMetadata(gid).catch(() => null));
            const isBotAdm = isBotAdminIn(meta?.participants || [], sock);
            await handleViolation(sock, gid, meta?.subject || GROUP_NAME_DEFAULT, sender, snum, null, 'Spam reaksi', isBotAdm, false);
          }
        }

        db.reacts[gid] ??= {};
        db.reacts[gid][emoji] = (db.reacts[gid][emoji] || 0) + 1;
        saveDB();
      }
    } catch (err) {
      console.log('[reaction]', err.message);
    }
  });

  // ============ MESSAGES UPSERT ============
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    try {
      if (type !== 'notify') return;
      for (const m of messages) {
        if (!m?.message) continue;
        if (m.key.fromMe) continue;
        if (m.key.remoteJid === 'status@broadcast') continue;

        const from = normalizeJid(m.key.remoteJid);
        const isGroup = from.endsWith('@g.us');
        const settings = isGroup ? getGroupSettings(from) : null;

        // Simpan cache view-once (aman: setelah filter fromMe/status dan id disanitasi)
        const voData = extractViewOnce(m.message);
        if (voData && m.key.id && ['imageMessage', 'videoMessage', 'audioMessage'].includes(voData.mediaKey)) {
          try {
            const buf = await downloadMedia(voData.payload, voData.mediaKey.replace('Message', ''));
            const ext = voData.mediaKey === 'imageMessage' ? 'jpg' : voData.mediaKey === 'videoMessage' ? 'mp4' : 'ogg';
            const mime = voData.payload.mimetype || (ext === 'ogg' ? 'audio/ogg; codecs=opus' : undefined);
            const safeId = sanitizeFileId(m.key.id);
            const file = path.join(RVO_DIR, `${safeId}.${ext}`);
            fs.writeFileSync(file, buf);
            RVO_CACHE.set(m.key.id, {
              file,
              type: voData.mediaKey,
              mimetype: mime,
              from: normalizeJid(m.key.participant || m.key.remoteJid),
              at: Date.now(),
            });
          } catch {}
        }

        const bodyAwal = extractBody(m.message);
        const isOnCmd = bodyAwal.trim().toLowerCase() === `${PREFIX}on` || bodyAwal.trim().toLowerCase() === '.on';
        if (isGroup && isBotDisabled(from) && !isOnCmd) continue;

        // Anti-Disappearing (dengan cooldown 30 menit agar tidak spam)
        if (isGroup && settings?.antidisappearing && m.message.ephemeralMessage) {
          const last = disappearingNoticeAt.get(from) || 0;
          if (Date.now() - last > DISAPPEARING_NOTICE_COOLDOWN_MS) {
            disappearingNoticeAt.set(from, Date.now());
            await safeSend(sock, from, {
              text: '⏳ *DISAPPEARING TERDETEKSI*\nGrup ini memakai pesan sementara. Bukti bisa hilang otomatis, admin harap pantau.',
            });
          }
        }

        // Anti-Delete REVOKE
        if (isGroup && m.message.protocolMessage?.type === 0) {
          if (settings?.antidelete) {
            const delId = m.message.protocolMessage.key?.id;
            const cached = delId ? messageStore.get(delId) : null;
            if (cached && !cached.isAdmin) {
              if (cached.media) {
                try {
                  await safeSend(sock, from, {
                    [cached.mediaType]: cached.media,
                    caption: `👁️ *ANTI-DELETE ${cached.docType || 'MEDIA'}*\n👤 @${cached.senderNumber}`,
                    mentions: [cached.sender],
                  });
                } catch {
                  await safeSend(sock, from, {
                    text: `👁️ *ANTI-DELETE ${cached.docType || 'MEDIA'}*\n👤 @${cached.senderNumber}\nFile: ${cached.fileName || '-'}`,
                    mentions: [cached.sender],
                  });
                }
              } else {
                await safeSend(sock, from, {
                  text: `👁️ *ANTI-DELETE*\n👤 @${cached.senderNumber}\n💬 "${cached.text || cached.fileName || '(media tidak tercache)'}"`,
                  mentions: [cached.sender],
                });
              }
            }
          }
          continue;
        }

        // Anti-Edit (perbaikan: ambil ID pesan asli dari protocolMessage.key.id)
        const editedProto = m.message.editedMessage?.message?.protocolMessage || m.message.protocolMessage;
        const editedMsg = editedProto?.editedMessage;
        if (isGroup && editedMsg && settings?.antiedit) {
          const origId = editedProto?.key?.id || m.key.id;
          const orig = messageStore.get(origId);
          const newText = extractBody(editedMsg) || '(media diedit)';
          if (orig && orig.text && orig.text !== newText) {
            await safeSend(sock, from, {
              text: `✏️ *ANTI-EDIT*\n👤 @${orig.senderNumber}\nDari: "${orig.text}"\nJadi: "${newText}"`,
              mentions: [orig.sender],
            });
          }
          continue;
        }

        // Anti-ViewOnce + Anti-Zap
        const isZap = Boolean(m.message.instantMessage || voData?.inner?.instantMessage);
        if (isGroup && voData && (settings?.antiviewonce || settings?.antizap)) {
          const senderTmp = normalizeJid(m.key.participant || m.participant || '');
          const label = isZap ? 'ANTI-ZAPS' : 'ANTI-VIEWONCE';
          try {
            if (voData.mediaKey === 'imageMessage') {
              const buf = await downloadMedia(voData.payload, 'image');
              await safeSend(sock, from, { image: buf, caption: `👁️ *${label}*\n👤 @${numOf(senderTmp)}`, mentions: [senderTmp] });
            } else if (voData.mediaKey === 'videoMessage') {
              const buf = await downloadMedia(voData.payload, 'video');
              await safeSend(sock, from, { video: buf, caption: `👁️ *${label}*\n👤 @${numOf(senderTmp)}`, mentions: [senderTmp] });
            } else if (voData.mediaKey === 'audioMessage') {
              const buf = await downloadMedia(voData.payload, 'audio');
              await safeSend(sock, from, {
                audio: buf,
                mimetype: voData.payload.mimetype || 'audio/ogg; codecs=opus',
                ptt: Boolean(voData.payload.ptt),
              });
            } else if (voData.mediaKey === 'conversation' || voData.mediaKey === 'extendedTextMessage') {
              const voText = extractBody(voData.inner);
              await safeSend(sock, from, {
                text: `👁️ *${label} TEKS*\n👤 @${numOf(senderTmp)}\n💬 "${voText}"`,
                mentions: [senderTmp],
              });
            }
          } catch {
            await safeSend(sock, from, {
              text: `👁️ Ada pesan 1x liat dari @${numOf(senderTmp)} tapi gagal dibuka.`,
              mentions: [senderTmp],
            });
          }
          continue;
        }

        // Poll Update (simpan vote agar .hasilpoll akurat)
        if (m.message.pollUpdateMessage) {
          const pollId = m.message.pollUpdateMessage.pollCreationMessageKey?.id;
          const voter = normalizeJid(m.key.participant || m.key.remoteJid);
          if (pollId && isGroup && db.polls[from]?.[pollId]) {
            db.polls[from][pollId].votes ??= {};
            db.polls[from][pollId].votes[numOf(voter)] = Date.now();
            saveDB();
          }
          continue;
        }

        if (m.message.pollCreationMessage) {
          continue;
        }

        const sender = normalizeJid(isGroup ? (m.key.participant || m.participant || '') : from);
        if (!sender) continue;
        const senderNumber = numOf(sender);
        const groupMetadata = isGroup ? (groupCache.get(from) || (await sock.groupMetadata(from).catch(() => null))) : null;
        if (groupMetadata) groupCache.set(from, groupMetadata);
        const groupName = groupMetadata?.subject || GROUP_NAME_DEFAULT;
        const participants = groupMetadata?.participants || [];
        const isOwner = await isOwnerSender(m, sender, participants, sock);
        const isAdmin = isParticipantAdmin(participants, sender);
        const isBotAdmin = isGroup ? isBotAdminIn(participants, sock) : false;
        const body = extractBody(m.message);
        const ctxInfo = getContextInfo(m.message);

        // Auto-Mute check
        const muteKey = `${from}_${senderNumber}`;
        const muteExp = muteUntil.get(muteKey);
        if (isGroup && muteExp && Date.now() < muteExp && !isAdmin && !isOwner) {
          try {
            await sock.sendMessage(from, { delete: m.key });
          } catch {}
          continue;
        }

        // Simpan cache Anti-Delete (batas ukuran media 5MB)
        if (isGroup && m.key.id) {
          const entry = {
            sender,
            senderNumber,
            text: body,
            isAdmin: isAdmin || isOwner,
            media: null,
            mediaType: null,
            docType: null,
            fileName: null,
          };
          try {
            const mediaChecks = [
              ['imageMessage', 'image', 'MEDIA'],
              ['videoMessage', 'video', 'VIDEO'],
              ['audioMessage', 'audio', 'VN'],
              ['stickerMessage', 'sticker', 'STIKER'],
              ['documentMessage', 'document', 'DOKUMEN'],
            ];
            for (const [msgKey, dlType, docLabel] of mediaChecks) {
              const payload = m.message[msgKey];
              if (!payload) continue;
              entry.mediaType = dlType;
              entry.docType = docLabel;
              entry.fileName = payload.fileName || '';
              const declaredLen = Number(payload.fileLength || 0);
              if (declaredLen === 0 || declaredLen <= MAX_MEDIA_CACHE_BYTES) {
                const buf = await downloadMedia(payload, dlType);
                if (buf.length <= MAX_MEDIA_CACHE_BYTES) entry.media = buf;
              }
              break;
            }
          } catch {}
          messageStore.set(m.key.id, entry);
        }

        if (m.pushName && senderNumber && db.usernames[senderNumber] !== m.pushName) {
          db.usernames[senderNumber] = m.pushName;
          saveDB();
        }

        // Anti-Impersonasi username mirip
        if (isGroup && settings?.antiimpersonasi && m.pushName && !isAdmin && !isOwner) {
          const ownerName = db.usernames[OWNER_NUMBER] || 'ARVX';
          if (isSimilarUsername(m.pushName, GROUP_NAME_DEFAULT) || isSimilarUsername(m.pushName, ownerName)) {
            await safeSend(sock, from, {
              text: `⚠️ @${senderNumber} pake nama mirip admin/owner (${m.pushName}). Cek nomornya!`,
              mentions: [sender],
            });
          }
        }

        const coolKey = `${from}_${senderNumber}`;
        const isCommand = body.startsWith(PREFIX);

        // Moderasi grup (non-admin & non-owner)
        if (isGroup && !isAdmin && !isOwner) {
          // Anti-Sticker Spam (sekarang benar-benar mendeteksi pesan stiker)
          if (settings.antistickerspam && m.message.stickerMessage) {
            const maxSt = cfg.thresholds?.sticker_spam_max || 6;
            const stWin = cfg.thresholds?.sticker_spam_window_sec || 15;
            if (recordWindowEvent(stickerWindows, coolKey, stWin) > maxSt) {
              stickerWindows.delete(coolKey);
              await handleViolation(sock, from, groupName, sender, senderNumber, m.key, 'Spam stiker', isBotAdmin, false);
              continue;
            }
          }

          if (settings.antivirtex && body.length > (cfg.thresholds?.virtex_max_chars || 4000)) {
            await handleViolation(sock, from, groupName, sender, senderNumber, m.key, 'Virtex / Teks Crash >4000 karakter', isBotAdmin, true);
            continue;
          }

          // Sliding-window antispam (perbaikan: tidak me-reset TTL terus-menerus)
          if (settings.antispam) {
            const maxMsg = cfg.thresholds?.spam_max_messages || 5;
            const winSec = cfg.thresholds?.spam_window_sec || 5;
            if (recordWindowEvent(spamWindows, coolKey, winSec) > maxMsg) {
              spamWindows.delete(coolKey);
              muteUntil.set(coolKey, Date.now() + 5 * 60 * 1000);
              await handleViolation(sock, from, groupName, sender, senderNumber, m.key, 'Spam / Flood - Auto Mute 5 menit', isBotAdmin, false);
              continue;
            }
          }

          const mentioned = mentionsOf(ctxInfo?.mentionedJid || []);
          if (
            settings.antiall &&
            (body.toLowerCase().includes('@all') || (mentioned.length >= Math.max(1, participants.length - 1) && participants.length > 5))
          ) {
            await handleViolation(sock, from, groupName, sender, senderNumber, m.key, 'Spam @all / Tag Semua', isBotAdmin, false);
            continue;
          }

          if (settings.antitag && mentioned.length > (cfg.thresholds?.max_mentions || 5)) {
            await handleViolation(sock, from, groupName, sender, senderNumber, m.key, 'Tag Massal / Hidetag', isBotAdmin, false);
            continue;
          }

          if (settings.antilink) {
            if (/call\.whatsapp\.com/i.test(body)) {
              await handleViolation(sock, from, groupName, sender, senderNumber, m.key, 'Link Call Palsu - hanya admin boleh share call link', isBotAdmin, false);
              continue;
            }
            const urls = body.match(/https?:\/\/[^\s]+|(?:chat\.whatsapp\.com|t\.me|telegram\.me|discord\.gg|bit\.ly)\/[^\s]*/gi) || [];
            const hasDisallowedLink = urls.some((u) => {
              if (WHITELIST_CODE && new RegExp(`chat\\.whatsapp\\.com\\/${WHITELIST_CODE}(?:[/?#]|$)`, 'i').test(u)) {
                return false;
              }
              return true;
            });
            if (hasDisallowedLink) {
              await handleViolation(sock, from, groupName, sender, senderNumber, m.key, 'Kirim Link / Promosi Luar', isBotAdmin, false);
              continue;
            }
          }

          if (settings.antipromosi && /\b(promo|diskon|join grup|slot|gacor|jual|dijual|open order|ready stock)\b/i.test(body)) {
            await handleViolation(sock, from, groupName, sender, senderNumber, m.key, 'Promosi / Jualan tanpa izin', isBotAdmin, false);
            continue;
          }

          if (settings.antifakeadmin && /\b(saya admin|gue admin|aku owner|admin arvx)\b/i.test(body)) {
            await safeSend(sock, from, {
              text: `⚠️ @${senderNumber} ngaku admin, tapi sistem: BUKAN ADMIN.`,
              mentions: [sender],
            });
          }

          if (settings.smarttext && body.length > 20 && !isCommand) {
            const phone = body.match(/\+?\d{10,15}/)?.[0];
            const email = body.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i)?.[0];
            const date = body.match(/\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{1,2}\s+(jan|feb|mar|apr|mei|jun|jul|agu|sep|okt|nov|des)[a-z]*\s+\d{4}/i)?.[0];
            if (phone || email || date) {
              db.smart[from] ??= [];
              db.smart[from].push({
                by: senderNumber,
                byJid: sender,
                phone: phone || '-',
                email: email || '-',
                date: date || '-',
                text: body.slice(0, 80),
                at: Date.now(),
              });
              if (db.smart[from].length > 50) db.smart[from] = db.smart[from].slice(-50);
              saveDB();
            }
          }

          if (cooldown.get(coolKey) && !isCommand) continue;
          cooldown.set(coolKey, 1);
        }

        // Intro detector
        if (isGroup && body.includes('𝐈𝐍𝐓𝐑𝐎 𝐂𝐀𝐑𝐃') && body.includes('Nama :')) {
          if (cooldown.get(`intro_${coolKey}`)) continue;
          cooldown.set(`intro_${coolKey}`, 1);
          const nama = body.match(/Nama\s*:\s*(.+)/i)?.[1]?.trim() || '';
          const umur = body.match(/Umur\s*:\s*(.+)/i)?.[1]?.trim() || '';
          const gender = body.match(/Gender\s*:\s*(.+)/i)?.[1]?.trim() || '';
          const asal = body.match(/Asal\s*:\s*(.+)/i)?.[1]?.trim() || '';
          if (!nama || !umur || !gender || !asal) {
            await safeSend(sock, from, { text: `⚠️ @${senderNumber}, intro belum lengkap!`, mentions: [sender] }, { quoted: m });
          } else {
            db.intros[from] ??= {};
            db.intros[from][senderNumber] = {
              ...(db.intros[from][senderNumber] || {}),
              nama,
              umur,
              gender,
              asal,
              waktu: new Date().toLocaleString('id-ID', { timeZone: BOT_TIMEZONE }),
            };
            delete db.pendingIntros[from]?.[senderNumber];
            saveDB();
            await safeSend(sock, from, {
              text: `✅ *INTRO DITERIMA*\nNama: ${nama} | Umur: ${umur} | Gender: ${gender} | Asal: ${asal}\nSelamat bergabung @${senderNumber}! Sekarang ketik *${PREFIX}verif [kode]*`,
              mentions: [sender],
            }, { quoted: m });
          }
          continue;
        }

        if (!isCommand) continue;
        const args = body.slice(PREFIX.length).trim().split(/\s+/);
        const command = (args.shift() || '').toLowerCase();
        const text = args.join(' ');
        const getTargets = () => {
          const men = mentionsOf(ctxInfo?.mentionedJid || []);
          const q = normalizeJid(ctxInfo?.participant || '');
          return men.length ? men : (q ? [q] : []);
        };
        const getTarget = () => getTargets()[0] || '';

        switch (command) {
          case 'off': {
            if (!isGroup) break;
            if (!isAdmin && !isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Admin!' }, { quoted: m });
              break;
            }
            db.disabled[from] = true;
            saveDB();
            await safeSend(sock, from, { text: `🔴 Bot dimatiin di grup ini. Ketik *${PREFIX}on* buat nyalain lagi.` });
            break;
          }
          case 'on': {
            if (!isGroup) break;
            if (!isAdmin && !isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Admin!' }, { quoted: m });
              break;
            }
            delete db.disabled[from];
            saveDB();
            await safeSend(sock, from, { text: '🟢 Bot nyala lagi!' });
            break;
          }
          case 'verif': {
            if (!isGroup) break;
            const expect = db.verifCodes[from]?.[senderNumber];
            if (!expect) {
              await safeSend(sock, from, { text: 'Kamu belum punya kode verif. Keluar-masuk lagi biar dapet kode.' }, { quoted: m });
              break;
            }
            if (text.trim() === String(expect)) {
              db.intros[from] ??= {};
              db.intros[from][senderNumber] = {
                ...(db.intros[from][senderNumber] || {}),
                verified: true,
                verifiedAt: Date.now(),
              };
              delete db.pendingIntros[from]?.[senderNumber];
              delete db.verifCodes[from]?.[senderNumber];
              saveDB();
              await safeSend(sock, from, {
                text: `✅ *VERIFIKASI BERHASIL*\n@${senderNumber} resmi terverifikasi ${GROUP_NAME_DEFAULT}!`,
                mentions: [sender],
              }, { quoted: m });
            } else {
              await safeSend(sock, from, { text: '❌ Kode salah! Cek kode di pesan welcome.' }, { quoted: m });
            }
            break;
          }
          case 'lib': {
            const catalog = getLibraryCatalog();
            let t = `╭━━━ 📚 LIBRARY BOT ${GROUP_NAME_DEFAULT} ━━━╮\nTotal: ${catalog.length} library resmi\n\n`;
            for (const item of catalog) {
              t += `📦 ${item.pkg} — v${item.version}\n🌐 ${item.web}\n\n`;
            }
            t += `Owner: ketik *${PREFIX}cekupdate* atau *${PREFIX}update*.`;
            await safeSend(sock, from, { text: t }, { quoted: m });
            break;
          }
          case 'cekupdate': {
            if (!isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Owner!' }, { quoted: m });
              break;
            }
            await safeSend(sock, from, { text: '🔍 Mengecek versi terbaru seluruh library dari npm & GitHub resmi...' }, { quoted: m });
            const res = await checkForUpdates();
            if (!res.updates.length && !res.errors.length) {
              await safeSend(sock, from, { text: `✅ Semua ${res.all.length} library sudah versi terbaru.` }, { quoted: m });
              break;
            }
            const lines = [`📦 *HASIL CEK UPDATE (${res.updates.length} tersedia)*`];
            for (const u of res.updates) {
              lines.push(`• ${u.pkg}: ${u.current} → ${u.latest}\n  ${u.source}`);
            }
            for (const e of res.errors) {
              lines.push(`⚠️ ${e.pkg}: gagal cek (${e.error})`);
            }
            if (res.updates.length) lines.push(`\nKetik *${PREFIX}update* untuk memasang pembaruan.`);
            await safeSend(sock, from, { text: lines.join('\n') }, { quoted: m });
            break;
          }
          case 'update': {
            if (!isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Owner!' }, { quoted: m });
              break;
            }
            await safeSend(sock, from, { text: '⚙️ Menjalankan auto-update seluruh library dari sumber resmi...' }, { quoted: m });
            const out = await runAutoUpdateCheck(sock, true);
            if (out.skipped) {
              await safeSend(sock, from, { text: out.reason }, { quoted: m });
              break;
            }
            if (!out.check.updates.length) {
              await safeSend(sock, from, { text: '✅ Tidak ada pembaruan baru. Semua library sudah terbaru.' }, { quoted: m });
              break;
            }
            await safeSend(sock, from, { text: formatUpdateReport(out) }, { quoted: m });
            break;
          }
          case 'ping':
          case 'p': {
            await safeSend(sock, from, { text: `Pong! ${BOT_NAME} aktif.` }, { quoted: m });
            break;
          }
          case 'menu':
          case 'help': {
            const menuText =
              `╭━━━ ${BOT_NAME} ━━━╮\n` +
              `👤 @${senderNumber}\n\n` +
              `📋 MEMBER\n` +
              `${PREFIX}intro | ${PREFIX}listintro | ${PREFIX}verif [kode] | ${PREFIX}linkgrup\n` +
              `${PREFIX}s / ${PREFIX}stiker | ${PREFIX}steks [teks] | ${PREFIX}rvo | ${PREFIX}cekweb [url]\n` +
              `${PREFIX}scamcek @user | ${PREFIX}cekadmin @user | ${PREFIX}report [alasan]\n` +
              `${PREFIX}hasilpoll | ${PREFIX}topreact | ${PREFIX}smart | ${PREFIX}lib | ${PREFIX}ping\n\n` +
              `🛡️ ADMIN\n` +
              `${PREFIX}on | ${PREFIX}off | ${PREFIX}defense | ${PREFIX}lockdown on/off | ${PREFIX}lock | ${PREFIX}unlock | ${PREFIX}onlyadmin\n` +
              `${PREFIX}ban | ${PREFIX}unban | ${PREFIX}listban | ${PREFIX}warn | ${PREFIX}resetwarn\n` +
              `${PREFIX}kick | ${PREFIX}promote | ${PREFIX}demote | ${PREFIX}grup buka/tutup\n` +
              `${PREFIX}tagall | ${PREFIX}hidetag | ${PREFIX}cekintro | ${PREFIX}kickunverified | ${PREFIX}resetlink\n` +
              `${PREFIX}pin | ${PREFIX}poll judul | opsi1,opsi2 | ${PREFIX}event judul | tanggal | ${PREFIX}jadwal [detik] [pesan]\n` +
              `${PREFIX}channelpost [pesan]\n` +
              `⚙️ Toggle: ${PREFIX}${DEFENSE_KEYS.join('/')} on/off\n\n` +
              `👑 OWNER\n` +
              `${PREFIX}cekupdate | ${PREFIX}update | ${PREFIX}dmlog on/off | ${PREFIX}communitykick @user`;
            await safeSend(sock, from, { text: menuText, mentions: [sender] }, { quoted: m });
            break;
          }
          case 'defense': {
            if (!isGroup) break;
            if (!isAdmin && !isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Admin!' }, { quoted: m });
              break;
            }
            const s = getGroupSettings(from);
            const ic = (v) => (v ? '🟢 ON' : '🔴 OFF');
            await safeSend(sock, from, {
              text:
                `🛡️ *DEFENSE PANEL — ${GROUP_NAME_DEFAULT}*\n` +
                `Bot: ${isBotDisabled(from) ? '🔴 OFF' : '🟢 ON'} | Lockdown: ${ic(s.lockdown)}\n` +
                `AntiLink: ${ic(s.antilink)} | AntiSpam: ${ic(s.antispam)} | AntiVirtex: ${ic(s.antivirtex)}\n` +
                `AntiTag: ${ic(s.antitag)} | Anti@All: ${ic(s.antiall)} | AntiPromosi: ${ic(s.antipromosi)}\n` +
                `AntiDelete: ${ic(s.antidelete)} | AntiEdit: ${ic(s.antiedit)} | AntiViewOnce: ${ic(s.antiviewonce)}\n` +
                `AntiZap: ${ic(s.antizap)} | AntiStickerSpam: ${ic(s.antistickerspam)}\n` +
                `AntiFakeAdmin: ${ic(s.antifakeadmin)} | AntiImpersonasi: ${ic(s.antiimpersonasi)}\n` +
                `ScamCheck: ${ic(s.scamcheck)} | AntiDisappearing: ${ic(s.antidisappearing)}\n` +
                `AntiHapusReaksi: ${ic(s.antihapusreaksi)} | AntiPollPalsu: ${ic(s.antipollpalsu)}\n` +
                `SmartText: ${ic(s.smarttext)} | AntiRaid: ${ic(s.antiraid)} | Welcome: ${ic(s.welcome)}\n` +
                `AutoKickIntro: ${ic(s.autokickintro)}\n` +
                `Blacklist: ${Object.keys(db.blacklist[from] || {}).length} | Reports: ${(db.reports || []).filter((r) => r.group === from).length}`,
            }, { quoted: m });
            break;
          }
          case 'antilink':
          case 'antispam':
          case 'antivirtex':
          case 'antitag':
          case 'antiraid':
          case 'antidelete':
          case 'autokickintro':
          case 'welcome':
          case 'antiall':
          case 'antiedit':
          case 'antiviewonce':
          case 'antizap':
          case 'antistickerspam':
          case 'antifakeadmin':
          case 'antiimpersonasi':
          case 'scamcheck':
          case 'antipromosi':
          case 'antidisappearing':
          case 'antihapusreaksi':
          case 'antipollpalsu':
          case 'smarttext': {
            if (!isGroup) break;
            if (!isAdmin && !isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Admin!' }, { quoted: m });
              break;
            }
            const s = getGroupSettings(from);
            const arg = text.trim().toLowerCase();
            if (arg === 'on') {
              s[command] = true;
              saveDB();
              await safeSend(sock, from, { text: `🛡️ ${command} ON` }, { quoted: m });
            } else if (arg === 'off') {
              s[command] = false;
              saveDB();
              await safeSend(sock, from, { text: `⚠️ ${command} OFF` }, { quoted: m });
            } else {
              await safeSend(sock, from, { text: `${command}: ${s[command] ? '🟢 ON' : '🔴 OFF'}` }, { quoted: m });
            }
            break;
          }
          case 'dmlog': {
            if (!isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Owner!' }, { quoted: m });
              break;
            }
            const arg = text.trim().toLowerCase();
            if (arg === 'on') {
              db.global.dmLog = true;
              saveDB();
              await safeSend(sock, from, { text: '✅ DM Log ON' }, { quoted: m });
            } else if (arg === 'off') {
              db.global.dmLog = false;
              saveDB();
              await safeSend(sock, from, { text: '⚠️ DM Log OFF' }, { quoted: m });
            } else {
              await safeSend(sock, from, { text: `DM Log: ${db.global.dmLog ? 'ON' : 'OFF'}` }, { quoted: m });
            }
            break;
          }
          case 'report':
          case 'lapor': {
            if (!isGroup) break;
            const admins = participants
              .filter((p) => p.admin === 'admin' || p.admin === 'superadmin')
              .map((p) => normalizeJid(p.id || p.jid))
              .filter(Boolean);
            const reportedText = extractBody(ctxInfo?.quotedMessage) || text || '(tanpa teks)';
            db.reports.push({ group: from, by: senderNumber, text: reportedText, at: Date.now(), reason: text });
            if (db.reports.length > 200) db.reports = db.reports.slice(-200);
            saveDB();
            await safeSend(sock, from, {
              text: `📩 *LAPORAN DITERIMA*\nDari: @${senderNumber}\nIsi yang dilaporin: "${reportedText}"\nAdmin akan cek!`,
              mentions: [...admins, sender],
            });
            await sendOwnerLog(sock, groupName, 'REPORT MEMBER', senderNumber, reportedText.slice(0, 100));
            break;
          }
          case 'lock':
          case 'lockdown': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            const s = getGroupSettings(from);
            if (text.trim().toLowerCase() === 'off') {
              s.lockdown = false;
              saveDB();
              try {
                await sock.groupSettingUpdate(from, 'not_announcement');
              } catch {}
              await safeSend(sock, from, { text: '✅ LOCKDOWN OFF' });
              break;
            }
            s.lockdown = true;
            s.antilink = s.antispam = s.antivirtex = s.antitag = s.antiraid = s.antiall = s.antipromosi = true;
            saveDB();
            try {
              await sock.groupSettingUpdate(from, 'announcement');
            } catch {}
            await safeSend(sock, from, { text: '🚨 LOCKDOWN ON — Grup dikunci + semua perisai aktif.' });
            break;
          }
          case 'unlock': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            const s = getGroupSettings(from);
            s.lockdown = false;
            saveDB();
            try {
              await sock.groupSettingUpdate(from, 'not_announcement');
            } catch {}
            await safeSend(sock, from, { text: '✅ Grup dibuka.' });
            break;
          }
          case 'onlyadmin': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            try {
              await sock.groupSettingUpdate(from, 'announcement');
            } catch {}
            await safeSend(sock, from, { text: '🔒 Mode Only Admin: cuma admin bisa chat.' });
            break;
          }
          case 'resetlink': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            try {
              const code = await sock.groupRevokeInvite(from);
              const link = `https://chat.whatsapp.com/${code}`;
              await safeSend(sock, from, { text: `🔗 *LINK BARU ${GROUP_NAME_DEFAULT}*\n${link}\nLink lama sudah tidak berlaku!` });
              await sendOwnerLog(sock, groupName, 'RESET LINK', senderNumber, link);
            } catch (err) {
              await safeSend(sock, from, { text: `Reset link gagal: ${err.message}.` }, { quoted: m });
            }
            break;
          }
          case 'ban': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            const target = getTarget();
            if (!target) {
              await safeSend(sock, from, { text: `Tag member! ${PREFIX}ban @user alasan` }, { quoted: m });
              break;
            }
            if (isOwnerJid(target, participants)) {
              await safeSend(sock, from, { text: '❌ Tidak bisa ban Owner!' }, { quoted: m });
              break;
            }
            const metaT = participants.find((p) => normalizeJid(p.id || p.jid) === target);
            const tn = (metaT?.pn ? numOf(metaT.pn) : '') || numOf(target);
            const reason = text.replace(/@\S+/g, '').trim() || 'Blacklist admin';
            db.blacklist[from] ??= {};
            db.blacklist[from][tn] = {
              reason,
              by: senderNumber,
              date: new Date().toLocaleString('id-ID', { timeZone: BOT_TIMEZONE }),
            };
            saveDB();
            await safeSend(sock, from, { text: `🔨 *BLACKLIST*\n@${tn}\nAlasan: ${reason}`, mentions: [target] });
            await removeParticipantSafe(sock, from, target);
            break;
          }
          case 'unban': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const n = text.replace(/[^0-9]/g, '');
            if (!n) {
              await safeSend(sock, from, { text: `Contoh: ${PREFIX}unban 628xxx` }, { quoted: m });
              break;
            }
            if (db.blacklist[from]?.[n]) {
              delete db.blacklist[from][n];
              saveDB();
              await safeSend(sock, from, { text: `✅ +${n} di-unban.` }, { quoted: m });
            } else {
              await safeSend(sock, from, { text: 'Nomor tidak ada di blacklist.' }, { quoted: m });
            }
            break;
          }
          case 'listban': {
            if (!isGroup) break;
            const bans = Object.entries(db.blacklist[from] || {});
            if (!bans.length) {
              await safeSend(sock, from, { text: '✅ Blacklist kosong.' }, { quoted: m });
              break;
            }
            let t = `🚫 *BLACKLIST (${bans.length})*\n`;
            bans.forEach(([n, i], idx) => {
              t += `${idx + 1}. +${n} — ${i.reason}\n`;
            });
            await safeSend(sock, from, { text: t }, { quoted: m });
            break;
          }
          case 'warn': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const t = getTarget();
            if (!t) {
              await safeSend(sock, from, { text: 'Tag / balas member!' }, { quoted: m });
              break;
            }
            if (isOwnerJid(t, participants)) {
              await safeSend(sock, from, { text: '❌ Tidak bisa warn Owner!' }, { quoted: m });
              break;
            }
            await handleViolation(sock, from, groupName, t, numOf(t), null, `Warn manual oleh +${senderNumber}`, isBotAdmin, false);
            break;
          }
          case 'resetwarn': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const t = getTarget();
            if (!t) {
              await safeSend(sock, from, { text: 'Tag member!' }, { quoted: m });
              break;
            }
            if (db.warns[from]) db.warns[from][numOf(t)] = 0;
            saveDB();
            await safeSend(sock, from, { text: `✅ Warn @${numOf(t)} reset 0.`, mentions: [t] }, { quoted: m });
            break;
          }
          case 'kickunverified': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            const pend = db.pendingIntros[from] || {};
            const unv = Object.keys(pend).filter((n) => !db.intros[from]?.[n]);
            if (!unv.length) {
              await safeSend(sock, from, { text: '✅ Tidak ada yang belum intro.' }, { quoted: m });
              break;
            }
            const targets = unv.map((n) => resolveMemberJid(groupMetadata, n));
            await safeSend(sock, from, { text: `🧹 Kick ${targets.length} belum intro...`, mentions: targets });
            try {
              await sock.groupParticipantsUpdate(from, targets, 'remove');
            } catch {}
            unv.forEach((n) => delete db.pendingIntros[from][n]);
            saveDB();
            break;
          }
          case 'intro': {
            await safeSend(sock, from, { text: INTRO_CARD_TEXT }, { quoted: m });
            break;
          }
          case 'linkgrup': {
            await safeSend(sock, from, {
              text: GROUP_LINK ? `🔗 Link ${GROUP_NAME_DEFAULT}:\n${GROUP_LINK}` : 'Link grup belum diisi di config.yml.',
            }, { quoted: m });
            break;
          }
          case 'listintro': {
            if (!isGroup) break;
            const ent = Object.entries(db.intros[from] || {});
            if (!ent.length) {
              await safeSend(sock, from, { text: 'Belum ada yang intro.' }, { quoted: m });
              break;
            }
            let t = `📑 *INTRO (${ent.length})*\n`;
            const mentions = [];
            ent.forEach(([n, i], idx) => {
              mentions.push(resolveMemberJid(groupMetadata, n));
              t += `${idx + 1}. ${i.nama || '-'} (${i.umur || '-'}/${i.gender || '-'}) — ${i.asal || '-'} ${i.verified ? '✅' : '❌'} [@${n}]\n`;
            });
            await safeSend(sock, from, { text: t, mentions }, { quoted: m });
            break;
          }
          case 'cekintro': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const pend = db.pendingIntros[from] || {};
            const unv = Object.keys(pend).filter((n) => !db.intros[from]?.[n]);
            if (!unv.length) {
              await safeSend(sock, from, { text: '✅ Semua udah intro!' }, { quoted: m });
              break;
            }
            const mentions = unv.map((n) => resolveMemberJid(groupMetadata, n));
            let t = `⏳ *BELUM INTRO (${unv.length})*\n`;
            unv.forEach((n, i) => {
              t += `${i + 1}. @${n}\n`;
            });
            await safeSend(sock, from, { text: t, mentions }, { quoted: m });
            break;
          }
          case 's':
          case 'stiker':
          case 'sticker': {
            const targetImg = m.message.imageMessage || ctxInfo?.quotedMessage?.imageMessage;
            if (!targetImg) {
              await safeSend(sock, from, { text: `Balas gambar pake ${PREFIX}s` }, { quoted: m });
              break;
            }
            try {
              const buf = await downloadMedia(targetImg, 'image');
              const det = await fileTypeFromBuffer(buf);
              if (!det?.mime.startsWith('image/')) {
                await safeSend(sock, from, { text: 'Bukan gambar yang valid.' }, { quoted: m });
                break;
              }
              const st = await createSticker(buf);
              await safeSend(sock, from, { sticker: st }, { quoted: m });
            } catch {
              await safeSend(sock, from, { text: 'Gagal bikin stiker.' }, { quoted: m });
            }
            break;
          }
          case 'stickerteks':
          case 'steks': {
            if (!text) {
              await safeSend(sock, from, { text: `Contoh: ${PREFIX}steks HALO ARVX` }, { quoted: m });
              break;
            }
            try {
              const safeText = text.slice(0, 20).replace(/[<>&"']/g, '');
              const svg = `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect width="512" height="512" fill="#111"/><text x="256" y="256" font-size="68" font-weight="bold" fill="white" text-anchor="middle" dominant-baseline="middle" font-family="sans-serif">${safeText}</text></svg>`;
              const st = await createSticker(Buffer.from(svg), 'ARVX Teks', 'ARVX');
              await safeSend(sock, from, { sticker: st }, { quoted: m });
            } catch {
              await safeSend(sock, from, { text: 'Gagal bikin stiker teks.' }, { quoted: m });
            }
            break;
          }
          case 'rvo': {
            const qId = ctxInfo?.stanzaId;
            const qMsg = ctxInfo?.quotedMessage;
            if (!qId || !qMsg) {
              await safeSend(sock, from, { text: `Reply foto/video 1x liat dulu, baru ketik ${PREFIX}rvo` }, { quoted: m });
              break;
            }
            let cached = RVO_CACHE.get(qId);
            if (!cached) {
              const safeId = sanitizeFileId(qId);
              for (const [ext, mediaType, mime] of [
                ['jpg', 'imageMessage', 'image/jpeg'],
                ['mp4', 'videoMessage', 'video/mp4'],
                ['ogg', 'audioMessage', 'audio/ogg; codecs=opus'],
              ]) {
                const candidate = path.join(RVO_DIR, `${safeId}.${ext}`);
                if (fs.existsSync(candidate)) {
                  cached = { file: candidate, type: mediaType, mimetype: mime };
                  break;
                }
              }
            }
            if (cached?.file && fs.existsSync(cached.file)) {
              const buf = fs.readFileSync(cached.file);
              if (cached.type === 'imageMessage') await safeSend(sock, from, { image: buf, caption: 'RVO berhasil dibuka.' }, { quoted: m });
              else if (cached.type === 'videoMessage') await safeSend(sock, from, { video: buf, caption: 'RVO berhasil dibuka.' }, { quoted: m });
              else await safeSend(sock, from, { audio: buf, mimetype: cached.mimetype || 'audio/ogg; codecs=opus' }, { quoted: m });
              break;
            }
            try {
              const qVo = extractViewOnce(qMsg);
              if (!qVo || !['imageMessage', 'videoMessage', 'audioMessage'].includes(qVo.mediaKey)) {
                await safeSend(sock, from, { text: 'Ini bukan media 1x liat atau sudah kedaluwarsa.' }, { quoted: m });
                break;
              }
              const buf = await downloadMedia(qVo.payload, qVo.mediaKey.replace('Message', ''));
              if (qVo.mediaKey === 'imageMessage') await safeSend(sock, from, { image: buf, caption: 'RVO berhasil dibuka.' }, { quoted: m });
              else if (qVo.mediaKey === 'videoMessage') await safeSend(sock, from, { video: buf, caption: 'RVO berhasil dibuka.' }, { quoted: m });
              else await safeSend(sock, from, { audio: buf, mimetype: qVo.payload.mimetype || 'audio/ogg; codecs=opus' }, { quoted: m });
            } catch (err) {
  console.error('[rvo error]', err?.message || err);
  await safeSend(sock, from, { text: `Gagal membuka media 1x liat: ${err?.message || 'tidak diketahui'}` }, { quoted: m });
}
            break;
          }
          case 'cekweb': {
            if (!text) {
              await safeSend(sock, from, { text: `Contoh: ${PREFIX}cekweb https://github.com` }, { quoted: m });
              break;
            }
            try {
              const safeUrl = await validatePublicUrl(text.trim());
              const r = await axios.get(safeUrl, {
                timeout: 8000,
                maxContentLength: 2 * 1024 * 1024,
                maxRedirects: 3,
                responseType: 'text',
              });
              const $ = cheerio.load(String(r.data || ''));
              const title = $('title').text().trim() || '-';
              const desc = $('meta[name="description"]').attr('content')?.trim() || '-';
              await safeSend(sock, from, { text: `🌐 *INFO LINK*\nJudul: ${title}\nDeskripsi: ${desc}` }, { quoted: m });
            } catch (err) {
              await safeSend(sock, from, { text: `Gagal ambil info URL: ${err.message}` }, { quoted: m });
            }
            break;
          }
          case 'scamcek': {
            const t = getTarget();
            if (!t) {
              await safeSend(sock, from, { text: 'Tag member!' }, { quoted: m });
              break;
            }
            if (isLidJid(t)) {
              await safeSend(sock, from, { text: `ℹ️ @${numOf(t)} memakai ID privat (@lid); nomor telepon tidak tersedia untuk skor scam.`, mentions: [t] }, { quoted: m });
              break;
            }
            const { score, max, why } = scamScoreFor(numOf(t));
            await safeSend(sock, from, {
              text: `🔍 *SCAM CHECK*\n👤 @${numOf(t)}\n📊 Skor: ${score}/${max}\n📝 ${why}\n${score >= 2 ? '⚠️ MENCURIGAKAN' : '✅ Aman'}`,
              mentions: [t],
            }, { quoted: m });
            break;
          }
          case 'cekadmin': {
            const t = getTarget();
            if (!t) {
              await safeSend(sock, from, { text: 'Tag member!' }, { quoted: m });
              break;
            }
            const real = isParticipantAdmin(participants, t);
            await safeSend(sock, from, {
              text: real ? `✅ @${numOf(t)} BENERAN ADMIN.` : `❌ @${numOf(t)} BUKAN ADMIN!`,
              mentions: [t],
            }, { quoted: m });
            break;
          }
          case 'smart': {
            const smart = (db.smart?.[from] || []).slice(-5);
            if (!smart.length) {
              await safeSend(sock, from, { text: 'Belum ada nomor / tanggal / email yang ke-detect.' }, { quoted: m });
              break;
            }
            const mentions = smart.map((x) => x.byJid || resolveMemberJid(groupMetadata, x.by));
            let t = '🧠 *SMART TEXT TERAKHIR*\n';
            smart.forEach((x, i) => {
              t += `${i + 1}. @${x.by} | HP: ${x.phone} | Email: ${x.email} | Tgl: ${x.date}\n`;
            });
            await safeSend(sock, from, { text: t, mentions }, { quoted: m });
            break;
          }
          case 'topreact': {
            const reacts = db.reacts?.[from] || {};
            const ent = Object.entries(reacts).sort((a, b) => b[1] - a[1]).slice(0, 5);
            if (!ent.length) {
              await safeSend(sock, from, { text: 'Belum ada reaksi.' }, { quoted: m });
              break;
            }
            let t = '🏆 *TOP REAKSI*\n';
            ent.forEach(([e, c], i) => {
              t += `${i + 1}. ${e} — ${c}x\n`;
            });
            await safeSend(sock, from, { text: t }, { quoted: m });
            break;
          }
          case 'pin': {
            if (!isGroup) break;
            if (!isAdmin && !isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Admin!' }, { quoted: m });
              break;
            }
            if (!ctxInfo?.quotedMessage && !text) {
              await safeSend(sock, from, { text: `Balas pesan yang mau di-pin atau ketik ${PREFIX}pin [teks]` }, { quoted: m });
              break;
            }
            try {
              if (ctxInfo?.quotedMessage && ctxInfo.stanzaId) {
                const qSender = normalizeJid(ctxInfo.participant || '');
                const botNum = numOf(sock.user?.id || '');
                const qFromMe = Boolean(qSender && (numOf(qSender) === botNum || (BOT_NUMBER && numOf(qSender) === BOT_NUMBER)));
                await sock.sendMessage(from, {
                  pin: {
                    type: 1,
                    time: 0,
                    key: { remoteJid: from, id: ctxInfo.stanzaId, fromMe: qFromMe, participant: qSender || undefined },
                  },
                });
                await safeSend(sock, from, { text: '📌 Pesan berhasil di-pin!' }, { quoted: m });
              } else {
                const sent = await safeSend(sock, from, { text: `📌 *PIN*\n${text}` });
                if (sent?.key) {
                  await sock.sendMessage(from, { pin: { type: 1, time: 0, key: sent.key } });
                }
              }
            } catch (err) {
              await safeSend(sock, from, { text: `Pin gagal: ${err.message}. Pastikan bot admin.` }, { quoted: m });
            }
            break;
          }
          case 'poll': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const pParts = text.split('|');
            const title = (pParts[0] || '').trim();
            const opts = (pParts[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
            if (!title || opts.length < 2) {
              await safeSend(sock, from, { text: `Contoh: ${PREFIX}poll Mabar kapan? | Malam ini, Besok, Weekend` }, { quoted: m });
              break;
            }
            try {
              const sent = await sock.sendMessage(from, {
                poll: { name: `📊 ${title}`, values: opts.slice(0, 10), selectableCount: 1 },
              });
              db.polls[from] ??= {};
              db.polls[from][sent.key.id] = { title, opts: opts.slice(0, 10), by: senderNumber, at: Date.now(), votes: {} };
              saveDB();
              await safeSend(sock, from, { text: `✅ Poll dibuat! Cek jumlah voter pake *${PREFIX}hasilpoll*` });
            } catch (err) {
              await safeSend(sock, from, { text: `Poll gagal: ${err.message}` }, { quoted: m });
            }
            break;
          }
          case 'hasilpoll': {
            if (!isGroup) break;
            const polls = db.polls[from] || {};
            const ids = Object.keys(polls);
            if (!ids.length) {
              await safeSend(sock, from, { text: 'Belum ada poll dari bot.' }, { quoted: m });
              break;
            }
            const last = polls[ids[ids.length - 1]];
            const totalVotes = Object.keys(last.votes || {}).length;
            await safeSend(sock, from, {
              text:
                `📊 *HASIL POLL*\n🎯 ${last.title}\nOpsi: ${last.opts.join(' | ')}\n` +
                `Voter tercatat di bot: ${totalVotes}\n` +
                `⚠️ Patokan resmi hanya poll yang dibuat dari bot ini.`,
            }, { quoted: m });
            break;
          }
          case 'event': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const eParts = text.split('|');
            const title = (eParts[0] || '').trim();
            const when = (eParts[1] || '').trim() || '24 jam lagi';
            if (!title) {
              await safeSend(sock, from, { text: `Contoh: ${PREFIX}event Mabar ARVX | 25/12/2026 20:00` }, { quoted: m });
              break;
            }
            const at = parseEventDate(when);
            db.events[from] ??= [];
            db.events[from].push({ title, when, by: senderNumber, at, reminded: false });
            saveDB();
            await safeSend(sock, from, {
              text: `📅 *EVENT ${GROUP_NAME_DEFAULT}*\n🎯 ${title}\n🕐 ${when}\n✅ RSVP pake reaksi 👍\nReminder otomatis 1 jam sebelum: ${new Date(at - 3600 * 1000).toLocaleString('id-ID', { timeZone: BOT_TIMEZONE })}`,
            });
            break;
          }
          case 'jadwal': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const sec = Number(args[0]);
            const msg = args.slice(1).join(' ');
            const maxSec = 30 * 24 * 3600;
            if (!Number.isInteger(sec) || sec <= 0 || sec > maxSec || !msg) {
              await safeSend(sock, from, { text: `Contoh: ${PREFIX}jadwal 60 Halo mabar yuk! (1–${maxSec} detik)` }, { quoted: m });
              break;
            }
            const groupJobs = (db.scheduled || []).filter((j) => j.groupId === from);
            if (groupJobs.length >= 20) {
              await safeSend(sock, from, { text: '❌ Maksimal 20 jadwal aktif per grup.' }, { quoted: m });
              break;
            }
            db.scheduled.push({ id: `${Date.now()}_${Math.random()}`, groupId: from, text: msg, at: Date.now() + sec * 1000 });
            saveDB();
            await safeSend(sock, from, { text: `⏰ Dijadwalkan dalam ${sec} detik.` }, { quoted: m });
            break;
          }
          case 'channelpost':
          case 'channel': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!text) {
              await safeSend(sock, from, { text: `Contoh: ${PREFIX}channelpost Pengumuman penting!` }, { quoted: m });
              break;
            }
            db.channelPosts.push({ group: from, text, at: Date.now(), by: senderNumber });
            if (db.channelPosts.length > 100) db.channelPosts = db.channelPosts.slice(-100);
            saveDB();
            let posted = false;
            if (CHANNEL_JID) {
              try {
                await sock.sendMessage(CHANNEL_JID, { text: `📢 *${GROUP_NAME_DEFAULT} CHANNEL*\n${text}` });
                posted = true;
              } catch (err) {
                console.log('[channelpost]', err.message);
              }
            }
            await safeSend(sock, from, {
              text: posted ? '✅ Sudah di-post ke Channel!' : `📢 *CHANNEL POST*\n${text}\n_Isi CHANNEL_JID di .env / config.yml agar terkirim ke Channel WA._`,
            });
            break;
          }
          case 'communitykick': {
            if (!isOwner) {
              await safeSend(sock, from, { text: '❌ Khusus Owner!' }, { quoted: m });
              break;
            }
            const t = getTarget();
            if (!t) {
              await safeSend(sock, from, { text: 'Tag member!' }, { quoted: m });
              break;
            }
            if (isOwnerJid(t, participants)) {
              await safeSend(sock, from, { text: '❌ Tidak bisa kick Owner!' }, { quoted: m });
              break;
            }
            let kicked = 0;
            for (const gid of Object.keys(db.groups)) {
              try {
                const meta = groupCache.get(gid) || (await sock.groupMetadata(gid).catch(() => null));
                if (!meta || !isBotAdminIn(meta.participants, sock)) continue;
                const match = meta.participants.find(
                  (p) => normalizeJid(p.id || p.jid) === t || numOf(p.id || p.jid) === numOf(t)
                );
                if (!match) continue;
                await removeParticipantSafe(sock, gid, normalizeJid(match.id || match.jid));
                kicked++;
              } catch {}
            }
            await safeSend(sock, from, { text: `🌐 *COMMUNITY KICK*\n@${numOf(t)} dikick dari ${kicked} grup.`, mentions: [t] });
            break;
          }
          case 'hidetag': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const members = participants.map((p) => normalizeJid(p.id || p.jid)).filter(Boolean);
            await safeSend(sock, from, { text: text || `📢 Pengumuman Admin ${GROUP_NAME_DEFAULT}`, mentions: members });
            break;
          }
          case 'tagall': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            const members = participants.map((p) => normalizeJid(p.id || p.jid)).filter(Boolean);
            let t = `📢 *TAG ALL — ${GROUP_NAME_DEFAULT}*\nPesan: ${text || '-'}\n\n`;
            members.forEach((j) => {
              t += `• @${numOf(j)}\n`;
            });
            await safeSend(sock, from, { text: t, mentions: members }, { quoted: m });
            break;
          }
          case 'kick': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            const targets = getTargets();
            if (!targets.length) {
              await safeSend(sock, from, { text: 'Tag / balas member!' }, { quoted: m });
              break;
            }
            for (const tg of targets) {
              if (isOwnerJid(tg, participants)) continue;
              await removeParticipantSafe(sock, from, tg);
            }
            await safeSend(sock, from, { text: '✅ Member dikeluarkan.' }, { quoted: m });
            break;
          }
          case 'promote':
          case 'demote': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            const targets = getTargets();
            if (!targets.length) {
              await safeSend(sock, from, { text: 'Tag member!' }, { quoted: m });
              break;
            }
            for (const tg of targets) {
              if (command === 'demote' && isOwnerJid(tg, participants)) continue;
              try {
                await sock.groupParticipantsUpdate(from, [tg], command);
              } catch {}
            }
            await safeSend(sock, from, { text: `✅ ${command} berhasil.` }, { quoted: m });
            break;
          }
          case 'grup':
          case 'group': {
            if (!isGroup || (!isAdmin && !isOwner)) break;
            if (!isBotAdmin) {
              await safeSend(sock, from, { text: '❌ Bot belum Admin!' }, { quoted: m });
              break;
            }
            const arg = text.trim().toLowerCase();
            if (arg === 'buka') {
              try {
                await sock.groupSettingUpdate(from, 'not_announcement');
              } catch {}
              await safeSend(sock, from, { text: '🔓 Grup DIBUKA.' }, { quoted: m });
            } else if (arg === 'tutup') {
              try {
                await sock.groupSettingUpdate(from, 'announcement');
              } catch {}
              await safeSend(sock, from, { text: '🔒 Grup DITUTUP.' }, { quoted: m });
            } else {
              await safeSend(sock, from, { text: `Pakai: ${PREFIX}grup buka/tutup` }, { quoted: m });
            }
            break;
          }
        }
      }
    } catch (err) {
      console.error('[messages.upsert]', err.message);
    }
  });
}

// ============ GRACEFUL SHUTDOWN ============
function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[${signal}] Menutup bot dengan aman...`);
  clearAllTimers();
  saveDB(true);
  try {
    activeSock?.end?.();
  } catch {}
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err?.message || err);
});

startBot().catch((err) => {
  console.error('[fatal]', err.message);
  reconnectTimer = setTimeout(startBot, 5000);
});
