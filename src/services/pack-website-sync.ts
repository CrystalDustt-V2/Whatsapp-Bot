import * as fs from 'fs';
import * as path from 'path';
import config from '../config';
import logger from '../core/logger';

export type PackWebsiteOwner = {
  displayName: string;
  phoneNumber: string;
  link?: {
    type: 'email' | 'whatsapp';
    value: string;
    linkedAt?: string;
  };
};

export type SyncablePackSticker = {
  id: string;
  label?: string;
  tags: string[];
  fileName: string;
  bytes: number;
  isAnimated?: boolean;
  remoteSynced?: boolean;
  remoteFileUrl?: string;
  audioFileName?: string;
  audioBytes?: number;
  audioSeconds?: number;
  remoteAudioUrl?: string;
};

export type SyncablePack = {
  id: string;
  name: string;
  category?: string;
  remoteId?: string;
  lastSyncedAt?: string;
  stickers: SyncablePackSticker[];
};

const REQUEST_TIMEOUT_MS = 20_000;

export function isPackWebsiteSyncConfigured(): boolean {
  return Boolean(config.WEBSITE_PACK_API_BASE_URL?.trim() && config.WEBSITE_PACK_API_TOKEN?.trim());
}

function apiBaseUrl(): string {
  return (config.WEBSITE_PACK_API_BASE_URL || '').trim().replace(/\/+$/, '');
}

export function buildPublicPackUrl(remoteId: string): string {
  const base = (config.PUBLIC_PACK_WEBSITE_URL || config.PACK_WEBSITE_URL || '').trim().replace(/\/+$/, '');
  if (!base) return remoteId;
  return `${base}/${encodeURIComponent(remoteId)}`;
}

export function resolveRemotePackId(pack: SyncablePack, ownerPhone: string): string {
  if (pack.remoteId) return pack.remoteId;
  const ownerDigits = config.OWNER_NUMBER?.replace(/\D/g, '');
  const senderDigits = ownerPhone.replace(/\D/g, '');
  if (!senderDigits || (ownerDigits && senderDigits === ownerDigits)) {
    return pack.id;
  }
  const suffix = senderDigits.slice(-4);
  return `${pack.id}-${suffix}`.slice(0, 64);
}

async function packApiRequest<T = any>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  route: string,
  body?: Record<string, unknown>
): Promise<T> {
  const base = apiBaseUrl();
  const token = config.WEBSITE_PACK_API_TOKEN?.trim();
  if (!base || !token) {
    throw new Error('WEBSITE_PACK_API_BASE_URL and WEBSITE_PACK_API_TOKEN are required');
  }

  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${token}`,
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }

  const response = await fetch(`${base}${route.startsWith('/') ? route : `/${route}`}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const text = await response.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!response.ok) {
    throw new Error(json?.message || `Website pack API HTTP ${response.status}`);
  }

  return (json || {}) as T;
}

export async function pushWebsitePackMetadata(
  owner: PackWebsiteOwner,
  pack: SyncablePack
): Promise<{ remoteId: string; url: string }> {
  const remoteId = resolveRemotePackId(pack, owner.phoneNumber);
  const payload = {
    id: remoteId,
    name: pack.name,
    category: pack.category || 'General',
    visibility: 'public',
    owner: {
      displayName: owner.displayName || 'CrystalDust user',
      phoneNumber: owner.phoneNumber,
      ...(owner.link ? { link: owner.link } : {}),
    },
  };

  let response: any;
  if (pack.remoteId) {
    try {
      response = await packApiRequest('PATCH', `/bot/packs/${encodeURIComponent(remoteId)}`, {
        name: pack.name,
        category: pack.category || 'General',
        owner: payload.owner,
      });
    } catch {
      response = await packApiRequest('POST', '/bot/packs', payload);
    }
  } else {
    response = await packApiRequest('POST', '/bot/packs', payload);
  }

  const savedId = String(response?.pack?.id || remoteId);
  pack.remoteId = savedId;
  pack.lastSyncedAt = new Date().toISOString();
  return { remoteId: savedId, url: buildPublicPackUrl(savedId) };
}

export async function pushWebsiteSticker(
  remotePackId: string,
  sticker: SyncablePackSticker,
  webpBuffer: Buffer,
  audioBuffer?: Buffer
): Promise<string | undefined> {
  const response = await packApiRequest<{ sticker?: { fileUrl?: string; audioUrl?: string } }>(
    'POST',
    `/bot/packs/${encodeURIComponent(remotePackId)}/stickers`,
    {
      id: sticker.id,
      label: sticker.label,
      tags: sticker.tags,
      fileName: sticker.fileName,
      mimeType: 'image/webp',
      fileBase64: webpBuffer.toString('base64'),
      bytes: webpBuffer.byteLength,
      isAnimated: Boolean(sticker.isAnimated),
      ...(audioBuffer
        ? {
            audioBase64: audioBuffer.toString('base64'),
            audioFileName: sticker.audioFileName || `${sticker.id}.ogg`,
            audioMimeType: 'audio/ogg',
            audioBytes: audioBuffer.byteLength,
            audioSeconds: sticker.audioSeconds,
          }
        : {}),
    }
  );

  sticker.remoteSynced = true;
  if (response?.sticker?.fileUrl) {
    sticker.remoteFileUrl = response.sticker.fileUrl;
  }
  if (response?.sticker?.audioUrl) {
    sticker.remoteAudioUrl = response.sticker.audioUrl;
  }
  return sticker.remoteFileUrl;
}

export async function removeWebsiteSticker(remotePackId: string, stickerId: string): Promise<void> {
  await packApiRequest('DELETE', `/bot/packs/${encodeURIComponent(remotePackId)}/stickers/${encodeURIComponent(stickerId)}`);
}

export async function removeWebsitePack(remotePackId: string): Promise<void> {
  await packApiRequest('DELETE', `/bot/packs/${encodeURIComponent(remotePackId)}`);
}

export async function registerWebsiteAccountLink(type: 'email' | 'whatsapp', value: string): Promise<void> {
  const base = apiBaseUrl();
  if (!base) return;
  const response = await fetch(`${base}/pack-links`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ type, value }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Website link API returned HTTP ${response.status}${body ? `: ${body.slice(0, 120)}` : ''}`);
  }
}

export async function syncPackWithWebsite(
  owner: PackWebsiteOwner,
  pack: SyncablePack,
  packFolderPath: string
): Promise<{
  remoteId: string;
  url: string;
  uploadedCount: number;
  removedCount: number;
  totalStickers: number;
}> {
  const { remoteId, url } = await pushWebsitePackMetadata(owner, pack);

  let remoteStickerIds = new Set<string>();
  const remoteAudioIds = new Set<string>();
  try {
    const detail = await packApiRequest<{
      pack?: { stickers?: Array<{ id?: string; audioUrl?: string; hasAudio?: boolean }> };
    }>('GET', `/packs/${encodeURIComponent(remoteId)}`);
    for (const remote of detail?.pack?.stickers || []) {
      const remoteStickerId = String(remote.id || '');
      if (!remoteStickerId) continue;
      remoteStickerIds.add(remoteStickerId);
      if (remote.audioUrl || remote.hasAudio) remoteAudioIds.add(remoteStickerId);
    }
  } catch (err) {
    logger.debug({ err, remoteId }, 'Could not inspect existing remote stickers before upload');
  }

  let uploadedCount = 0;
  const localIds = new Set<string>();
  for (const sticker of pack.stickers) {
    localIds.add(sticker.id);
    const needsAudioUpload = Boolean(sticker.audioFileName) && !remoteAudioIds.has(sticker.id);
    if (remoteStickerIds.has(sticker.id) && sticker.remoteSynced && !needsAudioUpload) {
      continue;
    }
    const filePath = path.join(packFolderPath, sticker.fileName);
    if (!fs.existsSync(filePath)) continue;
    const buffer = fs.readFileSync(filePath);
    const audioPath = sticker.audioFileName ? path.join(packFolderPath, sticker.audioFileName) : null;
    const audioBuffer = audioPath && fs.existsSync(audioPath) ? fs.readFileSync(audioPath) : undefined;
    await pushWebsiteSticker(remoteId, sticker, buffer, audioBuffer);
    uploadedCount += 1;
  }

  let removedCount = 0;
  for (const remoteStickerId of remoteStickerIds) {
    if (!localIds.has(remoteStickerId)) {
      try {
        await removeWebsiteSticker(remoteId, remoteStickerId);
        removedCount += 1;
      } catch (err) {
        logger.debug({ err, remoteId, remoteStickerId }, 'Could not prune removed sticker from website');
      }
    }
  }

  pack.lastSyncedAt = new Date().toISOString();
  return {
    remoteId,
    url,
    uploadedCount,
    removedCount,
    totalStickers: pack.stickers.length,
  };
}
