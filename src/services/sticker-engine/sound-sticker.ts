import {
  encryptedStream,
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
  unwrapExtendedMessage,
  type SoundStickerMessageContent,
} from '../sound-sticker-proto';
import { MAX_STICKER_DURATION_SECONDS, probeMediaBuffer } from './rendering/animated';
import type { StickerAudioEffect } from './types';

const execFileAsync = promisify(execFile);
const mkdtemp = promisify(fs.mkdtemp);
const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const unlink = promisify(fs.unlink);
const rm = promisify(fs.rm);

const STREAMING_SIDECAR_CHUNK_SIZE = 64 * 1024;
const AES_BLOCK_SIZE = 16;

ensureSoundStickerProtoPatch();

export interface StickerAudioOptions {
  startSeconds?: number;
  durationSeconds?: number;
  volume?: number;
  audioEffect?: StickerAudioEffect;
  speed?: number;
}

export interface TranscodedStickerAudio {
  oggBuffer: Buffer;
  seconds: number;
  waveform: Uint8Array;
}

export interface SendSoundStickerParams {
  stickerWebp: Buffer;
  audioOgg: Buffer;
  seconds: number;
  waveform?: Uint8Array;
  isAnimated: boolean;
  quoted?: WAMessage;
}

function ffmpegBinary(): string {
  return process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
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
): Promise<{ seconds: number; waveform: Uint8Array }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sticker-ogg-info-'));
  const oggPath = path.join(dir, 'audio.ogg');
  try {
    await writeFile(oggPath, oggBuffer);
    const [probe, waveform] = await Promise.all([
      probeMediaBuffer(oggBuffer, 'ogg'),
      computeWaveformFromOggFile(oggPath),
    ]);
    const seconds = Math.max(1, Math.min(MAX_STICKER_DURATION_SECONDS, Math.round(probe.duration || 1)));
    return { seconds, waveform };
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
    const durationSeconds = Math.min(
      MAX_STICKER_DURATION_SECONDS,
      Math.max(0.5, options.durationSeconds || MAX_STICKER_DURATION_SECONDS)
    );

    const args: string[] = ['-y'];
    if (startSeconds > 0) {
      args.push('-ss', startSeconds.toFixed(2));
    }
    args.push('-i', inputPath, '-vn', '-sn', '-dn', '-t', durationSeconds.toFixed(2));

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
    const seconds = Math.max(1, Math.min(MAX_STICKER_DURATION_SECONDS, Math.round(oggProbe.duration || 1)));
    const waveform = await computeWaveformFromOggFile(outputPath);

    return { oggBuffer, seconds, waveform };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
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
  const { mediaKey, encFilePath, fileEncSha256, fileSha256, fileLength } = await encryptedStream(
    oggBuffer,
    'audio',
    {}
  );

  try {
    const [{ iv, macKey }, encBytes] = await Promise.all([
      getMediaKeys(mediaKey, 'audio'),
      readFile(encFilePath),
    ]);

    if (!iv || !macKey) {
      throw new Error('Failed to derive audio encryption keys.');
    }

    const streamingSidecar = makeStreamingSidecar(Buffer.from(iv), Buffer.from(macKey), encBytes);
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
      fileLength,
      seconds,
      ptt: true,
      mediaKey,
      mediaKeyTimestamp: unixTimestampSeconds(),
      streamingSidecar,
      ...(waveform ? { waveform } : {}),
    };
  } finally {
    await unlink(encFilePath).catch(() => {});
  }
}

/**
 * Uploads both WebP sticker and OGG/Opus audio payloads and relays a native WhatsApp
 * Sound Sticker (top-level field 134 audioStickerMessage wrapping stickerMessage + audioMessage).
 */
export async function sendSoundSticker(
  socket: WASocket,
  jid: string,
  params: SendSoundStickerParams
): Promise<proto.WebMessageInfo> {
  ensureSoundStickerProtoPatch();

  const [stickerPrepared, audioMessage] = await Promise.all([
    prepareWAMessageMedia({ sticker: params.stickerWebp }, { upload: socket.waUploadToServer }),
    uploadAudioForSticker(socket, params.audioOgg, params.seconds, params.waveform),
  ]);

  if (!stickerPrepared.stickerMessage) {
    throw new Error('Failed to upload sticker WebP payload.');
  }

  const userJid = socket.user?.id ? jidNormalizedUser(socket.user.id) : jid;
  const contextInfo = buildQuotedContextInfo(jid, params.quoted, userJid);

  const stickerPayload: SoundStickerMessageContent = {
    ...stickerPrepared.stickerMessage,
    mimetype: 'image/webp',
    width: 512,
    height: 512,
    isAnimated: params.isAnimated,
    ...(contextInfo ? { contextInfo } : {}),
    audioMessage,
  };

  const compositeMessage = proto.Message.fromObject({
    audioStickerMessage: {
      message: {
        stickerMessage: stickerPayload,
      },
    },
  } as Record<string, any>);

  const waMsg = generateWAMessageFromContent(jid, compositeMessage, { userJid });
  await socket.relayMessage(jid, waMsg.message!, {
    messageId: waMsg.key.id!,
    additionalAttributes: { mediatype: 'sticker' },
  });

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
    await sendSoundSticker(socket, jid, {
      stickerWebp: params.webpBuffer,
      audioOgg: params.audioBuffer,
      seconds: params.audioSeconds || info.seconds,
      waveform: info.waveform,
      isAnimated: Boolean(params.isAnimated),
      quoted: params.quoted,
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
