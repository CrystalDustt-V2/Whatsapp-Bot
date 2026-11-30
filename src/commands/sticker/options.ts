import sharp from 'sharp';
import config from '../../config';
import { stickerEngine } from '../../services/sticker-engine';
import { MAX_ANIMATED_STICKER_BYTES, parseTimeToSeconds } from '../../services/sticker-engine/rendering/animated';
import { renderMemeOverlayPng } from '../../services/sticker-engine/rendering/meme-overlay';
import type { StickerAudioEffect } from '../../services/sticker-engine/types';
import type { DownloadedMedia } from '../media/helpers';

export const STICKER_WATERMARK = 'Created with CrystalDust V0 Bot';
const SHAPES = new Set(['circle', 'rounded']);

export const STICKER_EFFECTS: Record<string, { label: string; run(buffer: Buffer): Promise<Buffer> }> = {
  bw: { label: 'black and white', run: (buffer) => stickerEngine.createBlackAndWhiteSticker(buffer) },
  blackwhite: { label: 'black and white', run: (buffer) => stickerEngine.createBlackAndWhiteSticker(buffer) },
  grayscale: { label: 'black and white', run: (buffer) => stickerEngine.createBlackAndWhiteSticker(buffer) },
  sepia: { label: 'sepia', run: (buffer) => stickerEngine.createSepiaSticker(buffer) },
  vintage: { label: 'vintage', run: (buffer) => stickerEngine.createVintageSticker(buffer) },
  retro: { label: 'vintage', run: (buffer) => stickerEngine.createVintageSticker(buffer) },
  cartoon: { label: 'cartoon', run: (buffer) => stickerEngine.createCartoonSticker(buffer) },
  toon: { label: 'cartoon', run: (buffer) => stickerEngine.createCartoonSticker(buffer) },
  glitch: { label: 'glitch', run: (buffer) => stickerEngine.createGlitchSticker(buffer) },
  glitchy: { label: 'glitch', run: (buffer) => stickerEngine.createGlitchSticker(buffer) },
};

export interface ParsedStickerOptions {
  noCrop: boolean;
  shape?: 'circle' | 'rounded';
  effect?: string;
  packName?: string;
  author?: string;
  withSound: boolean;
  startSeconds?: number;
  durationSeconds?: number;
  volume?: number;
  speed?: number;
  audioEffect?: StickerAudioEffect;
  ttsText?: string;
  searchQuery?: string;
  topText?: string;
  bottomText?: string;
  helpRequested: boolean;
  remainingText: string;
}

function tokenizeArgs(rawArgs: string): string[] {
  const matches = rawArgs.trim().match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return matches.map((token) =>
    (token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))
      ? token.slice(1, -1)
      : token
  );
}

export function parseStickerFlags(rawArgs = ''): ParsedStickerOptions {
  const tokens = tokenizeArgs(rawArgs);
  let noCrop = false;
  let shape: 'circle' | 'rounded' | undefined;
  let effect: string | undefined;
  let packName: string | undefined;
  let author: string | undefined;
  let withSound = false;
  let startSeconds: number | undefined;
  let durationSeconds: number | undefined;
  let volume: number | undefined;
  let speed: number | undefined;
  let audioEffect: StickerAudioEffect | undefined;
  let ttsText: string | undefined;
  let searchQuery: string | undefined;
  let topText: string | undefined;
  let bottomText: string | undefined;
  let helpRequested = false;
  const remainingTokens: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const lower = token.toLowerCase();

    if (lower === '--help' || lower === '-h') {
      helpRequested = true;
    } else if (lower === '--nocrop' || lower === '--no-crop' || lower === '--nobg') {
      noCrop = true;
    } else if (lower === '--circle' || lower === '--round') {
      shape = 'circle';
    } else if (lower === '--rounded') {
      shape = 'rounded';
    } else if (lower === '--bw' || lower === '--grayscale' || lower === '--blackwhite') {
      effect = 'bw';
    } else if (lower === '--sepia') {
      effect = 'sepia';
    } else if (lower === '--vintage' || lower === '--retro') {
      effect = 'vintage';
    } else if (lower === '--glitch') {
      effect = 'glitch';
    } else if (lower === '--cartoon' || lower === '--toon') {
      effect = 'cartoon';
    } else if (lower === '--sound' || lower === '--audio' || lower === '--som') {
      withSound = true;
    } else if (lower === '--bass' || lower === '--bassboost') {
      audioEffect = 'bass';
      withSound = true;
    } else if (lower === '--nightcore') {
      audioEffect = 'nightcore';
      withSound = true;
    } else if (lower === '--reverb') {
      audioEffect = 'reverb';
      withSound = true;
    } else if (lower === '--echo') {
      audioEffect = 'echo';
      withSound = true;
    } else if (lower === '--tts' && tokens[i + 1]) {
      ttsText = tokens[++i];
      withSound = true;
    } else if ((lower === '--search' || lower === '--song') && tokens[i + 1]) {
      searchQuery = tokens[++i];
      withSound = true;
    } else if (lower === '--top' && tokens[i + 1]) {
      topText = tokens[++i];
    } else if (lower === '--bottom' && tokens[i + 1]) {
      bottomText = tokens[++i];
    } else if ((lower === '--pack' || lower === '--name') && tokens[i + 1]) {
      packName = tokens[++i];
    } else if (lower === '--author' && tokens[i + 1]) {
      author = tokens[++i];
    } else if ((lower === '--start' || lower === '--from' || lower === '--ss') && tokens[i + 1]) {
      startSeconds = parseTimeToSeconds(tokens[++i]);
    } else if ((lower === '--duration' || lower === '--dur' || lower === '-t' || lower === '-d') && tokens[i + 1]) {
      const parsedDur = Number(tokens[++i]);
      if (Number.isFinite(parsedDur) && parsedDur > 0) {
        durationSeconds = Math.min(10, Math.max(0.5, parsedDur));
      }
    } else if ((lower === '--volume' || lower === '--vol') && tokens[i + 1]) {
      const parsedVol = Number(tokens[++i]);
      if (Number.isFinite(parsedVol) && parsedVol > 0) {
        volume = Math.min(3, Math.max(0.1, parsedVol));
      }
    } else if (lower === '--speed' && tokens[i + 1]) {
      const parsedSpeed = Number(tokens[++i]);
      if (Number.isFinite(parsedSpeed) && parsedSpeed > 0) {
        speed = Math.min(2, Math.max(0.5, parsedSpeed));
      }
    } else if (SHAPES.has(lower) && !shape) {
      shape = lower as 'circle' | 'rounded';
    } else if (STICKER_EFFECTS[lower] && !effect) {
      effect = lower;
    } else {
      remainingTokens.push(token);
    }
  }

  return {
    noCrop,
    shape,
    effect,
    packName,
    author,
    withSound,
    startSeconds,
    durationSeconds,
    volume,
    speed,
    audioEffect,
    ttsText,
    searchQuery,
    topText,
    bottomText,
    helpRequested,
    remainingText: remainingTokens.join(' ').trim(),
  };
}

export interface BuiltStickerResult {
  webpBuffer: Buffer;
  isAnimated: boolean;
}

export async function buildVisualStickerWebp(
  media: Pick<DownloadedMedia, 'buffer' | 'kind' | 'mimetype' | 'extension'>,
  parsed: ParsedStickerOptions
): Promise<BuiltStickerResult> {
  const isUrlText = /^https?:\/\//i.test(parsed.remainingText);
  const metadataOptions = {
    packName: parsed.packName || (!isUrlText && parsed.remainingText ? parsed.remainingText.slice(0, 64) : config.OWNER_NAME),
    author: parsed.author || STICKER_WATERMARK,
  };
  const hasCaptions = Boolean(parsed.topText || parsed.bottomText);

  if (media.kind === 'video' || media.mimetype === 'image/gif' || media.extension === 'gif') {
    const webpBuffer = await stickerEngine.createAnimatedSticker(media.buffer, media.extension || 'mp4', {
      ...metadataOptions,
      smartCrop: !parsed.noCrop,
      shape: parsed.shape,
      effect: parsed.effect,
      startSeconds: parsed.startSeconds,
      durationSeconds: parsed.durationSeconds,
      speed: parsed.speed,
      topText: parsed.topText,
      bottomText: parsed.bottomText,
    });
    return { webpBuffer, isAnimated: true };
  }

  if (media.kind === 'sticker') {
    const meta = await sharp(media.buffer, { animated: true }).metadata();
    const isAnimated = (meta.pages || 1) > 1;
    const hasVisualTransform = Boolean(parsed.shape || parsed.effect || parsed.noCrop || hasCaptions);

    if (!hasVisualTransform && media.buffer.length <= MAX_ANIMATED_STICKER_BYTES) {
      const tagged = await stickerEngine
        .getMetadataManager()
        .addMetadata(media.buffer, metadataOptions.packName || '', metadataOptions.author || '');
      return { webpBuffer: tagged, isAnimated };
    }

    if (isAnimated) {
      const webpBuffer = await stickerEngine.createAnimatedSticker(media.buffer, 'webp', {
        ...metadataOptions,
        smartCrop: !parsed.noCrop,
        shape: parsed.shape,
        effect: parsed.effect,
        startSeconds: parsed.startSeconds,
        durationSeconds: parsed.durationSeconds,
        speed: parsed.speed,
        topText: parsed.topText,
        bottomText: parsed.bottomText,
      });
      return { webpBuffer, isAnimated: true };
    }
  }

  // Static image or static sticker with visual transforms / meme captions
  let workingBuffer: Buffer = media.buffer;
  if (parsed.effect && STICKER_EFFECTS[parsed.effect]) {
    workingBuffer = Buffer.from(await STICKER_EFFECTS[parsed.effect].run(workingBuffer));
  }

  let webpBuffer = parsed.shape
    ? await stickerEngine.createShapedSticker(workingBuffer, parsed.shape, metadataOptions)
    : await stickerEngine.createSticker(workingBuffer, { ...metadataOptions, smartCrop: !parsed.noCrop });

  if (hasCaptions) {
    const captionPng = await renderMemeOverlayPng(parsed.topText || '', parsed.bottomText || '');
    const composited = await sharp(webpBuffer)
      .composite([{ input: captionPng, gravity: 'center' }])
      .webp({ quality: 90 })
      .toBuffer();
    webpBuffer = await stickerEngine
      .getMetadataManager()
      .addMetadata(composited, metadataOptions.packName || '', metadataOptions.author || '');
  }

  return { webpBuffer, isAnimated: false };
}
