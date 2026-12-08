import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import config from '../config';
import { checkDatabaseHealth, type DatabaseHealth } from '../database';
import { getGoogleDriveHealth } from './gdrive-storage';
import { isPackWebsiteSyncConfigured } from './pack-website-sync';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 3000;

export interface HealthItem {
  label: string;
  ok: boolean;
  level: 'ok' | 'warn' | 'fail' | 'info';
  detail: string;
}

export interface RuntimeHealthReport {
  checkedInMs: number;
  database: DatabaseHealth;
  items: HealthItem[];
}

function resolveBinaryCandidates(name: string, envPath?: string): string[] {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const configured = envPath?.trim();
  const candidates = [
    configured ? (path.isAbsolute(configured) || configured.includes('/') || configured.includes('\\') ? path.resolve(process.cwd(), configured) : configured) : '',
    path.join(process.cwd(), '.local', 'bin', exe),
    path.join(process.cwd(), 'bin', exe),
    ...(process.platform !== 'win32' ? [`/home/container/.local/bin/${exe}`, `/home/container/bin/${exe}`] : []),
    exe,
  ].filter(Boolean);
  return [...new Set(candidates)];
}

async function probeCommand(name: string, args: string[], envPath?: string): Promise<{ ok: boolean; path?: string }> {
  for (const candidate of resolveBinaryCandidates(name, envPath)) {
    if (path.isAbsolute(candidate)) {
      try {
        accessSync(candidate, constants.F_OK);
      } catch {
        continue;
      }
    }
    try {
      await execFileAsync(candidate, args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true });
      return { ok: true, path: path.basename(candidate) };
    } catch {
      // Try next candidate
    }
  }
  return { ok: false };
}

async function probeHttpStatus(url: string, headers: Record<string, string> = {}): Promise<{ reachable: boolean; status?: number; error?: string }> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return { reachable: true, status: res.status };
  } catch (err) {
    return { reachable: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function probeTcpPort(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function checkAiHealth(): Promise<HealthItem> {
  const base = config.AI_API_BASE_URL?.trim();
  if (!base && config.OPENROUTER_API_KEY?.trim()) {
    return { label: '🤖 AI Service', ok: true, level: 'ok', detail: `OpenRouter (${config.OPENROUTER_MODEL})` };
  }
  if (!base) {
    return { label: '🤖 AI Service', ok: false, level: 'warn', detail: 'Not configured' };
  }
  if (base.toLowerCase() === 'puter') {
    const hasToken = Boolean(config.PUTER_AUTH_TOKEN?.trim());
    return {
      label: '🤖 AI Service',
      ok: hasToken,
      level: hasToken ? 'ok' : 'warn',
      detail: hasToken ? `Puter (${config.PUTER_CHAT_MODEL || 'default'})` : 'Puter selected (token missing)',
    };
  }

  const probe = await probeHttpStatus(`${base.replace(/\/+$/, '')}/models`, config.AI_API_KEY?.trim() ? { authorization: `Bearer ${config.AI_API_KEY.trim()}` } : {});
  let extraWarn = '';
  const imageBase = config.AI_IMAGE_API_BASE_URL?.trim();
  if (imageBase && imageBase.toLowerCase() !== 'puter' && imageBase !== base) {
    const imgProbe = await probeHttpStatus(imageBase);
    if (!imgProbe.reachable) {
      extraWarn = '; Image/TTS host unreachable';
    }
  }

  if (!probe.reachable) {
    return { label: '🤖 AI Service', ok: false, level: 'fail', detail: 'Chat host unreachable' };
  }
  if (probe.status === 401 || probe.status === 403) {
    return { label: '🤖 AI Service', ok: false, level: 'fail', detail: `Auth failed (HTTP ${probe.status})` };
  }
  return {
    label: '🤖 AI Service',
    ok: true,
    level: extraWarn ? 'warn' : 'ok',
    detail: `Online (${config.AI_MODEL || 'default'}${extraWarn})`,
  };
}

async function checkPackWebsiteHealth(): Promise<HealthItem> {
  const apiBase = config.WEBSITE_PACK_API_BASE_URL?.trim().replace(/\/+$/, '');
  const publicUrl = (config.PUBLIC_PACK_WEBSITE_URL || config.PACK_WEBSITE_URL)?.trim();
  if (!apiBase && !publicUrl) {
    return { label: '📦 Pack Website', ok: false, level: 'info', detail: 'Local packs only' };
  }
  if (!isPackWebsiteSyncConfigured()) {
    return { label: '📦 Pack Website', ok: false, level: 'warn', detail: 'Sync token missing' };
  }
  const probe = await probeHttpStatus(`${apiBase}/packs`);
  if (!probe.reachable) {
    return { label: '📦 Pack Website', ok: false, level: 'fail', detail: 'API unreachable' };
  }
  return {
    label: '📦 Pack Website',
    ok: probe.status === 200,
    level: probe.status === 200 ? 'ok' : 'warn',
    detail: probe.status === 200 ? 'Sync Connected' : `HTTP ${probe.status}`,
  };
}

async function checkRecoveryStorageHealth(): Promise<HealthItem> {
  if (!config.DELETED_MESSAGE_RECOVERY_ENABLED) {
    return { label: '🗑️ Recovery Storage', ok: true, level: 'info', detail: 'Disabled' };
  }

  if (config.DELETED_MESSAGE_MEDIA_STORAGE === 'gdrive') {
    const health = await getGoogleDriveHealth(true);
    if (!health.configured) {
      return {
        label: '🗑️ Recovery Storage',
        ok: false,
        level: 'fail',
        detail: health.hasClientConfig
          ? 'Google Drive refresh token missing (connect in Dashboard Vault or run npm run gdrive:auth)'
          : 'Google Drive credentials incomplete',
      };
    }
    if (health.error) {
      return {
        label: '🗑️ Recovery Storage',
        ok: false,
        level: 'fail',
        detail: health.error,
      };
    }
    const formatGb = (b?: number) => (Number.isFinite(Number(b)) ? `${(Number(b) / 1024 ** 3).toFixed(1)} GB` : '?');
    const quota = health.quotaLimitBytes
      ? `, ${formatGb(health.quotaUsedBytes)} / ${formatGb(health.quotaLimitBytes)}`
      : '';
    const who = health.email ? `${health.email}${quota}` : `folder ${health.folderId || health.folderPath}`;
    return {
      label: '🗑️ Recovery Storage',
      ok: true,
      level: 'ok',
      detail: `${config.GOOGLE_DRIVE_LOCAL_CACHE ? 'Local + ' : ''}Google Drive (${who})`,
    };
  }

  const megaConfigured = config.DELETED_MESSAGE_MEDIA_STORAGE === 'mega';
  const megaCredsOk = Boolean(config.MEGA_EMAIL?.trim() && config.MEGA_PASSWORD?.trim());
  return {
    label: '🗑️ Recovery Storage',
    ok: !megaConfigured || megaCredsOk,
    level: megaConfigured ? (megaCredsOk ? 'ok' : 'fail') : 'ok',
    detail: megaConfigured
      ? (megaCredsOk ? 'Local + MEGA configured' : 'MEGA credentials incomplete')
      : 'Local disk cache',
  };
}

export async function collectRuntimeHealth(): Promise<RuntimeHealthReport> {
  const startedAt = Date.now();
  const [database, ffmpeg, ffprobe, ytdlp, aiItem, packItem, storageItem, redisOk] = await Promise.all([
    checkDatabaseHealth(),
    probeCommand('ffmpeg', ['-version'], process.env.FFMPEG_PATH),
    probeCommand('ffprobe', ['-version'], process.env.FFPROBE_PATH),
    probeCommand('yt-dlp', ['--version'], process.env.YT_DLP_PATH),
    checkAiHealth(),
    checkPackWebsiteHealth(),
    checkRecoveryStorageHealth(),
    probeTcpPort(config.REDIS_HOST || 'localhost', config.REDIS_PORT || 6379),
  ]);

  const dbItem: HealthItem = !database.configured
    ? { label: '🗄️ PostgreSQL', ok: false, level: 'info', detail: 'Not configured (JSON storage)' }
    : database.connected
      ? {
          label: '🗄️ PostgreSQL',
          ok: true,
          level: 'ok',
          detail: `Connected (${database.latencyMs ?? 0}ms, ${database.tableCount ?? 0} tables)`,
        }
      : { label: '🗄️ PostgreSQL', ok: false, level: 'fail', detail: database.error || 'Connection failed' };

  const mediaReady = ffmpeg.ok && ffprobe.ok && ytdlp.ok;
  const missingMedia = [!ffmpeg.ok && 'ffmpeg', !ffprobe.ok && 'ffprobe', !ytdlp.ok && 'yt-dlp'].filter(Boolean);
  const activeFallbacks = [
    config.COBALT_FALLBACK_ENABLED ? 'Cobalt' : null,
    config.YT_FALLBACK_ENABLED ? 'Piped/Invidious' : null,
  ].filter(Boolean);
  const mediaItem: HealthItem = {
    label: '🎵 Media & Tools',
    ok: mediaReady,
    level: mediaReady ? 'ok' : ytdlp.ok || ffmpeg.ok ? 'warn' : 'fail',
    detail: mediaReady
      ? `ffmpeg + ffprobe + yt-dlp ready${activeFallbacks.length > 0 ? ` (+${activeFallbacks.join('/')})` : ''}`
      : `Missing: ${missingMedia.join(', ')}`,
  };

  const redisItem: HealthItem = {
    label: '📬 Redis Queue',
    ok: redisOk,
    level: redisOk ? 'ok' : 'info',
    detail: redisOk ? `Connected (${config.REDIS_HOST}:${config.REDIS_PORT})` : 'Offline (optional dashboard queue)',
  };

  return {
    checkedInMs: Date.now() - startedAt,
    database,
    items: [dbItem, aiItem, mediaItem, storageItem, packItem, redisItem],
  };
}

export function healthBadge(level: HealthItem['level']): string {
  switch (level) {
    case 'ok':
      return '🟢';
    case 'warn':
      return '🟡';
    case 'fail':
      return '🔴';
    default:
      return '⚪';
  }
}
