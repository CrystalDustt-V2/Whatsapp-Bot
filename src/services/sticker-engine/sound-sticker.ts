import {
  generateWAMessageFromContent,
  getContentType,
  getMediaKeys,
  jidNormalizedUser,
  prepareWAMessageMedia,
  proto,
  unixTimestampSeconds,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import {
  ensureSoundStickerProtoPatch,
  registerPendingSoundSticker,
  unregisterPendingSoundSticker,
  unwrapExtendedMessage,
} from '../sound-sticker-proto';
import StickerMetadataManager from './metadata';
import {
  MAX_STICKER_DURATION_SECONDS,
  measureAnimatedWebpDurationMs,
  probeMediaBuffer,
  renderAnimatedStickerWebp,
  resolveMediaBinary,
} from './rendering/animated';
import type { AnimatedStickerOptions, StickerAudioEffect } from './types';

const execFileAsync = promisify(execFile);
const mkdtemp = promisify(fs.mkdtemp);
const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const rm = promisify(fs.rm);

const STREAMING_SIDECAR_CHUNK_SIZE = 64 * 1024;
const AES_BLOCK_SIZE = 16;
const metadataManager = new StickerMetadataManager();

ensureSoundStickerProtoPatch();

export interface StickerAudioOptions {
  startSeconds?: number;
  durationSeconds?: number;
  /**
   * When set, the audio is trimmed/padded to exactly this length (seconds,
   * sub-second precision). Callers pass the measured duration of the paired
   * animated WebP loop here so sound and picture stay in sync on every
   * repeat instead of drifting apart by the difference each loop.
   */
  exactDurationSeconds?: number;
  volume?: number;
  audioEffect?: StickerAudioEffect;
  speed?: number;
}

export interface TranscodedStickerAudio {
  oggBuffer: Buffer;
  seconds: number;
  waveform: Uint8Array;
  /** Measured duration of the transcoded Ogg in milliseconds. */
  durationMs: number;
}

export interface GeneratedSoundStickerMedia {
  stickerBuffer: Buffer;
  audioBuffer: Buffer;
  seconds: number;
  waveform: Uint8Array;
  isAnimated: boolean;
  /** Measured duration of one WebP loop in milliseconds. */
  durationMs: number;
}

export interface SendSoundStickerParams {
  stickerWebp: Buffer;
  audioOgg: Buffer;
  seconds: number;
  waveform?: Uint8Array;
  isAnimated: boolean;
  quoted?: WAMessage;
  packName?: string;
  author?: string;
  emojis?: string[];
  /**
   * For a static (single-frame) sticker, how long the one frame is shown
   * per loop, in ms. Callers pass the audio's measured duration so the
   * still image stays on screen for exactly one audio play per loop
   * instead of the 1000ms default in prepareSoundStickerWebp.
   */
  frameDurationMs?: number;
}

function ffmpegBinary(): string {
  return resolveMediaBinary('ffmpeg', process.env.FFMPEG_PATH);
}

export class NoAudioTrackError extends Error {
  constructor() {
    super('This video/media has no audio track.');
    this.name = 'NoAudioTrackError';
  }
}

/**
 * Generates WhatsApp's 64KB sliding HMAC-SHA256 streaming sidecar tags for encrypted media.
 */
export function makeStreamingSidecar(iv: Buffer, macKey: Buffer, encryptedBuffer: Buffer): Buffer {
  const sidecarChunks: Buffer[] = [];
  let currentIv = iv;

  for (let offset = 0; offset < encryptedBuffer.length; offset += STREAMING_SIDECAR_CHUNK_SIZE) {
    const end = Math.min(offset + STREAMING_SIDECAR_CHUNK_SIZE, encryptedBuffer.length);
    const chunk = encryptedBuffer.subarray(offset, end);
    const digest = crypto.createHmac('sha256', macKey).update(currentIv).update(chunk).digest();
    sidecarChunks.push(digest.subarray(0, 10));

    if (end < encryptedBuffer.length && end >= AES_BLOCK_SIZE) {
      currentIv = encryptedBuffer.subarray(end - AES_BLOCK_SIZE, end);
    }
  }

  return Buffer.concat(sidecarChunks);
}

async function computeWaveformFromOggFile(oggPath: string): Promise<Uint8Array> {
  try {
    const { stdout } = await execFileAsync(
      ffmpegBinary(),
      ['-v', 'error', '-i', oggPath, '-f', 's16le', '-ac', '1', '-ar', '8000', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }
    );

    const pcm = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    const totalSamples = Math.floor(pcm.length / 2);
    const bars = 64;
    if (totalSamples < bars) {
      return new Uint8Array(bars);
    }

    const blockSize = Math.floor(totalSamples / bars);
    const averages: number[] = [];
    let maxAvg = 0;

    for (let i = 0; i < bars; i++) {
      let sum = 0;
      const startSample = i * blockSize;
      for (let j = 0; j < blockSize; j++) {
        const sample = pcm.readInt16LE((startSample + j) * 2);
        sum += Math.abs(sample);
      }
      const avg = sum / blockSize;
      averages.push(avg);
      if (avg > maxAvg) maxAvg = avg;
    }

    if (maxAvg <= 0) {
      return new Uint8Array(bars);
    }

    return new Uint8Array(averages.map((val) => Math.min(100, Math.floor((val / maxAvg) * 100))));
  } catch {
    return new Uint8Array(64);
  }
}

export async function computeOggAudioInfo(
  oggBuffer: Buffer
): Promise<{ seconds: number; waveform: Uint8Array; durationMs: number }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sticker-ogg-info-'));
  const oggPath = path.join(dir, 'audio.ogg');
  try {
    await writeFile(oggPath, oggBuffer);
    const [probe, waveform] = await Promise.all([
      probeMediaBuffer(oggBuffer, 'ogg'),
      computeWaveformFromOggFile(oggPath),
    ]);
    const seconds = Math.max(1, Math.min(MAX_STICKER_DURATION_SECONDS, Math.round(probe.duration || 1)));
    return { seconds, waveform, durationMs: Math.round((probe.duration || 0) * 1000) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extracts and transcodes any audio/video buffer to WhatsApp-compatible mono OGG/Opus
 * capped at 10 seconds along with its duration and 64-bar waveform.
 */
export async function transcodeToStickerOpus(
  inputBuffer: Buffer,
  inputExtension = 'mp4',
  options: StickerAudioOptions = {}
): Promise<TranscodedStickerAudio> {
  const ext = inputExtension.toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  const probe = await probeMediaBuffer(inputBuffer, ext);
  if (!probe.hasAudio) {
    throw new NoAudioTrackError();
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'sticker-opus-'));
  const inputPath = path.join(dir, `source.${ext}`);
  const outputPath = path.join(dir, 'audio.ogg');

  try {
    await writeFile(inputPath, inputBuffer);

    const startSeconds = Math.max(0, options.startSeconds || 0);
    // exactDurationSeconds is the measured WebP loop length and wins over
    // durationSeconds: it is what the recipient repeats, so the audio must
    // be exactly this long. Without it, a shorter input or encoder frame
    // padding leaves the audio a few dozen milliseconds off per loop.
    const exactDurationSeconds =
      options.exactDurationSeconds && Number.isFinite(options.exactDurationSeconds)
        ? Math.min(MAX_STICKER_DURATION_SECONDS, Math.max(0.1, options.exactDurationSeconds))
        : undefined;
    const durationSeconds = Math.min(
      MAX_STICKER_DURATION_SECONDS,
      Math.max(0.5, options.durationSeconds || MAX_STICKER_DURATION_SECONDS)
    );

    const args: string[] = ['-y'];
    if (startSeconds > 0) {
      args.push('-ss', startSeconds.toFixed(2));
    }
    const targetDurationSeconds = exactDurationSeconds ?? durationSeconds;

    args.push('-i', inputPath, '-vn', '-sn', '-dn', '-map', '0:a:0', '-t', targetDurationSeconds.toFixed(3));

    const audioFilters: string[] = [];
    if (options.audioEffect === 'bass') {
      audioFilters.push('bass=g=15:f=100');
    } else if (options.audioEffect === 'nightcore') {
      audioFilters.push('asetrate=48000*1.25', 'aresample=48000');
    } else if (options.audioEffect === 'reverb') {
      audioFilters.push('aecho=0.8:0.9:500:0.5');
    } else if (options.audioEffect === 'echo') {
      audioFilters.push('aecho=0.8:0.88:500:0.5');
    }

    if (options.speed && Number.isFinite(options.speed)) {
      const clampedSpeed = Math.min(2, Math.max(0.5, options.speed));
      if (clampedSpeed !== 1) {
        audioFilters.push(`atempo=${clampedSpeed.toFixed(2)}`);
      }
    }

    if (options.volume && Number.isFinite(options.volume)) {
      const clampedVol = Math.min(3, Math.max(0.1, options.volume));
      audioFilters.push(`volume=${clampedVol.toFixed(2)}`);
    }

    if (exactDurationSeconds !== undefined) {
      // Pad short audio with silence and cut long audio to the exact loop
      // length, so the Ogg stream itself (not just its rounded seconds
      // field) is one WebP loop long. Runs after speed/volume/effects so
      // those filters see the full clip first.
      audioFilters.push(`apad,atrim=0:${exactDurationSeconds.toFixed(3)}`);
    }

    if (audioFilters.length) {
      args.push('-af', audioFilters.join(','));
    }

    args.push(
      '-ac',
      '1',
      '-ar',
      '48000',
      '-c:a',
      'libopus',
      '-b:a',
      '40k',
      '-vbr',
      'on',
      '-application',
      'audio',
      '-avoid_negative_ts',
      'make_zero',
      '-f',
      'ogg',
      outputPath
    );

    await execFileAsync(ffmpegBinary(), args, { maxBuffer: 4 * 1024 * 1024 });

    const oggBuffer = await readFile(outputPath);
    const oggProbe = await probeMediaBuffer(oggBuffer, 'ogg');
    const durationMs = Math.round((oggProbe.duration || 0) * 1000);
    const seconds =
      exactDurationSeconds !== undefined
        ? Math.max(1, Math.min(MAX_STICKER_DURATION_SECONDS, Math.round(exactDurationSeconds)))
        : Math.max(1, Math.min(MAX_STICKER_DURATION_SECONDS, Math.round(oggProbe.duration || 1)));
    const waveform = await computeWaveformFromOggFile(outputPath);

    return { oggBuffer, seconds, waveform, durationMs };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Converts a video buffer into paired WhatsApp Sound Sticker payloads:
 * - Animated 512x512 WebP (< 500 KB) with 0x5741 EXIF + sound-sha256
 * - Mono 48kHz Ogg/Opus audio trimmed to matching duration
 */
export async function createSoundStickerFromVideo(
  videoBuffer: Buffer,
  inputExtension = 'mp4',
  options: AnimatedStickerOptions & StickerAudioOptions & { emojis?: string[] } = {}
): Promise<GeneratedSoundStickerMedia> {
  // Visual first, then audio trimmed to the visual's measured loop length.
  // Generating them in parallel with the same requested duration is what
  // drifted: the WebP loop can end up shorter (input shorter than the
  // request, fps frame grid) while the audio keeps the requested length.
  const rawWebp = await renderAnimatedStickerWebp(videoBuffer, inputExtension, options);
  const visualDurationMs = await measureAnimatedWebpDurationMs(rawWebp);
  const audio = await transcodeToStickerOpus(videoBuffer, inputExtension, {
    ...options,
    ...(visualDurationMs > 0 ? { exactDurationSeconds: visualDurationMs / 1000 } : {}),
  });

  const soundSha256 = crypto.createHash('sha256').update(audio.oggBuffer).digest('base64');
  const stickerBuffer = await metadataManager.prepareSoundStickerWebp(rawWebp, {
    packName: options.packName,
    author: options.author,
    emojis: options.emojis,
    soundSha256,
  });

  return {
    stickerBuffer,
    audioBuffer: audio.oggBuffer,
    seconds: audio.seconds,
    waveform: audio.waveform,
    isAnimated: true,
    durationMs: visualDurationMs > 0 ? visualDurationMs : audio.durationMs,
  };
}

function buildQuotedContextInfo(
  jid: string,
  quoted?: WAMessage,
  userJid?: string
): proto.IContextInfo | undefined {
  if (!quoted?.message) return undefined;

  const participant = quoted.key.fromMe
    ? userJid
    : quoted.participant || quoted.key.participant || quoted.key.remoteJid;
  if (!participant) return undefined;

  const unwrappedQuoted = unwrapExtendedMessage(quoted.message);
  if (!unwrappedQuoted) return undefined;

  const quotedType = getContentType(unwrappedQuoted);
  if (!quotedType) return undefined;

  const rawQuotedVal = unwrappedQuoted[quotedType];
  const quotedCopy =
    rawQuotedVal && typeof rawQuotedVal === 'object'
      ? (() => {
          const clone = { ...(rawQuotedVal as Record<string, any>) };
          delete clone.contextInfo;
          return clone;
        })()
      : rawQuotedVal;

  const quotedMsg = proto.Message.fromObject({ [quotedType]: quotedCopy });
  const contextInfo: proto.IContextInfo = {
    participant: jidNormalizedUser(participant),
    stanzaId: quoted.key.id || undefined,
    quotedMessage: quotedMsg,
  };

  if (quoted.key.remoteJid && jid !== quoted.key.remoteJid) {
    contextInfo.remoteJid = quoted.key.remoteJid;
  }

  return contextInfo;
}

async function uploadAudioForSticker(
  socket: WASocket,
  oggBuffer: Buffer,
  seconds: number,
  waveform?: Uint8Array
): Promise<proto.Message.IAudioMessage> {
  const mediaKey = crypto.randomBytes(32);
  const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'audio');
  if (!cipherKey || !iv || !macKey) {
    throw new Error('Failed to derive audio encryption keys.');
  }

  const aes = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const ciphertext = Buffer.concat([aes.update(oggBuffer), aes.final()]);
  const mac = crypto.createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10);
  const encBytes = Buffer.concat([ciphertext, mac]);
  const fileSha256 = crypto.createHash('sha256').update(oggBuffer).digest();
  const fileEncSha256 = crypto.createHash('sha256').update(encBytes).digest();
  const streamingSidecar = makeStreamingSidecar(Buffer.from(iv), Buffer.from(macKey), encBytes);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'sticker-audio-enc-'));
  const encFilePath = path.join(tmpDir, 'audio-enc');

  try {
    await writeFile(encFilePath, encBytes);
    const { mediaUrl, directPath } = await socket.waUploadToServer(encFilePath, {
      fileEncSha256B64: fileEncSha256.toString('base64'),
      mediaType: 'audio',
    });

    return {
      url: mediaUrl,
      directPath,
      mimetype: 'audio/ogg; codecs=opus',
      fileSha256,
      fileEncSha256,
      fileLength: oggBuffer.length,
      seconds,
      ptt: false,
      mediaKey,
      mediaKeyTimestamp: unixTimestampSeconds(),
      streamingSidecar,
      ...(waveform ? { waveform } : {}),
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Uploads both WebP sticker (with sound-sha256 EXIF & animated container) and OGG/Opus
 * audio payloads, attaches wire field 134/24/25/26 metadata to stickerMessage, and
 * relays via socket.relayMessage so Baileys preserves <enc mediatype="sticker">.
 */
export async function sendSoundSticker(
  socket: WASocket,
  jid: string,
  params: SendSoundStickerParams
): Promise<proto.WebMessageInfo> {
  ensureSoundStickerProtoPatch();

  const soundSha256 = crypto.createHash('sha256').update(params.audioOgg).digest('base64');
  const preparedWebp = await metadataManager.prepareSoundStickerWebp(params.stickerWebp, {
    soundSha256,
    emojis: params.emojis?.length ? params.emojis : ['🔊'],
    packName: params.packName,
    author: params.author,
    frameDurationMs: params.frameDurationMs,
  });

  const [stickerPrepared, audioMessage] = await Promise.all([
    prepareWAMessageMedia({ sticker: preparedWebp }, { upload: socket.waUploadToServer }),
    uploadAudioForSticker(socket, params.audioOgg, params.seconds, params.waveform),
  ]);

  if (!stickerPrepared.stickerMessage) {
    throw new Error('Failed to upload sticker WebP payload.');
  }

  const userJid = socket.user?.id ? jidNormalizedUser(socket.user.id) : jid;
  const contextInfo = buildQuotedContextInfo(jid, params.quoted, userJid);
  const emojiTag = (params.emojis?.length ? params.emojis : ['🔊']).join('');

  const stickerPayload: proto.Message.IStickerMessage = {
    ...stickerPrepared.stickerMessage,
    mimetype: 'image/webp',
    width: 512,
    height: 512,
    isAnimated: true,
    stickerSentTs: Date.now(),
    ...(contextInfo ? { contextInfo } : {}),
  };

  const audioBytes = Buffer.from(proto.Message.AudioMessage.encode(audioMessage).finish());
  const topLevelMessage = proto.Message.fromObject({
    stickerMessage: stickerPayload,
  });

  const waMsg = generateWAMessageFromContent(jid, topLevelMessage, { userJid });
  const targetSticker = waMsg.message?.stickerMessage;
  if (!targetSticker) {
    throw new Error('Failed to build outgoing Sound Sticker payload.');
  }

  const pendingEntry = registerPendingSoundSticker(targetSticker, {
    audioBytes,
    premium: 0,
    emojis: emojiTag || '🔊',
  });

  try {
    // Do NOT pass mediatype as an additional attribute: Baileys puts it on the
    // <message> node, and WhatsApp rejects type="text" + mediatype="sticker"
    // with ack 479 (SMAX_INVALID). The <enc> nodes still get mediatype="sticker"
    // from getMediaType inside relayMessage.
    await socket.relayMessage(jid, waMsg.message!, {
      messageId: waMsg.key.id!,
    });
  } finally {
    unregisterPendingSoundSticker(targetSticker, pendingEntry);
  }

  return waMsg;
}

export async function sendStoredSoundStickerOrFallback(
  socket: WASocket,
  jid: string,
  params: {
    webpBuffer: Buffer;
    audioBuffer?: Buffer | null;
    audioSeconds?: number;
    isAnimated?: boolean;
    quoted?: WAMessage;
  }
): Promise<void> {
  if (params.audioBuffer && params.audioBuffer.length > 0) {
    const info = await computeOggAudioInfo(params.audioBuffer);
    // A stored sticker's WebP loop and stored audio were not necessarily
    // generated together: sync them here. Animated: re-trim the audio to
    // the WebP loop. Static: hold the single frame for one audio play.
    let audioOgg = params.audioBuffer;
    let audioSeconds = params.audioSeconds || info.seconds;
    let audioWaveform = info.waveform;
    let frameDurationMs: number | undefined;
    if (params.isAnimated) {
      const visualDurationMs = await measureAnimatedWebpDurationMs(params.webpBuffer);
      if (visualDurationMs > 0 && Math.abs(visualDurationMs - info.durationMs) > 20) {
        const synced = await transcodeToStickerOpus(params.audioBuffer, 'ogg', {
          exactDurationSeconds: visualDurationMs / 1000,
        });
        audioOgg = synced.oggBuffer;
        audioSeconds = synced.seconds;
        audioWaveform = synced.waveform;
      }
    } else {
      frameDurationMs = info.durationMs > 0 ? info.durationMs : undefined;
    }
    await sendSoundSticker(socket, jid, {
      stickerWebp: params.webpBuffer,
      audioOgg,
      seconds: audioSeconds,
      waveform: audioWaveform,
      isAnimated: Boolean(params.isAnimated),
      quoted: params.quoted,
      frameDurationMs,
    });
    return;
  }

  await socket.sendMessage(
    jid,
    {
      sticker: params.webpBuffer,
      mimetype: 'image/webp',
      isAnimated: Boolean(params.isAnimated),
    },
    params.quoted ? { quoted: params.quoted } : undefined
  );
}
