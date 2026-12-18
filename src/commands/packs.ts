import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import sharp from 'sharp';
import config from '../config';
import logger from '../core/logger';
import { deleteStickerPackFromDb, recordLogToDb, syncStickerPackToDb } from '../database/bot-persistence';
import {
  buildPublicPackUrl,
  isPackWebsiteSyncConfigured,
  pushWebsitePackMetadata,
  pushWebsiteSticker,
  registerWebsiteAccountLink,
  removeWebsitePack,
  removeWebsiteSticker,
  syncPackWithWebsite,
} from '../services/pack-website-sync';
import { getPhoneFromLid } from '../services/message-memory';
import { stickerEngine } from '../services/sticker-engine';
import { measureAnimatedWebpDurationMs } from '../services/sticker-engine/rendering/animated';
import {
  NoAudioTrackError,
  sendStoredSoundStickerOrFallback,
  transcodeToStickerOpus,
} from '../services/sticker-engine/sound-sticker';
import { BotContext, Command, CommandCategory } from '../types';
import {
  downloadMediaFromContext,
  downloadMediaMessageBuffer,
  getSoundStickerFromContext,
  MediaSizeError,
} from './media/helpers';

type PackLink = {
  type: 'email' | 'whatsapp';
  value: string;
  linkedAt: string;
};

type PackSticker = {
  id: string;
  label?: string;
  tags: string[];
  fileName: string;
  bytes: number;
  audioFileName?: string;
  audioBytes?: number;
  audioSeconds?: number;
  isAnimated?: boolean;
  remoteSynced?: boolean;
  remoteFileUrl?: string;
  remoteAudioUrl?: string;
  createdAt: string;
};

type StickerPack = {
  id: string;
  name: string;
  description?: string;
  category?: string;
  remoteId?: string;
  lastSyncedAt?: string;
  createdAt: string;
  updatedAt: string;
  stickers: PackSticker[];
};

type PackUser = {
  displayName: string;
  phoneNumber: string;
  link?: PackLink;
  packs: Record<string, StickerPack>;
};

type PackState = {
  users: Record<string, PackUser>;
};

const STORE_DIR = path.join(config.SESSION_PATH, 'sticker-packs');
const INDEX_FILE = path.join(STORE_DIR, 'index.json');
const STICKER_WATERMARK = 'Created with CrystalDust V0 Bot';
const MAX_PACKS_PER_USER = 20;
const MAX_STICKERS_PER_PACK = 100;
const MAX_STICKER_BYTES = 2 * 1024 * 1024;
const MAX_PACK_INPUT_BYTES = 15 * 1024 * 1024;

function command(name: string, aliases: string[], category: CommandCategory, description: string, usage: string, execute: Command['execute']): Command {
  return { name, aliases, category, description, usage, execute };
}

function slug(value: string): string {
  return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
}

function bareJid(jid: string): string {
  return jid.replace(/:\d+(?=@)/, '');
}

// Pack ownership is keyed by phone number, never by raw sender JID: the
// same person arrives as a LID in some chats and a phone JID in others,
// and the owner's own messages carry the linked-device JID (with device
// number), so keying by JID splits one library into several and orphans
// it on relink. An unmapped LID keeps its bare LID key until the mapping
// is learned; user() then migrates the library to the phone key.
function userKey(ctx: BotContext): string {
  const bare = bareJid(ctx.sender.jid || '');
  if (bare.endsWith('@s.whatsapp.net')) return bare;
  if (bare.endsWith('@lid')) {
    const mapped = getPhoneFromLid(bare);
    return mapped ? bareJid(mapped) : bare;
  }
  const digits = (ctx.sender.phoneNumber || '').replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : bare.replace(/[^a-z0-9@._-]/gi, '_');
}

function legacyUserKeys(ctx: BotContext): string[] {
  const raw = ctx.sender.jid || `${ctx.sender.phoneNumber}@s.whatsapp.net`;
  const candidates = [
    raw.replace(/[^a-z0-9@._-]/gi, '_'),
    bareJid(raw),
    bareJid(raw).replace(/[^a-z0-9@._-]/gi, '_'),
  ];
  return [...new Set(candidates)];
}

// One shared in-memory state for the whole process. Commands and the
// background website-sync callbacks all mutate the same object graph, so
// a slow command can no longer overwrite another command's changes with
// a stale copy it loaded before an await (per-chat concurrency makes
// that a real race). Writes are atomic (tmp file + rename) so a crash
// mid-write cannot corrupt the index, and an unreadable index is backed
// up instead of being silently overwritten with an empty one.
let cachedState: PackState | null = null;

function loadState(): PackState {
  if (cachedState) return cachedState;
  try {
    const state = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')) as PackState;
    cachedState = state?.users ? state : { users: {} };
  } catch (err) {
    if (fs.existsSync(INDEX_FILE)) {
      const backup = `${INDEX_FILE}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(INDEX_FILE, backup);
        logger.error({ err, backup }, 'Sticker pack index was unreadable; backed it up and started empty');
      } catch {
        logger.error({ err }, 'Sticker pack index was unreadable and could not be backed up');
      }
    }
    cachedState = { users: {} };
  }
  return cachedState;
}

function saveState(state: PackState): void {
  cachedState = state;
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const tmpFile = `${INDEX_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2));
  fs.renameSync(tmpFile, INDEX_FILE);
}

function user(state: PackState, ctx: BotContext): PackUser {
  const key = userKey(ctx);
  if (!state.users[key]) {
    // Move a library stored under a legacy key (raw, device, or LID JID)
    // to the normalized phone key, sticker files included.
    const legacyKey = legacyUserKeys(ctx).find((candidate) => candidate !== key && state.users[candidate]);
    if (legacyKey) {
      state.users[key] = state.users[legacyKey];
      delete state.users[legacyKey];
      const fromDir = path.join(STORE_DIR, legacyKey);
      const toDir = path.join(STORE_DIR, key);
      try {
        if (fs.existsSync(fromDir) && !fs.existsSync(toDir)) fs.renameSync(fromDir, toDir);
      } catch (err) {
        logger.warn({ err, legacyKey, key }, 'Could not move sticker pack files to normalized owner key');
      }
      saveState(state);
    }
  }
  // ctx.sender.phoneNumber is the LID number for LID senders, so only
  // trust the phone digits derived from the normalized key.
  const phoneDigits = key.endsWith('@s.whatsapp.net') ? key.split('@')[0] : '';
  state.users[key] ||= {
    displayName: ctx.sender.displayName,
    phoneNumber: phoneDigits || ctx.sender.phoneNumber,
    packs: {},
  };
  state.users[key].displayName = ctx.sender.displayName;
  if (phoneDigits) state.users[key].phoneNumber = phoneDigits;
  return state.users[key];
}

function packDir(ctx: BotContext, packId: string): string {
  return path.join(STORE_DIR, userKey(ctx), packId);
}

function findPack(target: PackUser, raw?: string): StickerPack | undefined {
  const key = slug(raw || '');
  return target.packs[key] || Object.values(target.packs).find((pack) => slug(pack.name) === key);
}

function parseNameCategory(raw: string): { name: string; category?: string } {
  const [name = '', category = ''] = raw.split('|').map((part) => part.trim());
  return {
    name: name.replace(/\s+/g, ' ').slice(0, 64),
    category: category.replace(/\s+/g, ' ').slice(0, 40) || undefined,
  };
}

function formatPack(pack: StickerPack): string {
  const soundCount = pack.stickers.filter((s) => Boolean(s.audioFileName)).length;
  const webLine = pack.remoteId ? `\nWebsite: ${buildPublicPackUrl(pack.remoteId)}` : '';
  return `${pack.name} (${pack.id})\nCategory: ${pack.category || '-'}\nStickers: ${pack.stickers.length} (Sound: ${soundCount})\nUpdated: ${pack.updatedAt.slice(0, 10)}${webLine}`;
}

function syncPackRowToDb(me: PackUser, pack: StickerPack, ownerKey: string): void {
  syncStickerPackToDb({
    id: pack.remoteId || `${ownerKey}:${pack.id}`,
    name: pack.name,
    author: me.displayName || me.phoneNumber || STICKER_WATERMARK,
    stickerCount: pack.stickers.length,
  });
}

function updateStoredPackState(ownerKey: string, packId: string, mutate: (pack: StickerPack) => void): void {
  const fresh = loadState();
  const pack = fresh.users[ownerKey]?.packs?.[packId];
  if (!pack) return;
  mutate(pack);
  saveState(fresh);
}

function backgroundWebsiteMetadataSync(ownerKey: string, me: PackUser, pack: StickerPack): void {
  if (!isPackWebsiteSyncConfigured()) return;
  const snapshotOwner = { displayName: me.displayName, phoneNumber: me.phoneNumber, link: me.link };
  const snapshotPack = { ...pack, stickers: [] };
  void pushWebsitePackMetadata(snapshotOwner, snapshotPack)
    .then(({ remoteId }) => {
      updateStoredPackState(ownerKey, pack.id, (target) => {
        target.remoteId = remoteId;
        target.lastSyncedAt = snapshotPack.lastSyncedAt;
      });
    })
    .catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err, packId: pack.id }, 'Background pack metadata sync failed');
    });
}

function stickerRef(pack: StickerPack, raw?: string): PackSticker | undefined {
  if (!raw || raw.toLowerCase() === 'random') {
    return pack.stickers[Math.floor(Math.random() * pack.stickers.length)];
  }
  const index = Number(raw);
  return Number.isInteger(index) && index > 0
    ? pack.stickers[index - 1]
    : pack.stickers.find((sticker) => sticker.id === raw);
}

function removePackFiles(ctx: BotContext, packId: string): void {
  const dir = packDir(ctx, packId);
  const resolved = path.resolve(dir);
  const root = path.resolve(STORE_DIR);
  if (resolved.startsWith(root)) fs.rmSync(resolved, { recursive: true, force: true });
}

interface PreparedPackSticker {
  webpBuffer: Buffer;
  audioBuffer?: Buffer;
  audioSeconds?: number;
  isAnimated: boolean;
}

async function preparePackStickerAssets(ctx: BotContext, pack: StickerPack): Promise<PreparedPackSticker | null> {
  const media = await downloadMediaFromContext(ctx, ['sticker', 'image', 'video'], MAX_PACK_INPUT_BYTES);
  if (!media) return null;

  let webpBuffer: Buffer;
  let audioBuffer: Buffer | undefined;
  let audioSeconds: number | undefined;
  let isAnimated = false;

  if (media.kind === 'video' || media.mimetype === 'image/gif' || media.extension === 'gif') {
    isAnimated = true;
    webpBuffer = await stickerEngine.createAnimatedSticker(media.buffer, media.extension || 'mp4', {
      packName: pack.name,
      author: STICKER_WATERMARK,
      smartCrop: true,
    });
    try {
      // Match the audio to the measured WebP loop length, same as
      // .ssticker, so the stored pair does not drift on repeat.
      const visualDurationMs = await measureAnimatedWebpDurationMs(webpBuffer);
      const audio = await transcodeToStickerOpus(media.buffer, media.extension || 'mp4', {
        ...(visualDurationMs > 0 ? { exactDurationSeconds: visualDurationMs / 1000 } : {}),
      });
      audioBuffer = audio.oggBuffer;
      audioSeconds = audio.seconds;
    } catch (err) {
      if (!(err instanceof NoAudioTrackError)) throw err;
    }
  } else if (media.kind === 'sticker') {
    const meta = await sharp(media.buffer, { animated: true }).metadata();
    isAnimated = (meta.pages || 1) > 1;
    webpBuffer = await stickerEngine.getMetadataManager().addMetadata(media.buffer, pack.name, STICKER_WATERMARK);

    const soundSticker = getSoundStickerFromContext(ctx);
    if (soundSticker?.audio) {
      const rawAudio = await downloadMediaMessageBuffer(soundSticker.audio, 'audio', MAX_PACK_INPUT_BYTES);
      const mime = soundSticker.audio.mimetype || '';
      if (mime.includes('ogg')) {
        audioBuffer = rawAudio;
        audioSeconds = Number(soundSticker.audio.seconds) || undefined;
      } else {
        const opus = await transcodeToStickerOpus(rawAudio, 'bin');
        audioBuffer = opus.oggBuffer;
        audioSeconds = opus.seconds;
      }
      if (isAnimated && audioBuffer) {
        // Store the pair already synced to the WebP loop, instead of
        // relying on the send path to re-trim on every send.
        const visualDurationMs = await measureAnimatedWebpDurationMs(webpBuffer);
        if (visualDurationMs > 0) {
          try {
            const synced = await transcodeToStickerOpus(audioBuffer, 'ogg', {
              exactDurationSeconds: visualDurationMs / 1000,
            });
            audioBuffer = synced.oggBuffer;
            audioSeconds = synced.seconds;
          } catch (err) {
            logger.warn({ err }, 'Could not sync pack sound sticker audio to WebP loop; keeping original audio');
          }
        }
      }
    }
  } else {
    webpBuffer = await stickerEngine.createSticker(media.buffer, {
      packName: pack.name,
      author: STICKER_WATERMARK,
      smartCrop: true,
    });
  }

  if (webpBuffer.byteLength > MAX_STICKER_BYTES) {
    return null;
  }

  return { webpBuffer, audioBuffer, audioSeconds, isAnimated };
}

async function sendPackSticker(ctx: BotContext, pack: StickerPack, sticker: PackSticker): Promise<void> {
  const dir = packDir(ctx, pack.id);
  const webpBuffer = fs.readFileSync(path.join(dir, sticker.fileName));
  const audioPath = sticker.audioFileName ? path.join(dir, sticker.audioFileName) : null;
  const audioBuffer = audioPath && fs.existsSync(audioPath) ? fs.readFileSync(audioPath) : null;

  await sendStoredSoundStickerOrFallback(ctx.socket, ctx.message.key.remoteJid!, {
    webpBuffer,
    audioBuffer,
    audioSeconds: sticker.audioSeconds,
    isAnimated: Boolean(sticker.isAnimated),
    quoted: ctx.message,
  });
}


// ---- Pack import -----------------------------------------------------------
// Sources: (1) a manifest JSON document replied to with `.pack import`
// (the file `.pack export` produces; sticker files are fetched from each
// sticker's remoteFileUrl / remoteAudioUrl), or (2) `.pack import
// <website-pack-id-or-url>` fetching the public pack from the website API.
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_AUDIO_BYTES = 2 * 1024 * 1024;

type ImportStickerSource = {
  label?: string;
  tags: string[];
  isAnimated?: boolean;
  audioSeconds?: number;
  fileUrl?: string;
  audioUrl?: string;
};

type ImportSource = { name: string; category?: string; stickers: ImportStickerSource[] };

function isSafeFileName(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && !value.includes('/') && !value.includes('\\') && !value.includes('..');
}

function websiteOrigin(): string {
  const base = (config.WEBSITE_PACK_API_BASE_URL || '').trim();
  try { return new URL(base).origin; } catch { return ''; }
}

function resolveMediaUrl(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  if (/^https?:\/\//i.test(raw)) return raw;
  const origin = websiteOrigin();
  return origin ? `${origin}${raw.startsWith('/') ? '' : '/'}${raw}` : undefined;
}

async function fetchBufferCapped(url: string, maxBytes: number): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) throw new Error('file too large');
  return buffer;
}

function cleanImportSticker(raw: any): ImportStickerSource {
  return {
    label: typeof raw?.label === 'string' ? raw.label.slice(0, 48) : undefined,
    tags: Array.isArray(raw?.tags)
      ? raw.tags.map((t: unknown) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 12)
      : [],
    isAnimated: raw?.isAnimated ? true : undefined,
    audioSeconds: Number(raw?.audioSeconds) > 0 ? Number(raw.audioSeconds) : undefined,
    fileUrl: resolveMediaUrl(raw?.fileUrl || raw?.remoteFileUrl),
    audioUrl: resolveMediaUrl(raw?.audioUrl || raw?.remoteAudioUrl),
  };
}

async function importSourceFromWebsite(arg: string): Promise<ImportSource> {
  const base = (config.WEBSITE_PACK_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('WEBSITE_PACK_API_BASE_URL is not configured.');
  const idMatch = arg.match(/(?:stickers|packs)\/([A-Za-z0-9_-]+)/) || arg.match(/^([A-Za-z0-9_-]+)$/);
  const remoteId = idMatch?.[1];
  if (!remoteId) throw new Error('Could not read a pack id from that link.');
  const response = await fetch(`${base}/packs/${encodeURIComponent(remoteId)}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Website pack fetch failed (HTTP ${response.status}).`);
  const detail: any = await response.json();
  const pack = detail?.pack;
  if (!pack || !Array.isArray(pack.stickers)) throw new Error('That website pack has no stickers to import.');
  return {
    name: String(pack.name || remoteId).slice(0, 64),
    category: typeof pack.category === 'string' ? pack.category.slice(0, 40) : undefined,
    stickers: pack.stickers.slice(0, MAX_STICKERS_PER_PACK).map(cleanImportSticker),
  };
}

async function importSourceFromManifest(ctx: BotContext): Promise<ImportSource | null> {
  const media = await downloadMediaFromContext(ctx, ['document'], MAX_MANIFEST_BYTES);
  if (!media) return null;
  let parsed: any;
  try { parsed = JSON.parse(media.buffer.toString('utf8')); } catch { throw new Error('That document is not a valid pack manifest JSON.'); }
  const pack = parsed?.pack;
  if (!pack || typeof pack.name !== 'string' || !Array.isArray(pack.stickers)) {
    throw new Error('Manifest must contain { pack: { name, stickers: [...] } } (the file .pack export produces).');
  }
  for (const sticker of pack.stickers) {
    if (sticker?.fileName !== undefined && !isSafeFileName(sticker.fileName)) {
      throw new Error('Manifest contains an unsafe sticker file name.');
    }
    if (sticker?.audioFileName !== undefined && !isSafeFileName(sticker.audioFileName)) {
      throw new Error('Manifest contains an unsafe audio file name.');
    }
  }
  return {
    name: pack.name.slice(0, 64),
    category: typeof pack.category === 'string' ? pack.category.slice(0, 40) : undefined,
    stickers: pack.stickers.slice(0, MAX_STICKERS_PER_PACK).map(cleanImportSticker),
  };
}

async function importPack(ctx: BotContext, me: PackUser, state: PackState, source: ImportSource): Promise<string> {
  if (Object.keys(me.packs).length >= MAX_PACKS_PER_USER) {
    return `Pack limit reached (${MAX_PACKS_PER_USER}). Delete a pack first.`;
  }
  const baseId = slug(source.name) || 'imported-pack';
  let id = baseId;
  for (let n = 2; me.packs[id]; n += 1) id = `${baseId}-${n}`.slice(0, 48);
  const now = new Date().toISOString();
  const pack: StickerPack = { id, name: source.name, category: source.category, createdAt: now, updatedAt: now, stickers: [] };
  const dir = packDir(ctx, id);
  fs.mkdirSync(dir, { recursive: true });
  const skipped: string[] = [];
  for (const [index, sticker] of source.stickers.entries()) {
    const label = sticker.label || `#${index + 1}`;
    if (!sticker.fileUrl) { skipped.push(`${label} (no downloadable file; sync the source pack first)`); continue; }
    try {
      const webp = await fetchBufferCapped(sticker.fileUrl, MAX_STICKER_BYTES);
      if (webp.subarray(0, 4).toString() !== 'RIFF' || webp.subarray(8, 12).toString() !== 'WEBP') {
        throw new Error('not a WebP sticker');
      }
      const baseName = `${Date.now()}-${randomUUID().slice(0, 8)}`;
      const fileName = `${baseName}.webp`;
      fs.writeFileSync(path.join(dir, fileName), webp);
      let audioFileName: string | undefined;
      let audioBytes: number | undefined;
      if (sticker.audioUrl) {
        try {
          const audio = await fetchBufferCapped(sticker.audioUrl, MAX_AUDIO_BYTES);
          if (audio.subarray(0, 4).toString() !== 'OggS') throw new Error('not Ogg audio');
          audioFileName = `${baseName}.ogg`;
          audioBytes = audio.byteLength;
          fs.writeFileSync(path.join(dir, audioFileName), audio);
        } catch (err) {
          skipped.push(`${label} audio (${err instanceof Error ? err.message : 'fetch failed'})`);
        }
      }
      pack.stickers.push({
        id: randomUUID().slice(0, 8),
        label: sticker.label,
        tags: sticker.tags,
        fileName,
        bytes: webp.byteLength,
        audioFileName,
        audioBytes,
        audioSeconds: sticker.audioSeconds,
        isAnimated: sticker.isAnimated,
        createdAt: now,
      });
    } catch (err) {
      skipped.push(`${label} (${err instanceof Error ? err.message : 'fetch failed'})`);
    }
  }
  if (!pack.stickers.length) {
    fs.rmSync(dir, { recursive: true, force: true });
    return `Import failed: no stickers could be fetched.${skipped.length ? `\nSkipped: ${skipped.join(', ')}` : ''}`;
  }
  pack.updatedAt = new Date().toISOString();
  me.packs[id] = pack;
  saveState(state);
  syncPackRowToDb(me, pack, userKey(ctx));
  const soundCount = pack.stickers.filter((s) => s.audioFileName).length;
  return `Imported pack: ${pack.name} (${id})\nStickers: ${pack.stickers.length} (Sound: ${soundCount})`
    + (skipped.length ? `\nSkipped: ${skipped.join(', ')}` : '')
    + `\nSend one with .packuse send ${id} <number>.`;
}

export const PackSystemCommand = command('pack', ['stickerpack', 'spack'], CommandCategory.PACK_SYSTEM, 'Manage saved sticker & sound sticker packs', 'pack <create|list|info|rename|delete|link|unlink|website|sync|export|import> ...', async (ctx) => {
  const action = ctx.args[0]?.toLowerCase() || 'list';
  const state = loadState();
  const me = user(state, ctx);
  const ownerKey = userKey(ctx);

  if (action === 'create') {
    const { name, category } = parseNameCategory((ctx.rawArgs || ctx.args.join(' ')).replace(/^create\s+/i, ''));
    const id = slug(name);
    if (!id) {
      await ctx.reply('Usage: .pack create <pack name> [| category]');
      return;
    }
    if (me.packs[id] || Object.keys(me.packs).length >= MAX_PACKS_PER_USER) {
      await ctx.reply(me.packs[id] ? 'Pack already exists.' : `Pack limit reached (${MAX_PACKS_PER_USER}).`);
      return;
    }
    const now = new Date().toISOString();
    const createdPack: StickerPack = { id, name, category, createdAt: now, updatedAt: now, stickers: [] };
    me.packs[id] = createdPack;
    saveState(state);
    syncPackRowToDb(me, createdPack, ownerKey);
    backgroundWebsiteMetadataSync(ownerKey, me, createdPack);
    await ctx.reply(`Created pack: ${name}\nUse .packuse add ${id} while replying to a sticker, sound sticker, image, or video.`);
    return;
  }

  if (action === 'list') {
    const packs = Object.values(me.packs);
    await ctx.reply(packs.length ? `Your packs\n${packs.map((pack) => `- ${pack.id}: ${pack.name} (${pack.stickers.length})`).join('\n')}` : 'No packs yet. Use .pack create <name>.');
    return;
  }

  if (action === 'info') {
    const pack = findPack(me, ctx.args[1]);
    await ctx.reply(pack ? formatPack(pack) : 'Pack not found.');
    return;
  }

  if (action === 'rename') {
    const pack = findPack(me, ctx.args[1]);
    const { name, category } = parseNameCategory((ctx.rawArgs || '').replace(/^rename\s+\S+\s*/i, ''));
    if (!pack || !name) {
      await ctx.reply('Usage: .pack rename <pack-id> <new name> [| category]');
      return;
    }
    pack.name = name;
    pack.category = category || pack.category;
    pack.updatedAt = new Date().toISOString();
    saveState(state);
    syncPackRowToDb(me, pack, ownerKey);
    backgroundWebsiteMetadataSync(ownerKey, me, pack);
    await ctx.reply(`Renamed pack: ${pack.name}`);
    return;
  }

  if (action === 'delete' || action === 'remove') {
    const pack = findPack(me, ctx.args[1]);
    if (!pack) {
      await ctx.reply('Usage: .pack delete <pack-id>');
      return;
    }
    const remoteId = pack.remoteId;
    delete me.packs[pack.id];
    removePackFiles(ctx, pack.id);
    saveState(state);
    deleteStickerPackFromDb(remoteId || `${ownerKey}:${pack.id}`);
    if (remoteId && isPackWebsiteSyncConfigured()) {
      void removeWebsitePack(remoteId).catch((err) => {
        logger.warn({ err: err instanceof Error ? err.message : err, remoteId }, 'Could not delete remote website pack');
      });
    }
    await ctx.reply(`Deleted pack: ${pack.name}`);
    return;
  }

  if (action === 'link') {
    const type = ctx.args[1]?.toLowerCase();
    const value = type === 'whatsapp' ? (ctx.args[2]?.replace(/\D/g, '') || ctx.sender.phoneNumber) : ctx.args[2];
    if ((type !== 'email' && type !== 'whatsapp') || !value || (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) {
      await ctx.reply('Usage: .pack link <email|whatsapp> <value>');
      return;
    }
    me.link = { type, value, linkedAt: new Date().toISOString() };
    saveState(state);
    let syncedNote = '';
    if (config.WEBSITE_PACK_API_BASE_URL?.trim()) {
      try {
        await registerWebsiteAccountLink(type, value);
        syncedNote = ' and synced with the pack website';
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : err }, 'Website account link sync failed');
      }
    }
    await ctx.reply(`Pack account linked by ${type}${syncedNote}.`);
    return;
  }

  if (action === 'unlink') {
    delete me.link;
    saveState(state);
    await ctx.reply('Pack account link removed.');
    return;
  }

  if (action === 'website') {
    const websiteUrl = config.PUBLIC_PACK_WEBSITE_URL || config.PACK_WEBSITE_URL;
    await ctx.reply(websiteUrl ? `Pack website: ${websiteUrl}` : 'PUBLIC_PACK_WEBSITE_URL is not configured yet.');
    return;
  }

  if (action === 'sync') {
    if (!isPackWebsiteSyncConfigured()) {
      await ctx.reply('WEBSITE_PACK_API_BASE_URL and WEBSITE_PACK_API_TOKEN are not configured.');
      return;
    }

    const targets = ctx.args[1] ? [findPack(me, ctx.args[1])].filter((p): p is StickerPack => Boolean(p)) : Object.values(me.packs);
    if (targets.length === 0) {
      await ctx.reply(ctx.args[1] ? 'Pack not found.' : 'No packs yet. Use .pack create <name>.');
      return;
    }

    const summaryLines: string[] = [];
    for (const pack of targets) {
      try {
        const result = await syncPackWithWebsite(me, pack, packDir(ctx, pack.id));
        saveState(state);
        syncPackRowToDb(me, pack, ownerKey);
        summaryLines.push(
          `✅ *${pack.name}* (${result.totalStickers} stickers, +${result.uploadedCount} uploaded${result.removedCount ? `, -${result.removedCount} pruned` : ''})\n🔗 ${result.url}`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        summaryLines.push(`❌ *${pack.name}*: ${msg}`);
      }
    }

    recordLogToDb('pack_sync', `Synced ${targets.length} pack(s) to website`, { owner: me.phoneNumber });
    await ctx.reply(`☁️ *Sticker Pack Website Sync*\n\n${summaryLines.join('\n\n')}`);
    return;
  }

  if (action === 'export') {
    const pack = findPack(me, ctx.args[1]);
    if (!pack) {
      await ctx.reply('Usage: .pack export <pack-id>');
      return;
    }
    const payload = Buffer.from(JSON.stringify({ owner: { displayName: me.displayName, phoneNumber: me.phoneNumber, link: me.link }, pack }, null, 2));
    await ctx.socket.sendMessage(ctx.message.key.remoteJid!, {
      document: payload,
      mimetype: 'application/json',
      fileName: `${pack.id}-manifest.json`,
      caption: pack.remoteId
        ? `Pack manifest exported.\nWebsite link: ${buildPublicPackUrl(pack.remoteId)}`
        : 'Pack manifest exported. Use .pack sync to upload stickers to the website.',
    }, { quoted: ctx.message });
    return;
  }

  if (action === 'import') {
    try {
      const source = ctx.args[1]
        ? await importSourceFromWebsite(ctx.args[1])
        : await importSourceFromManifest(ctx);
      if (!source) {
        await ctx.reply('Usage: reply to a pack manifest JSON with .pack import, or .pack import <website-pack-id-or-url>.');
        return;
      }
      await ctx.reply(await importPack(ctx, me, state, source));
    } catch (err) {
      if (err instanceof MediaSizeError) {
        await ctx.reply('Manifest exceeds the 1 MB limit.');
        return;
      }
      await ctx.reply(`Import failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
    return;
  }

  await ctx.reply('Usage: .pack <create|list|info|rename|delete|link|unlink|website|sync|export|import> ...');
});

export const PackUsageCommand = command('packuse', ['usepack', 'pstick', 'packsticker'], CommandCategory.PACK_USAGE, 'Add, send, and search saved stickers and sound stickers', 'packuse <add|list|send|sendall|random|remove|search|categories|category> ...', async (ctx) => {
  const action = ctx.args[0]?.toLowerCase() || 'random';
  const state = loadState();
  const me = user(state, ctx);

  if (action === 'add') {
    const pack = findPack(me, ctx.args[1]);
    if (!pack || pack.stickers.length >= MAX_STICKERS_PER_PACK) {
      await ctx.reply(pack ? `Sticker limit reached (${MAX_STICKERS_PER_PACK}).` : 'Usage: .packuse add <pack-id> [label | tag1,tag2]');
      return;
    }

    let prepared: PreparedPackSticker | null = null;
    try {
      prepared = await preparePackStickerAssets(ctx, pack);
    } catch (err) {
      if (err instanceof MediaSizeError) {
        await ctx.reply('Media exceeds the 15 MB processing limit.');
        return;
      }
      await ctx.reply('Could not convert that media into a pack sticker.');
      return;
    }

    if (!prepared) {
      await ctx.reply('Reply to a sticker, sound sticker, image, or short video (WebP <= 2 MB) with .packuse add <pack-id> [label | tags].');
      return;
    }

    if (me.packs[pack.id] !== pack) {
      await ctx.reply('That pack was deleted while the sticker was being prepared.');
      return;
    }

    const [label = '', tagsText = ''] = (ctx.rawArgs || ctx.args.join(' '))
      .replace(/^add\s+\S+\s*/i, '')
      .split('|')
      .map((part) => part.trim());
    const baseName = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const dir = packDir(ctx, pack.id);
    fs.mkdirSync(dir, { recursive: true });

    const fileName = `${baseName}.webp`;
    fs.writeFileSync(path.join(dir, fileName), prepared.webpBuffer);

    let audioFileName: string | undefined;
    if (prepared.audioBuffer) {
      audioFileName = `${baseName}.ogg`;
      fs.writeFileSync(path.join(dir, audioFileName), prepared.audioBuffer);
    }

    const item: PackSticker = {
      id: randomUUID().slice(0, 8),
      label: label.slice(0, 48) || undefined,
      tags: tagsText.split(',').map((tag) => tag.trim().toLowerCase()).filter(Boolean).slice(0, 12),
      fileName,
      bytes: prepared.webpBuffer.byteLength,
      audioFileName,
      audioBytes: prepared.audioBuffer?.byteLength,
      audioSeconds: prepared.audioSeconds,
      isAnimated: prepared.isAnimated || undefined,
      createdAt: new Date().toISOString(),
    };

    pack.stickers.push(item);
    pack.updatedAt = new Date().toISOString();
    saveState(state);
    const ownerKey = userKey(ctx);
    syncPackRowToDb(me, pack, ownerKey);
    if (isPackWebsiteSyncConfigured()) {
      const ownerSnapshot = { displayName: me.displayName, phoneNumber: me.phoneNumber, link: me.link };
      const packSnapshot = { ...pack, stickers: [...pack.stickers] };
      const itemSnapshot = { ...item };
      void (async () => {
        let remoteId = pack.remoteId;
        if (!remoteId) {
          const meta = await pushWebsitePackMetadata(ownerSnapshot, packSnapshot);
          remoteId = meta.remoteId;
          updateStoredPackState(ownerKey, pack.id, (target) => {
            target.remoteId = meta.remoteId;
            target.lastSyncedAt = packSnapshot.lastSyncedAt;
          });
        }
        const fileUrl = await pushWebsiteSticker(remoteId, itemSnapshot, prepared.webpBuffer, prepared.audioBuffer);
        updateStoredPackState(ownerKey, pack.id, (target) => {
          target.lastSyncedAt = new Date().toISOString();
          const targetItem = target.stickers.find((s) => s.id === itemSnapshot.id);
          if (targetItem) {
            targetItem.remoteSynced = true;
            if (fileUrl) targetItem.remoteFileUrl = fileUrl;
            if (itemSnapshot.remoteAudioUrl) targetItem.remoteAudioUrl = itemSnapshot.remoteAudioUrl;
          }
        });
      })().catch((err) => {
        logger.warn({ err: err instanceof Error ? err.message : err, packId: pack.id, stickerId: item.id }, 'Background sticker website upload failed');
      });
    }
    await ctx.reply(`Added ${audioFileName ? 'sound sticker' : 'sticker'} #${pack.stickers.length} to ${pack.name}.`);
    return;
  }

  if (action === 'list') {
    const pack = findPack(me, ctx.args[1]);
    if (!pack) {
      await ctx.reply('Usage: .packuse list <pack-id>');
      return;
    }
    if (!pack.stickers.length) {
      await ctx.reply(`${pack.name} is empty. Reply to a sticker, image, or video with .packuse add ${pack.id}.`);
      return;
    }
    const lines = pack.stickers.map((sticker, index) => {
      const badge = sticker.audioFileName ? ' [sound]' : sticker.isAnimated ? ' [anim]' : '';
      const tags = sticker.tags.length ? ` (${sticker.tags.join(', ')})` : '';
      return `${index + 1}. ${sticker.label || sticker.id}${badge}${tags}`;
    });
    await ctx.reply(`*${pack.name}* (${pack.stickers.length})\n${lines.join('\n')}\n\nSend one with .packuse send ${pack.id} <number>.`);
    return;
  }

  if (action === 'send' || action === 'random') {
    const pack = action === 'send'
      ? findPack(me, ctx.args[1])
      : (ctx.args[1] ? findPack(me, ctx.args[1]) : Object.values(me.packs).filter((item) => item.stickers.length)[Math.floor(Math.random() * Object.values(me.packs).filter((item) => item.stickers.length).length)]);
    const sticker = pack ? stickerRef(pack, action === 'send' ? ctx.args[2] : 'random') : undefined;
    if (!pack || !sticker) {
      await ctx.reply(action === 'send' ? 'Usage: .packuse send <pack-id> [number|random]' : 'No sticker found in your packs.');
      return;
    }
    await sendPackSticker(ctx, pack, sticker);
    return;
  }

  if (action === 'sendall' || action === 'dump') {
    const pack = findPack(me, ctx.args[1]);
    if (!pack || !pack.stickers.length) {
      await ctx.reply('Usage: .packuse sendall <pack-id> [count (max 10)]');
      return;
    }
    const requested = Number.parseInt(ctx.args[2] || '10', 10);
    const limit = Number.isFinite(requested) ? Math.min(10, Math.max(1, requested)) : 10;
    const slice = pack.stickers.slice(0, limit);
    for (const item of slice) {
      await sendPackSticker(ctx, pack, item);
    }
    return;
  }

  if (action === 'remove' || action === 'delete') {
    const pack = findPack(me, ctx.args[1]);
    const sticker = pack ? stickerRef(pack, ctx.args[2]) : undefined;
    if (!pack || !sticker) {
      await ctx.reply('Usage: .packuse remove <pack-id> <number|sticker-id>');
      return;
    }
    const dir = packDir(ctx, pack.id);
    fs.rmSync(path.join(dir, sticker.fileName), { force: true });
    if (sticker.audioFileName) {
      fs.rmSync(path.join(dir, sticker.audioFileName), { force: true });
    }
    pack.stickers = pack.stickers.filter((item) => item.id !== sticker.id);
    pack.updatedAt = new Date().toISOString();
    saveState(state);
    syncPackRowToDb(me, pack, userKey(ctx));
    if (pack.remoteId && isPackWebsiteSyncConfigured()) {
      void removeWebsiteSticker(pack.remoteId, sticker.id).catch((err) => {
        logger.warn({ err: err instanceof Error ? err.message : err, packId: pack.id, stickerId: sticker.id }, 'Could not remove sticker from website');
      });
    }
    await ctx.reply(`Removed sticker from ${pack.name}.`);
    return;
  }

  if (action === 'search') {
    const query = ctx.args.slice(1).join(' ').toLowerCase();
    if (!query) {
      await ctx.reply('Usage: .packuse search <query>');
      return;
    }
    const rows = Object.values(me.packs).flatMap((pack) =>
      pack.stickers
        .map((sticker, index) => ({ pack, sticker, index }))
        .filter(({ pack, sticker }) => [pack.name, pack.category, sticker.label, ...sticker.tags, sticker.audioFileName ? 'sound audio' : ''].filter(Boolean).join(' ').toLowerCase().includes(query))
    ).slice(0, 15);
    await ctx.reply(
      rows.length
        ? rows
            .map(({ pack, sticker, index }) => {
              const badge = sticker.audioFileName ? ' [sound]' : sticker.isAnimated ? ' [anim]' : '';
              return `- ${pack.id} #${index + 1}${badge}${sticker.label ? `: ${sticker.label}` : ''}`;
            })
            .join('\n')
        : 'No pack stickers matched.'
    );
    return;
  }

  if (action === 'categories') {
    const categories = [...new Set(Object.values(me.packs).map((pack) => pack.category).filter(Boolean))];
    await ctx.reply(categories.length ? `Pack categories\n${categories.map((category) => `- ${category}`).join('\n')}` : 'No pack categories yet.');
    return;
  }

  if (action === 'category') {
    const category = ctx.args.slice(1).join(' ').toLowerCase();
    const packs = Object.values(me.packs).filter((pack) => pack.category?.toLowerCase() === category);
    await ctx.reply(packs.length ? packs.map((pack) => `- ${pack.id}: ${pack.name} (${pack.stickers.length})`).join('\n') : 'No packs in that category.');
    return;
  }

  await ctx.reply('Usage: .packuse <add|list|send|sendall|random|remove|search|categories|category> ...');
});

export const PackCommands = [PackSystemCommand, PackUsageCommand];

// ---- Dashboard pack API ----------------------------------------------------
// Used by src/core/api-server.ts (dashboard-auth protected). Owner is the
// bot owner's phone-number key, same library the chat commands use.
export class PackApiError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) { super(message); this.statusCode = statusCode; }
}

function dashboardOwner(state: PackState, phoneDigits?: string): { ownerKey: string; me: PackUser } {
  const digits = (phoneDigits || config.OWNER_NUMBER || '').replace(/\D/g, '');
  let ownerKey = digits ? `${digits}@s.whatsapp.net` : '';
  if (!ownerKey || !state.users[ownerKey]) {
    const keys = Object.keys(state.users);
    if (!ownerKey && keys.length === 1) ownerKey = keys[0];
    else if (!ownerKey) throw new PackApiError('Owner number is not configured.', 500);
  }
  state.users[ownerKey] ||= {
    displayName: config.OWNER_NAME || 'Owner',
    phoneNumber: ownerKey.split('@')[0],
    packs: {},
  };
  return { ownerKey, me: state.users[ownerKey] };
}

function packSummary(pack: StickerPack) {
  return {
    id: pack.id, name: pack.name, description: pack.description || '',
    category: pack.category || '', stickerCount: pack.stickers.length,
    soundCount: pack.stickers.filter((s) => s.audioFileName).length,
    remoteId: pack.remoteId || null,
    websiteUrl: pack.remoteId ? buildPublicPackUrl(pack.remoteId) : null,
    lastSyncedAt: pack.lastSyncedAt || null,
    createdAt: pack.createdAt, updatedAt: pack.updatedAt,
  };
}

export function dashboardListPacks(phoneDigits?: string) {
  const { me } = dashboardOwner(loadState(), phoneDigits);
  return Object.values(me.packs).map(packSummary)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const THUMB_MAX_BYTES = 300 * 1024;
const THUMB_TOTAL_BUDGET = 1200 * 1024;

export function dashboardGetPack(phoneDigits: string | undefined, packId: string, withThumbs = false) {
  const { ownerKey, me } = dashboardOwner(loadState(), phoneDigits);
  const pack = findPack(me, packId);
  if (!pack) throw new PackApiError('Pack not found.', 404);
  let budget = THUMB_TOTAL_BUDGET;
  const dir = path.join(STORE_DIR, ownerKey, pack.id);
  const stickers = pack.stickers.map((sticker) => {
    const out: Record<string, unknown> = {
      id: sticker.id, label: sticker.label || '', tags: sticker.tags,
      bytes: sticker.bytes, isAnimated: Boolean(sticker.isAnimated),
      hasAudio: Boolean(sticker.audioFileName), audioBytes: sticker.audioBytes || 0,
      audioSeconds: sticker.audioSeconds || null, createdAt: sticker.createdAt,
      remoteSynced: Boolean(sticker.remoteSynced),
      fileUrl: `/api/packs/${pack.id}/stickers/${sticker.id}/file`,
      audioUrl: sticker.audioFileName ? `/api/packs/${pack.id}/stickers/${sticker.id}/audio` : null,
    };
    // Relay results truncate around 3M chars and binary cannot ride the
    // JSON shim, so thumbnails/audio travel as capped base64 data URLs.
    if (withThumbs && sticker.bytes <= THUMB_MAX_BYTES && sticker.bytes <= budget) {
      try {
        const buf = fs.readFileSync(path.join(dir, sticker.fileName));
        out.dataUrl = `data:image/webp;base64,${buf.toString('base64')}`;
        budget -= sticker.bytes;
      } catch { /* missing file: placeholder in UI */ }
    }
    if (withThumbs && sticker.audioFileName && (sticker.audioBytes || 0) <= THUMB_MAX_BYTES
        && (sticker.audioBytes || 0) <= budget) {
      try {
        const buf = fs.readFileSync(path.join(dir, sticker.audioFileName));
        out.audioDataUrl = `data:audio/ogg;base64,${buf.toString('base64')}`;
        budget -= sticker.audioBytes || 0;
      } catch { /* ignore */ }
    }
    return out;
  });
  return { ...packSummary(pack), stickers };
}

export function dashboardCreatePack(phoneDigits: string | undefined, input: { name?: string; description?: string; category?: string }) {
  const state = loadState();
  const { ownerKey, me } = dashboardOwner(state, phoneDigits);
  const name = String(input?.name || '').replace(/\s+/g, ' ').trim().slice(0, 64);
  const id = slug(name);
  if (!id) throw new PackApiError('Pack name is required.');
  if (me.packs[id]) throw new PackApiError('Pack already exists.', 409);
  if (Object.keys(me.packs).length >= MAX_PACKS_PER_USER) {
    throw new PackApiError(`Pack limit reached (${MAX_PACKS_PER_USER}).`, 409);
  }
  const now = new Date().toISOString();
  const pack: StickerPack = {
    id, name,
    description: String(input?.description || '').trim().slice(0, 300) || undefined,
    category: String(input?.category || '').replace(/\s+/g, ' ').trim().slice(0, 40) || undefined,
    createdAt: now, updatedAt: now, stickers: [],
  };
  me.packs[id] = pack;
  saveState(state);
  syncPackRowToDb(me, pack, ownerKey);
  backgroundWebsiteMetadataSync(ownerKey, me, pack);
  return packSummary(pack);
}

export function dashboardDeletePack(phoneDigits: string | undefined, packId: string) {
  const state = loadState();
  const { ownerKey, me } = dashboardOwner(state, phoneDigits);
  const pack = findPack(me, packId);
  if (!pack) throw new PackApiError('Pack not found.', 404);
  const remoteId = pack.remoteId;
  delete me.packs[pack.id];
  const dir = path.resolve(STORE_DIR, ownerKey, pack.id);
  if (dir.startsWith(path.resolve(STORE_DIR))) fs.rmSync(dir, { recursive: true, force: true });
  saveState(state);
  deleteStickerPackFromDb(remoteId || `${ownerKey}:${pack.id}`);
  if (remoteId && isPackWebsiteSyncConfigured()) {
    void removeWebsitePack(remoteId).catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err, remoteId }, 'Could not delete remote website pack');
    });
  }
  return { deleted: pack.id };
}

async function prepareDashboardSticker(buffer: Buffer, pack: StickerPack): Promise<PreparedPackSticker> {
  if (!buffer.length) throw new PackApiError('Empty upload.');
  if (buffer.byteLength > MAX_PACK_INPUT_BYTES) throw new PackApiError('Media exceeds the 15 MB processing limit.', 413);
  const isWebp = buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP';
  const isGif = buffer.subarray(0, 3).toString() === 'GIF';
  const isMp4 = buffer.subarray(4, 8).toString() === 'ftyp';
  const isWebm = buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
  let webpBuffer: Buffer;
  let audioBuffer: Buffer | undefined;
  let audioSeconds: number | undefined;
  let isAnimated = false;
  if (isGif || isMp4 || isWebm) {
    isAnimated = true;
    const ext = isGif ? 'gif' : isWebm ? 'webm' : 'mp4';
    webpBuffer = await stickerEngine.createAnimatedSticker(buffer, ext, {
      packName: pack.name, author: STICKER_WATERMARK, smartCrop: true,
    });
    try {
      const visualDurationMs = await measureAnimatedWebpDurationMs(webpBuffer);
      const audio = await transcodeToStickerOpus(buffer, ext, {
        ...(visualDurationMs > 0 ? { exactDurationSeconds: visualDurationMs / 1000 } : {}),
      });
      audioBuffer = audio.oggBuffer;
      audioSeconds = audio.seconds;
    } catch (err) {
      if (!(err instanceof NoAudioTrackError)) throw err;
    }
  } else if (isWebp) {
    const meta = await sharp(buffer, { animated: true }).metadata();
    isAnimated = (meta.pages || 1) > 1;
    webpBuffer = await stickerEngine.getMetadataManager().addMetadata(buffer, pack.name, STICKER_WATERMARK);
  } else {
    webpBuffer = await stickerEngine.createSticker(buffer, {
      packName: pack.name, author: STICKER_WATERMARK, smartCrop: true,
    });
  }
  if (webpBuffer.byteLength > MAX_STICKER_BYTES) {
    throw new PackApiError('Converted sticker exceeds the 2 MB limit.', 413);
  }
  return { webpBuffer, audioBuffer, audioSeconds, isAnimated };
}

export async function dashboardAddSticker(
  phoneDigits: string | undefined, packId: string,
  input: { buffer: Buffer; label?: string; tags?: string[] },
) {
  const state = loadState();
  const { ownerKey, me } = dashboardOwner(state, phoneDigits);
  const pack = findPack(me, packId);
  if (!pack) throw new PackApiError('Pack not found.', 404);
  if (pack.stickers.length >= MAX_STICKERS_PER_PACK) {
    throw new PackApiError(`Sticker limit reached (${MAX_STICKERS_PER_PACK}).`, 409);
  }
  let prepared: PreparedPackSticker;
  try { prepared = await prepareDashboardSticker(input.buffer, pack); }
  catch (err) {
    if (err instanceof PackApiError) throw err;
    throw new PackApiError('Could not convert that media into a pack sticker.');
  }
  if (me.packs[pack.id] !== pack) throw new PackApiError('That pack was deleted while the sticker was being prepared.', 409);
  const baseName = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const dir = path.join(STORE_DIR, ownerKey, pack.id);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${baseName}.webp`;
  fs.writeFileSync(path.join(dir, fileName), prepared.webpBuffer);
  let audioFileName: string | undefined;
  if (prepared.audioBuffer) {
    audioFileName = `${baseName}.ogg`;
    fs.writeFileSync(path.join(dir, audioFileName), prepared.audioBuffer);
  }
  const item: PackSticker = {
    id: randomUUID().slice(0, 8),
    label: String(input.label || '').trim().slice(0, 48) || undefined,
    tags: (input.tags || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 12),
    fileName, bytes: prepared.webpBuffer.byteLength,
    audioFileName, audioBytes: prepared.audioBuffer?.byteLength,
    audioSeconds: prepared.audioSeconds,
    isAnimated: prepared.isAnimated || undefined,
    createdAt: new Date().toISOString(),
  };
  pack.stickers.push(item);
  pack.updatedAt = new Date().toISOString();
  saveState(state);
  syncPackRowToDb(me, pack, ownerKey);
  if (isPackWebsiteSyncConfigured()) {
    const ownerSnapshot = { displayName: me.displayName, phoneNumber: me.phoneNumber, link: me.link };
    const packSnapshot = { ...pack, stickers: [...pack.stickers] };
    const itemSnapshot = { ...item };
    void (async () => {
      let remoteId = pack.remoteId;
      if (!remoteId) {
        const meta = await pushWebsitePackMetadata(ownerSnapshot, packSnapshot);
        remoteId = meta.remoteId;
        updateStoredPackState(ownerKey, pack.id, (target) => { target.remoteId = meta.remoteId; });
      }
      const fileUrl = await pushWebsiteSticker(remoteId, itemSnapshot, prepared.webpBuffer, prepared.audioBuffer);
      updateStoredPackState(ownerKey, pack.id, (target) => {
        target.lastSyncedAt = new Date().toISOString();
        const targetItem = target.stickers.find((s) => s.id === itemSnapshot.id);
        if (targetItem) {
          targetItem.remoteSynced = true;
          if (fileUrl) targetItem.remoteFileUrl = fileUrl;
          if (itemSnapshot.remoteAudioUrl) targetItem.remoteAudioUrl = itemSnapshot.remoteAudioUrl;
        }
      });
    })().catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err, packId: pack.id, stickerId: item.id }, 'Background sticker website upload failed');
    });
  }
  return { sticker: { id: item.id, label: item.label || '', hasAudio: Boolean(audioFileName), isAnimated: Boolean(item.isAnimated) }, pack: packSummary(pack) };
}

export function dashboardDeleteSticker(phoneDigits: string | undefined, packId: string, stickerId: string) {
  const state = loadState();
  const { ownerKey, me } = dashboardOwner(state, phoneDigits);
  const pack = findPack(me, packId);
  if (!pack) throw new PackApiError('Pack not found.', 404);
  const sticker = pack.stickers.find((s) => s.id === stickerId);
  if (!sticker) throw new PackApiError('Sticker not found.', 404);
  const dir = path.join(STORE_DIR, ownerKey, pack.id);
  fs.rmSync(path.join(dir, sticker.fileName), { force: true });
  if (sticker.audioFileName) fs.rmSync(path.join(dir, sticker.audioFileName), { force: true });
  pack.stickers = pack.stickers.filter((s) => s.id !== sticker.id);
  pack.updatedAt = new Date().toISOString();
  saveState(state);
  syncPackRowToDb(me, pack, ownerKey);
  if (pack.remoteId && isPackWebsiteSyncConfigured()) {
    void removeWebsiteSticker(pack.remoteId, sticker.id).catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err, packId: pack.id, stickerId: sticker.id }, 'Could not remove sticker from website');
    });
  }
  return { deleted: sticker.id, pack: packSummary(pack) };
}

export async function dashboardSyncPack(phoneDigits: string | undefined, packId: string) {
  const state = loadState();
  const { ownerKey, me } = dashboardOwner(state, phoneDigits);
  const pack = findPack(me, packId);
  if (!pack) throw new PackApiError('Pack not found.', 404);
  if (!isPackWebsiteSyncConfigured()) {
    throw new PackApiError('WEBSITE_PACK_API_BASE_URL and WEBSITE_PACK_API_TOKEN are not configured.', 503);
  }
  const result = await syncPackWithWebsite(me, pack, path.join(STORE_DIR, ownerKey, pack.id));
  saveState(state);
  syncPackRowToDb(me, pack, ownerKey);
  recordLogToDb('pack_sync', `Synced pack ${pack.id} to website from dashboard`, { owner: me.phoneNumber });
  return { ...result, pack: packSummary(pack) };
}

export function dashboardReadStickerFile(
  phoneDigits: string | undefined, packId: string, stickerId: string, kind: 'file' | 'audio',
): { buffer: Buffer; contentType: string } {
  const { ownerKey, me } = dashboardOwner(loadState(), phoneDigits);
  const pack = findPack(me, packId);
  if (!pack) throw new PackApiError('Pack not found.', 404);
  const sticker = pack.stickers.find((s) => s.id === stickerId);
  if (!sticker) throw new PackApiError('Sticker not found.', 404);
  const fileName = kind === 'audio' ? sticker.audioFileName : sticker.fileName;
  if (!fileName || !isSafeFileName(fileName)) throw new PackApiError('File not found.', 404);
  const dir = path.resolve(STORE_DIR, ownerKey, pack.id);
  const resolved = path.resolve(dir, fileName);
  if (!resolved.startsWith(dir + path.sep)) throw new PackApiError('File not found.', 404);
  if (!fs.existsSync(resolved)) throw new PackApiError('File not found.', 404);
  return {
    buffer: fs.readFileSync(resolved),
    contentType: kind === 'audio' ? 'audio/ogg' : 'image/webp',
  };
}
