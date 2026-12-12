import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { promisify } from 'util';
import type { AnimatedStickerOptions } from '../types';
import { renderMemeOverlayPng } from './meme-overlay';

const execFileAsync = promisify(execFile);
const mkdtemp = promisify(fs.mkdtemp);
const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const rm = promisify(fs.rm);

export const MAX_ANIMATED_STICKER_BYTES = 480 * 1024;
export const MAX_STICKER_DURATION_SECONDS = 10;

export interface MediaProbeInfo {
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  width: number;
  height: number;
}

export function resolveMediaBinary(name: 'ffmpeg' | 'ffprobe', envPath?: string): string {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const configured = envPath?.trim();
  const explicitPath =
    configured && (path.isAbsolute(configured) || configured.includes('/') || configured.includes('\\'))
      ? path.resolve(process.cwd(), configured)
      : '';

  const localCandidates = [
    explicitPath,
    path.join(process.cwd(), '.local', 'bin', exe),
    path.join(process.cwd(), 'bin', exe),
    ...(process.platform !== 'win32' ? [`/home/container/.local/bin/${exe}`, `/home/container/bin/${exe}`] : []),
  ].filter(Boolean);

  for (const candidate of localCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return configured || exe;
}

function ffmpegBinary(): string {
  return resolveMediaBinary('ffmpeg', process.env.FFMPEG_PATH);
}

function ffprobeBinary(): string {
  return resolveMediaBinary('ffprobe', process.env.FFPROBE_PATH);
}

export function parseTimeToSeconds(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isFinite(val) && val >= 0 ? val : undefined;
  }

  const parts = trimmed.split(':').map((part) => Number(part));
  if (parts.some((p) => !Number.isFinite(p) || p < 0) || parts.length < 2 || parts.length > 3) {
    return undefined;
  }

  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

export async function probeMediaBuffer(buffer: Buffer, extension = 'bin'): Promise<MediaProbeInfo> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sticker-probe-'));
  const inputPath = path.join(dir, `input.${extension.replace(/[^a-z0-9]/gi, '') || 'bin'}`);

  try {
    await writeFile(inputPath, buffer);
    const { stdout } = await execFileAsync(
      ffprobeBinary(),
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', inputPath],
      { maxBuffer: 4 * 1024 * 1024 }
    );

    const parsed = JSON.parse(stdout || '{}') as {
      format?: { duration?: string | number };
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    };
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const rawDuration = Number(parsed.format?.duration);

    return {
      duration: Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0,
      hasVideo: Boolean(videoStream),
      hasAudio: Boolean(audioStream),
      width: videoStream?.width || 0,
      height: videoStream?.height || 0,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Total playback length of one loop of an animated WebP, in milliseconds,
 * from the sum of its per-frame delays. Returns 0 when the buffer is not
 * an animated WebP or has no delay information, so callers can fall back
 * to the requested duration. This is the loop length the recipient's
 * player actually repeats, so it is the duration the paired audio must
 * match exactly, not the requested/input duration.
 */
export async function measureAnimatedWebpDurationMs(webpBuffer: Buffer): Promise<number> {
  try {
    const meta = await sharp(webpBuffer, { animated: true }).metadata();
    const pages = meta.pages || 1;
    if (pages <= 1 || !Array.isArray(meta.delay) || meta.delay.length === 0) {
      return 0;
    }
    const total = meta.delay.reduce((sum, d) => sum + d, 0);
    return Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
  } catch {
    return 0;
  }
}

function videoEffectFilter(effect?: string): string | null {
  switch (effect?.toLowerCase()) {
    case 'bw':
    case 'blackwhite':
    case 'grayscale':
      return 'hue=s=0';
    case 'sepia':
      return 'colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131';
    case 'vintage':
    case 'retro':
      return 'eq=contrast=1.05:brightness=0.03:saturation=0.65,colorbalance=rs=.15:gs=.05:bs=-.1';
    case 'cartoon':
    case 'toon':
      return 'eq=saturation=1.45:contrast=1.15,unsharp=5:5:1.5:5:5:0.0';
    case 'glitch':
    case 'glitchy':
      return 'rgbashift=rh=-6:bh=6:rv=2:bv=-2';
    default:
      return null;
  }
}

async function buildShapeMaskPng(shape: 'circle' | 'rounded', size = 512): Promise<Buffer> {
  const inner =
    shape === 'circle'
      ? `<circle cx="${size / 2}" cy="${size / 2}" r="${size / 2 - 2}" fill="white"/>`
      : `<rect x="2" y="2" width="${size - 4}" height="${size - 4}" rx="74" fill="white"/>`;
  const svg = `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg"><rect width="${size}" height="${size}" fill="black"/>${inner}</svg>`;
  return sharp(Buffer.from(svg)).grayscale().png().toBuffer();
}

export async function renderAnimatedStickerWebp(
  inputBuffer: Buffer,
  inputExtension: string,
  options: AnimatedStickerOptions = {}
): Promise<Buffer> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sticker-anim-'));
  const ext = inputExtension.toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';

  let sourceBuffer = inputBuffer;
  let sourceExt = ext;

  // FFmpeg's WebP demuxer can fail on animated WebP chunks; convert animated WebP via Sharp to GIF first.
  if (ext === 'webp') {
    const meta = await sharp(inputBuffer, { animated: true }).metadata();
    if ((meta.pages || 1) > 1) {
      sourceBuffer = await sharp(inputBuffer, { animated: true }).gif().toBuffer();
      sourceExt = 'gif';
    } else {
      sourceBuffer = await sharp(inputBuffer).png().toBuffer();
      sourceExt = 'png';
    }
  }

  const inputPath = path.join(dir, `source.${sourceExt}`);
  const outputPath = path.join(dir, 'sticker.webp');
  const captionPath = options.topText || options.bottomText ? path.join(dir, 'caption.png') : null;
  const maskPath = options.shape ? path.join(dir, 'mask.png') : null;

  try {
    await writeFile(inputPath, sourceBuffer);
    if (captionPath) {
      const captionPng = await renderMemeOverlayPng(options.topText || '', options.bottomText || '');
      await writeFile(captionPath, captionPng);
    }
    if (maskPath && options.shape) {
      const mask = await buildShapeMaskPng(options.shape, 512);
      await writeFile(maskPath, mask);
    }

    const startSeconds = Math.max(0, options.startSeconds || 0);
    const requestedDuration = Math.min(
      MAX_STICKER_DURATION_SECONDS,
      Math.max(0.5, options.durationSeconds || MAX_STICKER_DURATION_SECONDS)
    );
    const maxBytes = options.maxSizeBytes || MAX_ANIMATED_STICKER_BYTES;
    const clampedSpeed = options.speed && Number.isFinite(options.speed) ? Math.min(2, Math.max(0.5, options.speed)) : undefined;

    const scaleFilter =
      options.smartCrop === false
        ? 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000'
        : 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512';

    const effectFilter = videoEffectFilter(options.effect);

    // Quality presets degrade fps/quality to fit the size cap, but NEVER the
    // duration: cutting the animation short while the audio keeps the
    // requested length makes sound and picture drift apart by one cut
    // length on every loop. The audio is trimmed to the measured visual
    // duration instead (see measureAnimatedWebpDurationMs).
    const presets = [
      { fps: 15, quality: 65, duration: requestedDuration },
      { fps: 12, quality: 45, duration: requestedDuration },
      { fps: 10, quality: 30, duration: requestedDuration },
      { fps: 8, quality: 20, duration: requestedDuration },
      { fps: 7, quality: 14, duration: requestedDuration },
      { fps: 5, quality: 8, duration: requestedDuration },
    ];

    let bestBuffer: Buffer | null = null;

    for (const preset of presets) {
      const baseChain = [
        scaleFilter,
        ...(effectFilter ? [effectFilter] : []),
        ...(clampedSpeed && clampedSpeed !== 1 ? [`setpts=${(1 / clampedSpeed).toFixed(3)}*PTS`] : []),
        `fps=${preset.fps}`,
        'setsar=1',
        'format=rgba',
      ].join(',');

      const args: string[] = ['-y'];
      if (startSeconds > 0) {
        args.push('-ss', startSeconds.toFixed(2));
      }
      args.push('-i', inputPath);

      let nextInputIndex = 1;
      const captionInputIndex = captionPath ? (args.push('-i', captionPath), nextInputIndex++) : -1;
      const maskInputIndex = maskPath ? (args.push('-i', maskPath), nextInputIndex++) : -1;

      if (captionPath || maskPath) {
        const graph: string[] = [`[0:v]${baseChain}[v0]`];
        let currentLabel = 'v0';
        if (captionPath) {
          graph.push(`[${currentLabel}][${captionInputIndex}:v]overlay=0:0:format=auto[vcap]`);
          currentLabel = 'vcap';
        }
        if (maskPath) {
          graph.push(`[${maskInputIndex}:v]format=gray[m]`);
          graph.push(`[${currentLabel}][m]alphamerge[out]`);
          currentLabel = 'out';
        }
        args.push('-filter_complex', graph.join(';'), '-map', `[${currentLabel}]`);
      } else {
        args.push('-vf', baseChain);
      }

      args.push(
        '-t',
        preset.duration.toFixed(2),
        '-vcodec',
        'libwebp_anim',
        '-lossless',
        '0',
        '-compression_level',
        '6',
        '-q:v',
        String(preset.quality),
        '-loop',
        '0',
        '-preset',
        'default',
        '-an',
        outputPath
      );

      await execFileAsync(ffmpegBinary(), args, { maxBuffer: 8 * 1024 * 1024 });
      const candidate = await readFile(outputPath);
      bestBuffer = candidate;
      if (candidate.length <= maxBytes) {
        return candidate;
      }
    }

    if (!bestBuffer) {
      throw new Error('Could not generate animated WebP sticker');
    }
    return bestBuffer;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
