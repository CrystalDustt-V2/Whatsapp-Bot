import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import config from '../config';
import logger from '../core/logger';
import type { DownloadedAudio, DownloadedMediaInfo, DownloadedVideo, YtDlpSearchResult } from './tiktok-downloader';

const execFileAsync = promisify(execFile);
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 900;
const MAX_AUDIO_SECONDS = 1800;
const DISCOVERY_TTL_MS = 30 * 60 * 1000;

const INVIDIOUS_DIRECTORY_URL = 'https://api.invidious.io/instances.json';
const PIPED_DIRECTORY_URL = 'https://raw.githubusercontent.com/TeamPiped/documentation/main/content/docs/public-instances/index.md';

let invidiousCache: { expiresAt: number; urls: string[] } = { expiresAt: 0, urls: [] };
let pipedCache: { expiresAt: number; urls: string[] } = { expiresAt: 0, urls: [] };

type StreamResult = (DownloadedVideo | DownloadedAudio) & { info?: DownloadedMediaInfo };

export function extractYouTubeVideoId(input: string): string | null {
  try {
    const parsed = new URL(input.trim());
    const host = parsed.hostname.toLowerCase();
    const isYtHost =
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com');
    if (!isYtHost) return null;

    let candidate = '';
    if (host === 'youtu.be') {
      candidate = parsed.pathname.split('/').filter(Boolean)[0] || '';
    } else if (parsed.searchParams.get('v')) {
      candidate = parsed.searchParams.get('v') || '';
    } else {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) {
        candidate = parts[1] || '';
      }
    }

    return /^[a-zA-Z0-9_-]{11}$/.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function isYouTubeUrl(input: string): boolean {
  return extractYouTubeVideoId(input) !== null;
}

function splitInstances(raw?: string): string[] {
  return (raw || '')
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter((u) => /^https?:\/\//i.test(u));
}

function timeoutMs(): number {
  return Math.max(5000, config.YT_FALLBACK_TIMEOUT_MS || 25000);
}

async function ffmpegBinary(): Promise<string> {
  const candidates = [
    process.env.FFMPEG_PATH?.trim(),
    path.join(process.cwd(), '.local', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
    path.join(process.cwd(), 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
    ...(process.platform !== 'win32' ? ['/home/container/.local/bin/ffmpeg', '/home/container/bin/ffmpeg'] : []),
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try next
    }
  }
  return 'ffmpeg';
}

async function fetchBoundedBuffer(url: string, maxBytes: number, ms = timeoutMs()): Promise<{ buffer: Buffer; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Stream timed out after ${ms}ms`)), ms);
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const declaredLen = Number(response.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      throw new Error(`Stream exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)}MB limit`);
    }

    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
    if (!response.body) {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > maxBytes) throw new Error('Downloaded stream exceeds size limit');
      return { buffer: buf, contentType };
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Downloaded stream exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)}MB limit`);
      }
      chunks.push(chunk);
    }

    return { buffer: Buffer.concat(chunks, total), contentType };
  } finally {
    clearTimeout(timer);
  }
}

async function extractAudioWithFfmpeg(videoBuffer: Buffer, maxAudioBytes: number): Promise<{ buffer: Buffer; mimetype: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'yt-audio-ext-'));
  const inputPath = path.join(dir, 'input.mp4');
  const m4aOut = path.join(dir, 'output.m4a');
  const mp3Out = path.join(dir, 'output.mp3');
  try {
    await writeFile(inputPath, videoBuffer);
    const bin = await ffmpegBinary();
    try {
      await execFileAsync(bin, ['-y', '-i', inputPath, '-vn', '-c:a', 'copy', m4aOut], { windowsHide: true });
      const buffer = await readFile(m4aOut);
      if (buffer.byteLength > 0 && buffer.byteLength <= maxAudioBytes) {
        return { buffer, mimetype: 'audio/mp4' };
      }
    } catch {
      // Fallback to MP3 transcode when stream codec is not AAC-in-M4A compatible.
    }

    await execFileAsync(bin, ['-y', '-i', inputPath, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', mp3Out], { windowsHide: true });
    const buffer = await readFile(mp3Out);
    if (buffer.byteLength > maxAudioBytes) {
      throw new Error('Extracted audio exceeds maximum allowed size');
    }
    return { buffer, mimetype: 'audio/mpeg' };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function muxVideoAudioWithFfmpeg(videoBuffer: Buffer, audioBuffer: Buffer, maxVideoBytes: number): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), 'yt-mux-'));
  const videoPath = path.join(dir, 'video.bin');
  const audioPath = path.join(dir, 'audio.bin');
  const outputPath = path.join(dir, 'output.mp4');
  try {
    await Promise.all([writeFile(videoPath, videoBuffer), writeFile(audioPath, audioBuffer)]);
    const bin = await ffmpegBinary();
    try {
      await execFileAsync(bin, ['-y', '-i', videoPath, '-i', audioPath, '-c', 'copy', '-movflags', '+faststart', outputPath], { windowsHide: true });
    } catch {
      await execFileAsync(bin, ['-y', '-i', videoPath, '-i', audioPath, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outputPath], { windowsHide: true });
    }
    const output = await readFile(outputPath);
    if (output.byteLength > maxVideoBytes) {
      throw new Error('Muxed video exceeds maximum allowed size');
    }
    return output;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function formatDurationSeconds(seconds?: number): string | undefined {
  if (!Number.isFinite(seconds) || !seconds || seconds <= 0) return undefined;
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export async function getInvidiousInstances(): Promise<string[]> {
  const configured = splitInstances(config.INVIDIOUS_INSTANCES);
  if (Date.now() > invidiousCache.expiresAt) {
    try {
      const res = await fetch(INVIDIOUS_DIRECTORY_URL, { signal: AbortSignal.timeout(7000) });
      if (res.ok) {
        const list = (await res.json()) as Array<[string, any]>;
        const discovered = list
          .filter(([, meta]) => meta?.type === 'https' && meta?.api === true && meta?.monitor?.down === false)
          .map(([host, meta]) => String(meta?.uri || `https://${host}`).replace(/\/+$/, ''));
        invidiousCache = {
          expiresAt: Date.now() + DISCOVERY_TTL_MS,
          urls: [...new Set(discovered)],
        };
      }
    } catch {
      // Keep prior cache or configured instances if directory is temporarily unreachable.
      invidiousCache.expiresAt = Date.now() + 60_000;
    }
  }
  return [...new Set([...configured, ...invidiousCache.urls])];
}

export async function getPipedInstances(): Promise<string[]> {
  const configured = splitInstances(config.PIPED_INSTANCES);
  if (Date.now() > pipedCache.expiresAt) {
    try {
      const res = await fetch(PIPED_DIRECTORY_URL, { signal: AbortSignal.timeout(7000) });
      if (res.ok) {
        const md = await res.text();
        const discovered = [...md.matchAll(/https:\/\/[a-zA-Z0-9.-]+/g)]
          .map((m) => m[0].replace(/\/+$/, ''))
          .filter((u) => u.includes('piped') || u.includes('api.'));
        pipedCache = {
          expiresAt: Date.now() + DISCOVERY_TTL_MS,
          urls: [...new Set(discovered)].slice(0, 12),
        };
      }
    } catch {
      pipedCache.expiresAt = Date.now() + 60_000;
    }
  }
  return [...new Set([...configured, ...pipedCache.urls])];
}

function heightFromLabel(label?: string): number {
  const match = String(label || '').match(/(\d{3,4})p/i);
  return match ? Number(match[1]) : 0;
}

export async function searchInvidious(query: string, limit = 5): Promise<YtDlpSearchResult[]> {
  for (const instance of await getInvidiousInstances()) {
    try {
      const url = `${instance}/api/v1/search?q=${encodeURIComponent(query)}&type=video`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const items = (await res.json()) as Array<Record<string, any>>;
      if (!Array.isArray(items) || items.length === 0) continue;

      return items
        .filter((item) => item?.videoId)
        .slice(0, limit)
        .map((item) => ({
          id: String(item.videoId),
          title: typeof item.title === 'string' ? item.title : undefined,
          uploader: typeof item.author === 'string' ? item.author : undefined,
          duration: formatDurationSeconds(Number(item.lengthSeconds)),
          durationSeconds: typeof item.lengthSeconds === 'number' ? item.lengthSeconds : undefined,
          webpageUrl: `https://www.youtube.com/watch?v=${item.videoId}`,
          extractor: 'invidious',
          url: `https://www.youtube.com/watch?v=${item.videoId}`,
        }));
    } catch {
      // Try next instance
    }
  }
  return [];
}

export async function searchPiped(query: string, limit = 5): Promise<YtDlpSearchResult[]> {
  for (const instance of (await getPipedInstances()).slice(0, 6)) {
    try {
      const url = `${instance}/search?q=${encodeURIComponent(query)}&filter=videos`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const data = (await res.json()) as { items?: Array<Record<string, any>> };
      const items = (data?.items || []).filter((item) => typeof item?.url === 'string' && item.url.includes('/watch?v='));
      if (items.length === 0) continue;

      return items.slice(0, limit).map((item) => {
        const webpageUrl = `https://www.youtube.com${item.url}`;
        const videoId = extractYouTubeVideoId(webpageUrl) || undefined;
        return {
          id: videoId,
          title: typeof item.title === 'string' ? item.title : undefined,
          uploader: typeof item.uploaderName === 'string' ? item.uploaderName : undefined,
          duration: formatDurationSeconds(Number(item.duration)),
          durationSeconds: typeof item.duration === 'number' ? item.duration : undefined,
          webpageUrl,
          extractor: 'piped',
          url: webpageUrl,
        };
      });
    } catch {
      // Try next instance
    }
  }
  return [];
}

export function getYouTubeFallbackOrder(): string[] {
  const raw: unknown = config.YT_FALLBACK_ORDER;
  const items = Array.isArray(raw)
    ? raw.map((item) => String(item))
    : String(raw || 'cobalt,piped,invidious').split(',');
  const order = items.map((item) => item.trim().toLowerCase()).filter(Boolean);
  return order.length > 0 ? order : ['cobalt', 'piped', 'invidious'];
}

export async function searchYouTubeFallback(query: string, limit = 5): Promise<YtDlpSearchResult[]> {
  if (!config.YT_FALLBACK_ENABLED) return [];
  const configured = getYouTubeFallbackOrder().filter((s) => s === 'piped' || s === 'invidious');
  const order = Array.from(new Set<string>([...configured, 'piped', 'invidious']));

  for (const backend of order) {
    const results = backend === 'invidious'
      ? await searchInvidious(query, limit)
      : await searchPiped(query, limit);
    if (results.length > 0) return results;
  }
  return [];
}

export async function downloadInvidiousMedia(url: string, mode: 'audio' | 'video'): Promise<StreamResult | null> {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) return null;

  for (const instance of await getInvidiousInstances()) {
    try {
      const res = await fetch(`${instance}/api/v1/videos/${videoId}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) continue;
      const data = (await res.json()) as Record<string, any>;
      if (!data || data.error) continue;

      const durationSec = Number(data.lengthSeconds || 0);
      if (mode === 'video' && durationSec > MAX_VIDEO_SECONDS) {
        throw new Error('Media duration exceeds the allowable limit (Max 15m video / 30m audio).');
      }
      if (mode === 'audio' && durationSec > MAX_AUDIO_SECONDS) {
        throw new Error('Media duration exceeds the allowable limit (Max 15m video / 30m audio).');
      }

      const info: DownloadedMediaInfo = {
        title: typeof data.title === 'string' ? data.title : undefined,
        uploader: typeof data.author === 'string' ? data.author : undefined,
        duration: formatDurationSeconds(durationSec),
        webpageUrl: `https://www.youtube.com/watch?v=${videoId}`,
        extractor: 'invidious',
      };

      const adaptive = (Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : []) as Array<Record<string, any>>;
      const muxed = (Array.isArray(data.formatStreams) ? data.formatStreams : []) as Array<Record<string, any>>;

      if (mode === 'audio') {
        const audioFormats = adaptive
          .filter((f) => typeof f?.url === 'string' && String(f.type || '').startsWith('audio/'))
          .filter((f) => !Number(f.clen) || Number(f.clen) <= MAX_AUDIO_BYTES)
          .sort((a, b) => {
            const aM4a = String(a.type || '').includes('audio/mp4') ? 1 : 0;
            const bM4a = String(b.type || '').includes('audio/mp4') ? 1 : 0;
            if (aM4a !== bM4a) return bM4a - aM4a;
            return Number(b.bitrate || 0) - Number(a.bitrate || 0);
          });

        for (const fmt of audioFormats.slice(0, 3)) {
          try {
            const mediaUrl = new URL(String(fmt.url), instance).toString();
            const fetched = await fetchBoundedBuffer(mediaUrl, MAX_AUDIO_BYTES);
            const mimetype = String(fmt.type || '').split(';')[0] || fetched.contentType || 'audio/mp4';
            return { buffer: fetched.buffer, mimetype, info };
          } catch {
            // Try next format
          }
        }

        const muxedFallback = muxed.find((f) => typeof f?.url === 'string');
        if (muxedFallback) {
          const mediaUrl = new URL(String(muxedFallback.url), instance).toString();
          const fetched = await fetchBoundedBuffer(mediaUrl, MAX_VIDEO_BYTES);
          const extracted = await extractAudioWithFfmpeg(fetched.buffer, MAX_AUDIO_BYTES);
          return { ...extracted, info };
        }
        continue;
      }

      // Video mode: prefer <=720p muxed MP4
      const muxedVideos = muxed
        .filter((f) => typeof f?.url === 'string' && String(f.type || '').includes('video/mp4'))
        .sort((a, b) => {
          const ah = heightFromLabel(a.qualityLabel || a.resolution);
          const bh = heightFromLabel(b.qualityLabel || b.resolution);
          return (bh <= 720 ? bh : 0) - (ah <= 720 ? ah : 0);
        });

      for (const fmt of muxedVideos.slice(0, 2)) {
        try {
          const mediaUrl = new URL(String(fmt.url), instance).toString();
          const fetched = await fetchBoundedBuffer(mediaUrl, MAX_VIDEO_BYTES);
          return { buffer: fetched.buffer, mimetype: 'video/mp4', info };
        } catch {
          // Try adaptive mux
        }
      }

      const videoOnly = adaptive
        .filter((f) => typeof f?.url === 'string' && String(f.type || '').includes('video/mp4'))
        .filter((f) => {
          const h = heightFromLabel(f.qualityLabel || f.resolution);
          return h > 0 && h <= 720;
        })
        .filter((f) => !Number(f.clen) || Number(f.clen) <= 38 * 1024 * 1024)
        .sort((a, b) => heightFromLabel(b.qualityLabel || b.resolution) - heightFromLabel(a.qualityLabel || a.resolution));

      const bestAudio = adaptive
        .filter((f) => typeof f?.url === 'string' && String(f.type || '').includes('audio/mp4'))
        .filter((f) => !Number(f.clen) || Number(f.clen) <= 15 * 1024 * 1024)
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0];

      if (videoOnly[0] && bestAudio) {
        try {
          const [vBuf, aBuf] = await Promise.all([
            fetchBoundedBuffer(new URL(String(videoOnly[0].url), instance).toString(), 38 * 1024 * 1024),
            fetchBoundedBuffer(new URL(String(bestAudio.url), instance).toString(), 15 * 1024 * 1024),
          ]);
          const mp4 = await muxVideoAudioWithFfmpeg(vBuf.buffer, aBuf.buffer, MAX_VIDEO_BYTES);
          return { buffer: mp4, mimetype: 'video/mp4', info };
        } catch {
          // Try next instance
        }
      }
    } catch (err: any) {
      if (err?.message?.includes('duration exceeds')) throw err;
      logger.debug({ instance, error: err?.message }, 'Invidious download attempt failed');
    }
  }
  return null;
}

export async function downloadPipedMedia(url: string, mode: 'audio' | 'video'): Promise<StreamResult | null> {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) return null;

  for (const instance of (await getPipedInstances()).slice(0, 6)) {
    try {
      const res = await fetch(`${instance}/streams/${videoId}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) continue;
      const data = (await res.json()) as Record<string, any>;
      if (!data || data.error) continue;

      const durationSec = Number(data.duration || 0);
      if (mode === 'video' && durationSec > MAX_VIDEO_SECONDS) {
        throw new Error('Media duration exceeds the allowable limit (Max 15m video / 30m audio).');
      }
      if (mode === 'audio' && durationSec > MAX_AUDIO_SECONDS) {
        throw new Error('Media duration exceeds the allowable limit (Max 15m video / 30m audio).');
      }

      const info: DownloadedMediaInfo = {
        title: typeof data.title === 'string' ? data.title : undefined,
        uploader: typeof data.uploader === 'string' ? data.uploader : undefined,
        duration: formatDurationSeconds(durationSec),
        webpageUrl: `https://www.youtube.com/watch?v=${videoId}`,
        extractor: 'piped',
      };

      const audioStreams = (Array.isArray(data.audioStreams) ? data.audioStreams : []) as Array<Record<string, any>>;
      const videoStreams = ((Array.isArray(data.videoStreams) ? data.videoStreams : []) as Array<Record<string, any>>)
        .filter((v) => v?.url && v.quality !== 'LBRY' && v.format !== 'LBRY' && v.format !== 'HLS' && !String(v.mimeType || '').includes('mpegurl'));

      if (mode === 'audio') {
        const usableAudio = audioStreams
          .filter((a) => typeof a?.url === 'string' && (!Number(a.contentLength) || Number(a.contentLength) <= MAX_AUDIO_BYTES))
          .sort((a, b) => {
            const aM4a = String(a.mimeType || '').includes('mp4') ? 1 : 0;
            const bM4a = String(b.mimeType || '').includes('mp4') ? 1 : 0;
            if (aM4a !== bM4a) return bM4a - aM4a;
            return Number(b.bitrate || 0) - Number(a.bitrate || 0);
          });

        for (const stream of usableAudio.slice(0, 3)) {
          try {
            const fetched = await fetchBoundedBuffer(String(stream.url), MAX_AUDIO_BYTES);
            const mimetype = String(stream.mimeType || '').split(';')[0] || fetched.contentType || 'audio/mp4';
            return { buffer: fetched.buffer, mimetype, info };
          } catch {
            // Try next audio stream
          }
        }

        const muxedMp4 = videoStreams.find((v) => v.videoOnly === false && (v.format === 'MPEG_4' || String(v.mimeType || '').includes('mp4')));
        if (muxedMp4) {
          try {
            const fetched = await fetchBoundedBuffer(String(muxedMp4.url), MAX_VIDEO_BYTES);
            const extracted = await extractAudioWithFfmpeg(fetched.buffer, MAX_AUDIO_BYTES);
            return { ...extracted, info };
          } catch {
            // Try next instance
          }
        }
        continue;
      }

      const muxedVideos = videoStreams
        .filter((v) => v.videoOnly === false && (v.format === 'MPEG_4' || String(v.mimeType || '').includes('mp4')))
        .sort((a, b) => {
          const ah = heightFromLabel(a.quality);
          const bh = heightFromLabel(b.quality);
          return (bh <= 720 ? bh : 0) - (ah <= 720 ? ah : 0);
        });

      for (const stream of muxedVideos.slice(0, 2)) {
        try {
          const fetched = await fetchBoundedBuffer(String(stream.url), MAX_VIDEO_BYTES);
          return { buffer: fetched.buffer, mimetype: 'video/mp4', info };
        } catch {
          // Try adaptive mux
        }
      }

      const videoOnly = videoStreams
        .filter((v) => v.videoOnly === true && String(v.mimeType || '').includes('mp4'))
        .filter((v) => {
          const h = heightFromLabel(v.quality);
          return h > 0 && h <= 720;
        })
        .sort((a, b) => heightFromLabel(b.quality) - heightFromLabel(a.quality));

      const bestAudio = audioStreams
        .filter((a) => String(a.mimeType || '').includes('mp4'))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0];

      if (videoOnly[0] && bestAudio) {
        try {
          const [vBuf, aBuf] = await Promise.all([
            fetchBoundedBuffer(String(videoOnly[0].url), 38 * 1024 * 1024),
            fetchBoundedBuffer(String(bestAudio.url), 15 * 1024 * 1024),
          ]);
          const mp4 = await muxVideoAudioWithFfmpeg(vBuf.buffer, aBuf.buffer, MAX_VIDEO_BYTES);
          return { buffer: mp4, mimetype: 'video/mp4', info };
        } catch {
          // Try next instance
        }
      }
    } catch (err: any) {
      if (err?.message?.includes('duration exceeds')) throw err;
      logger.debug({ instance, error: err?.message }, 'Piped download attempt failed');
    }
  }
  return null;
}
