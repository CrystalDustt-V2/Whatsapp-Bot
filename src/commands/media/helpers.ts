import { downloadContentFromMessage, proto } from '@whiskeysockets/baileys';
import type { MediaType } from '@whiskeysockets/baileys';
import type { BotContext } from '../../types';
import { extractStickerAndAudio, unwrapExtendedMessage } from '../../services/sound-sticker-proto';

export type DownloadableMediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker';

export interface DownloadedMedia {
  buffer: Buffer;
  kind: DownloadableMediaKind;
  mimetype: string;
  fileName?: string;
  extension: string;
}

export class MediaSizeError extends Error {
  constructor(maxBytes: number) {
    super(`Media exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit.`);
    this.name = 'MediaSizeError';
  }
}

type AnyMediaMessage =
  | proto.Message.IImageMessage
  | proto.Message.IVideoMessage
  | proto.Message.IAudioMessage
  | proto.Message.IDocumentMessage
  | proto.Message.IStickerMessage;

function unwrapMessage(message?: proto.IMessage | null): proto.IMessage | undefined {
  return unwrapExtendedMessage(message);
}

function getQuotedRawMessage(message?: proto.IMessage | null): proto.IMessage | undefined {
  if (!message) return undefined;
  return (
    message.extendedTextMessage?.contextInfo?.quotedMessage ||
    message.imageMessage?.contextInfo?.quotedMessage ||
    message.videoMessage?.contextInfo?.quotedMessage ||
    message.audioMessage?.contextInfo?.quotedMessage ||
    message.documentMessage?.contextInfo?.quotedMessage ||
    message.stickerMessage?.contextInfo?.quotedMessage ||
    undefined
  );
}

function getMedia(
  message: proto.IMessage | undefined,
  allowedKinds: DownloadableMediaKind[]
): { media: AnyMediaMessage; kind: DownloadableMediaKind } | null {
  if (!message) return null;

  if (message.imageMessage && allowedKinds.includes('image')) {
    return { media: message.imageMessage, kind: 'image' };
  }

  if (message.videoMessage && allowedKinds.includes('video')) {
    return { media: message.videoMessage, kind: 'video' };
  }

  if (message.audioMessage && allowedKinds.includes('audio')) {
    return { media: message.audioMessage, kind: 'audio' };
  }

  if (message.documentMessage && allowedKinds.includes('document')) {
    return { media: message.documentMessage, kind: 'document' };
  }

  if (message.stickerMessage && allowedKinds.includes('sticker')) {
    return { media: message.stickerMessage, kind: 'sticker' };
  }

  if (allowedKinds.includes('audio')) {
    const soundSticker = extractStickerAndAudio(message);
    if (soundSticker?.audio) {
      return { media: soundSticker.audio, kind: 'audio' };
    }
  }

  return null;
}

function extensionFromMedia(media: AnyMediaMessage, kind: DownloadableMediaKind): string {
  const fileName = 'fileName' in media ? media.fileName || undefined : undefined;
  const mimetype = media.mimetype || '';
  const fileExtension = fileName?.split('.').pop()?.toLowerCase();
  const mimeExtension = mimetype.split('/')[1]?.split(';')[0]?.toLowerCase();

  if (fileExtension && fileExtension.length <= 5) {
    return fileExtension === 'jpeg' ? 'jpg' : fileExtension;
  }

  if (mimeExtension) {
    return mimeExtension === 'jpeg' ? 'jpg' : mimeExtension;
  }

  return kind === 'image' ? 'jpg' : kind === 'video' ? 'mp4' : kind === 'audio' ? 'mp3' : kind === 'sticker' ? 'webp' : 'bin';
}

export async function downloadMediaMessageBuffer(
  media: AnyMediaMessage,
  kind: DownloadableMediaKind,
  maxBytes = Infinity
): Promise<Buffer> {
  if (Number(media.fileLength) > maxBytes) throw new MediaSizeError(maxBytes);

  const stream = await downloadContentFromMessage(media as any, kind as MediaType);
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) throw new MediaSizeError(maxBytes);
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function downloadFoundMedia(
  found: { media: AnyMediaMessage; kind: DownloadableMediaKind },
  maxBytes: number
): Promise<DownloadedMedia> {
  const buffer = await downloadMediaMessageBuffer(found.media, found.kind, maxBytes);

  return {
    buffer,
    kind: found.kind,
    mimetype: found.media.mimetype || '',
    fileName: 'fileName' in found.media ? found.media.fileName || undefined : undefined,
    extension: extensionFromMedia(found.media, found.kind),
  };
}

export async function downloadOwnMediaFromContext(
  ctx: BotContext,
  allowedKinds: DownloadableMediaKind[],
  maxBytes = Infinity
): Promise<DownloadedMedia | null> {
  const message = unwrapMessage(ctx.message.message);
  const found = getMedia(message, allowedKinds);
  return found ? downloadFoundMedia(found, maxBytes) : null;
}

export async function downloadQuotedMediaFromContext(
  ctx: BotContext,
  allowedKinds: DownloadableMediaKind[],
  maxBytes = Infinity
): Promise<DownloadedMedia | null> {
  const message = unwrapMessage(ctx.message.message);
  const quotedMessage = unwrapMessage(getQuotedRawMessage(message));
  const found = getMedia(quotedMessage, allowedKinds);
  return found ? downloadFoundMedia(found, maxBytes) : null;
}

export async function downloadMediaFromContext(
  ctx: BotContext,
  allowedKinds: DownloadableMediaKind[],
  maxBytes = Infinity
): Promise<DownloadedMedia | null> {
  const message = unwrapMessage(ctx.message.message);
  const quotedMessage = unwrapMessage(getQuotedRawMessage(message));
  const found = getMedia(message, allowedKinds) || getMedia(quotedMessage, allowedKinds);

  return found ? downloadFoundMedia(found, maxBytes) : null;
}

export function getSoundStickerFromContext(ctx: BotContext) {
  const rawMessage = ctx.message.message;
  const unwrapped = unwrapMessage(rawMessage);
  const rawQuoted = getQuotedRawMessage(unwrapped);
  return extractStickerAndAudio(rawMessage) || extractStickerAndAudio(rawQuoted);
}
