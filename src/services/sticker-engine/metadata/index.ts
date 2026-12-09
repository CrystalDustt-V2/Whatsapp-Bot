import sharp from 'sharp';

export interface StickerMetadata {
  packName: string;
  author: string;
  publisher?: string;
  tags?: string[];
  categories?: string[];
}

export interface StickerExifOptions {
  emojis?: string[];
  soundSha256?: string;
  packId?: string;
}

export interface PrepareSoundStickerWebpOptions extends StickerExifOptions {
  packName?: string;
  author?: string;
  frameDurationMs?: number;
}

type WebpChunk = {
  fourcc: string;
  data: Buffer;
};

function makeWebpChunk(fourcc: string, data: Buffer): Buffer {
  const pad = data.length & 1;
  const out = Buffer.alloc(8 + data.length + pad);
  out.write(fourcc, 0, 4, 'ascii');
  out.writeUInt32LE(data.length, 4);
  data.copy(out, 8);
  return out;
}

function readWebpChunks(webp: Buffer): WebpChunk[] | null {
  if (webp.length < 12 || webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const chunks: WebpChunk[] = [];
  let offset = 12;
  while (offset + 8 <= webp.length) {
    const fourcc = webp.toString('ascii', offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    if (end > webp.length) return null;
    chunks.push({ fourcc, data: webp.subarray(offset + 8, end) });
    offset = end + (size & 1);
  }
  return offset === webp.length ? chunks : null;
}

export class StickerMetadataManager {
  createExif(packName: string, author: string, options: StickerExifOptions = {}): Buffer {
    const emojis = options.emojis?.map((e) => e.trim()).filter(Boolean);
    const exif: Record<string, unknown> = {
      'sticker-pack-id': options.packId || 'com.whatsapp.hybridbot',
      'sticker-pack-name': packName,
      'sticker-pack-publisher': author,
      emojis: emojis && emojis.length > 0 ? emojis : [''],
    };
    if (options.soundSha256) {
      exif['sound-sha256'] = options.soundSha256;
    }

    const exifBuffer = Buffer.from(JSON.stringify(exif), 'utf8');
    const exifHeader = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]);

    exifHeader.writeUIntLE(exifBuffer.length, 14, 4);
    return Buffer.concat([exifHeader, exifBuffer]);
  }

  extractExifJson(webp: Buffer): Record<string, any> | null {
    const chunks = readWebpChunks(webp);
    const exifChunk = chunks?.find((c) => c.fourcc === 'EXIF');
    if (!exifChunk || exifChunk.data.length < 2) return null;

    const jsonStart = exifChunk.data.indexOf(0x7b); // '{'
    if (jsonStart < 0) return null;
    try {
      return JSON.parse(exifChunk.data.subarray(jsonStart).toString('utf8')) as Record<string, any>;
    } catch {
      return null;
    }
  }

  async addMetadata(
    webp: Buffer,
    packName: string,
    author: string,
    options: StickerExifOptions = {}
  ): Promise<Buffer> {
    const chunks = readWebpChunks(webp);
    if (!chunks) return webp;

    const metadata = await sharp(webp, { animated: true }).metadata();
    const exif = this.createExif(packName, author, options);
    const nonExifChunks = chunks.filter((c) => c.fourcc !== 'EXIF');
    const vp8xIdx = nonExifChunks.findIndex((c) => c.fourcc === 'VP8X');

    const bodyParts: Buffer[] = [];
    if (vp8xIdx >= 0) {
      for (const chunk of nonExifChunks) {
        if (chunk.fourcc === 'VP8X') {
          const updated = Buffer.from(chunk.data);
          if (updated.length >= 1) updated[0] |= 0x08;
          bodyParts.push(makeWebpChunk('VP8X', updated));
        } else {
          bodyParts.push(makeWebpChunk(chunk.fourcc, chunk.data));
        }
      }
    } else {
      bodyParts.push(
        this.createVp8x(
          metadata.width || 512,
          metadata.pageHeight || metadata.height || 512,
          Boolean(metadata.hasAlpha),
          false
        ),
        ...nonExifChunks.map((c) => makeWebpChunk(c.fourcc, c.data))
      );
    }

    bodyParts.push(makeWebpChunk('EXIF', exif));
    return this.assembleWebpRiff(bodyParts);
  }

  /**
   * Ensures a WebP sticker is properly formatted for WhatsApp Sound Stickers:
   * - Wraps static WebP images into a valid 1-frame animated WebP (VP8X + ANIM + ANMF)
   * - Embeds sound-sha256 & emojis inside the 0x5741 EXIF metadata chunk
   * - Preserves existing sticker-pack-name/publisher when not overridden
   */
  async prepareSoundStickerWebp(
    webp: Buffer,
    options: PrepareSoundStickerWebpOptions = {}
  ): Promise<Buffer> {
    const chunks = readWebpChunks(webp);
    if (!chunks) return webp;

    const existingExif = this.extractExifJson(webp);
    const packName = options.packName ?? String(existingExif?.['sticker-pack-name'] ?? '');
    const author = options.author ?? String(existingExif?.['sticker-pack-publisher'] ?? '');
    const existingEmojis = Array.isArray(existingExif?.emojis)
      ? existingExif.emojis.map((e: unknown) => String(e)).filter(Boolean)
      : undefined;
    const emojis = options.emojis?.length ? options.emojis : existingEmojis?.length ? existingEmojis : ['🔊'];

    const exifBytes = this.createExif(packName, author, {
      emojis,
      soundSha256: options.soundSha256,
      packId: options.packId || (typeof existingExif?.['sticker-pack-id'] === 'string' ? existingExif['sticker-pack-id'] : undefined),
    });

    const isAlreadyAnimated = chunks.some((c) => c.fourcc === 'ANIM') && chunks.some((c) => c.fourcc === 'ANMF');
    if (isAlreadyAnimated) {
      return this.addMetadata(webp, packName, author, {
        emojis,
        soundSha256: options.soundSha256,
        packId: options.packId || (typeof existingExif?.['sticker-pack-id'] === 'string' ? existingExif['sticker-pack-id'] : undefined),
      });
    }

    const meta = await sharp(webp, { animated: true }).metadata();
    const width = meta.width || 512;
    const height = meta.pageHeight || meta.height || 512;
    const hasAlpha = Boolean(meta.hasAlpha || chunks.some((c) => c.fourcc === 'ALPH' || c.fourcc === 'VP8L'));

    const iccpChunks = chunks.filter((c) => c.fourcc === 'ICCP');
    const xmpChunks = chunks.filter((c) => c.fourcc === 'XMP ');
    const frameChunks = chunks.filter((c) => c.fourcc === 'ALPH' || c.fourcc === 'VP8 ' || c.fourcc === 'VP8L');
    if (frameChunks.length === 0) {
      return this.addMetadata(webp, packName, author, { emojis, soundSha256: options.soundSha256 });
    }

    const existingVp8x = chunks.find((c) => c.fourcc === 'VP8X');
    const baseFlags = existingVp8x && existingVp8x.data.length >= 1 ? existingVp8x.data[0] : 0;
    const vp8x = this.createVp8x(width, height, hasAlpha || Boolean(baseFlags & 0x10), true, baseFlags);

    const animPayload = Buffer.alloc(6, 0);
    const frameDurationMs = Math.max(100, Math.min(10_000, Math.round(options.frameDurationMs || 1000)));
    const anmfHeader = Buffer.alloc(16, 0);
    anmfHeader.writeUIntLE(Math.max(0, width - 1), 6, 3);
    anmfHeader.writeUIntLE(Math.max(0, height - 1), 9, 3);
    anmfHeader.writeUIntLE(frameDurationMs, 12, 3);
    anmfHeader[15] = 0x02;

    const anmfPayload = Buffer.concat([anmfHeader, ...frameChunks.map((c) => makeWebpChunk(c.fourcc, c.data))]);
    const bodyParts: Buffer[] = [
      vp8x,
      ...iccpChunks.map((c) => makeWebpChunk(c.fourcc, c.data)),
      makeWebpChunk('ANIM', animPayload),
      makeWebpChunk('ANMF', anmfPayload),
      makeWebpChunk('EXIF', exifBytes),
      ...xmpChunks.map((c) => makeWebpChunk(c.fourcc, c.data)),
    ];

    return this.assembleWebpRiff(bodyParts);
  }

  private assembleWebpRiff(bodyChunks: Buffer[]): Buffer {
    const body = Buffer.concat(bodyChunks);
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 4, 'ascii');
    riff.writeUInt32LE(body.length + 4, 4);
    riff.write('WEBP', 8, 4, 'ascii');
    return Buffer.concat([riff, body]);
  }

  private createVp8x(
    width: number,
    height: number,
    hasAlpha: boolean,
    animated: boolean,
    extraFlags = 0
  ): Buffer {
    const chunk = Buffer.alloc(18);
    chunk.write('VP8X', 0, 4, 'ascii');
    chunk.writeUInt32LE(10, 4);
    chunk[8] = (extraFlags & 0x2c) | 0x08 | (hasAlpha ? 0x10 : 0) | (animated ? 0x02 : 0);
    chunk.writeUIntLE(Math.max(0, width - 1), 12, 3);
    chunk.writeUIntLE(Math.max(0, height - 1), 15, 3);
    return chunk;
  }

  parseMetadata(data: any): StickerMetadata {
    return {
      packName: data['sticker-pack-name'] || 'WhatsApp Hybrid Bot',
      author: data['sticker-pack-publisher'] || 'Bot',
      publisher: data['sticker-pack-publisher'],
    };
  }
}

export default StickerMetadataManager;
