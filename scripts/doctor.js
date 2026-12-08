#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { loadDotEnv } = require('./env-loader');
const { findWorkingBinary, resolveConfiguredPath } = require('./media-binaries');

const NETWORK_TIMEOUT_MS = 6000;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function redactDbUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname || ''}`;
  } catch {
    return '(invalid URL)';
  }
}

function maskEmail(email) {
  const parts = String(email || '').trim().split('@');
  if (parts.length !== 2) return '(invalid email)';
  const user = parts[0];
  return `${user.slice(0, Math.min(2, user.length))}***@${parts[1]}`;
}

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatGb(bytes) {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function dirStats(dirPath) {
  if (!existsSync(dirPath)) return { exists: false, files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const name of readdirSync(dirPath)) {
    const full = path.join(dirPath, name);
    try {
      const info = statSync(full);
      if (info.isFile()) {
        files += 1;
        bytes += info.size;
      }
    } catch {
      // Skip unreadable entries.
    }
  }
  return { exists: true, files, bytes };
}

function testDirWritable(dirPath) {
  try {
    mkdirSync(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.doctor-write-test-${process.pid}`);
    writeFileSync(probe, 'ok');
    unlinkSync(probe);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function checkRuntimeAndStorage(root) {
  const results = [];
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  const entry = process.env.BOT_ENTRY || 'dist/index.js';
  const entryAbs = path.isAbsolute(entry) ? entry : path.join(root, entry);

  results.push({
    category: 'Server',
    name: 'Node & Entry',
    status: existsSync(entryAbs) ? 'ok' : 'warn',
    detail: `Node ${process.version} (${process.platform}/${process.arch}), PORT=${port}, entry=${entry}${existsSync(entryAbs) ? '' : ' (not built yet)'}`,
  });

  const sessionRel = process.env.SESSION_PATH || './sessions';
  const sessionAbs = path.isAbsolute(sessionRel) ? sessionRel : path.join(root, sessionRel);
  const sessionWrite = testDirWritable(sessionAbs);
  const credsPresent = existsSync(path.join(sessionAbs, 'creds.json'));
  const sessionStats = dirStats(sessionAbs);

  results.push({
    category: 'Storage',
    name: 'Session Store',
    status: sessionWrite.ok ? 'ok' : 'fail',
    detail: sessionWrite.ok
      ? `${sessionRel} writable (${credsPresent ? 'WhatsApp paired' : 'unpaired / awaiting QR'}, ${sessionStats.files} top-level files)`
      : `${sessionRel} not writable: ${sessionWrite.error}`,
  });

  const mediaRel = process.env.DELETED_MESSAGE_MEDIA_DIR?.trim() || 'deleted-media';
  const mediaAbs = path.isAbsolute(mediaRel) ? mediaRel : path.join(root, mediaRel);
  const mediaWrite = testDirWritable(mediaAbs);
  const mediaStats = dirStats(mediaAbs);
  const maxTotalMb = Number(process.env.DELETED_MESSAGE_MEDIA_MAX_TOTAL_MB || '1024');
  const storageMode = normalizeStorageMode(process.env.DELETED_MESSAGE_MEDIA_STORAGE);
  const skipDiskCapWarn = storageMode === 'gdrive' && process.env.GOOGLE_DRIVE_LOCAL_CACHE === 'false';
  const capWarn = !skipDiskCapWarn && Number.isFinite(maxTotalMb) && maxTotalMb > 5120
    ? `; note DELETED_MESSAGE_MEDIA_MAX_TOTAL_MB=${maxTotalMb} MB may exceed free panel disk`
    : '';

  results.push({
    category: 'Storage',
    name: 'Local Media Dir',
    status: mediaWrite.ok ? (capWarn ? 'warn' : 'ok') : 'fail',
    detail: mediaWrite.ok
      ? `${mediaRel} writable (${mediaStats.files} files, ${formatMb(mediaStats.bytes)})${capWarn}`
      : `${mediaRel} not writable: ${mediaWrite.error}`,
  });

  return results;
}

function checkMediaBinaries(root) {
  const results = [];

  const ffmpeg = findWorkingBinary(root, 'ffmpeg');
  if (!ffmpeg.ok) {
    results.push({ category: 'Dependencies', name: 'ffmpeg', status: 'fail', detail: 'Not found or not executable' });
  } else {
    const enc = spawnSync(ffmpeg.path, ['-hide_banner', '-encoders'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const encOut = `${enc.stdout || ''}\n${enc.stderr || ''}`;
    const hasWebp = encOut.includes('libwebp');
    const hasOpus = encOut.includes('libopus');
    const missingCodecs = [!hasWebp && 'libwebp', !hasOpus && 'libopus'].filter(Boolean);
    results.push({
      category: 'Dependencies',
      name: 'ffmpeg',
      status: missingCodecs.length === 0 ? 'ok' : 'warn',
      detail: `${ffmpeg.path} (${ffmpeg.versionLine})${missingCodecs.length ? ` — missing codecs: ${missingCodecs.join(', ')}` : ' [libwebp + libopus OK]'}`,
    });
  }

  const ffprobe = findWorkingBinary(root, 'ffprobe');
  results.push({
    category: 'Dependencies',
    name: 'ffprobe',
    status: ffprobe.ok ? 'ok' : 'fail',
    detail: ffprobe.ok ? `${ffprobe.path} (${ffprobe.versionLine})` : 'Not found or not executable',
  });

  const ytdlp = findWorkingBinary(root, 'yt-dlp');
  const jsRuntime = process.env.YT_DLP_JS_RUNTIME?.trim() || 'unset';
  const remoteComp = process.env.YT_DLP_REMOTE_COMPONENTS?.trim() || 'unset';
  results.push({
    category: 'Dependencies',
    name: 'yt-dlp',
    status: ytdlp.ok ? 'ok' : 'fail',
    detail: ytdlp.ok
      ? `${ytdlp.path} (${ytdlp.versionLine}; js-runtime=${jsRuntime}, ejs=${remoteComp})`
      : 'Not found or not executable',
  });

  const cookiesEnv = process.env.YT_DLP_COOKIES_PATH?.trim();
  if (!cookiesEnv) {
    results.push({ category: 'Dependencies', name: 'yt-dlp cookies', status: 'info', detail: 'YT_DLP_COOKIES_PATH unset (optional)' });
  } else {
    const cookiesAbs = resolveConfiguredPath(root, cookiesEnv);
    if (!cookiesAbs || !existsSync(cookiesAbs)) {
      results.push({ category: 'Dependencies', name: 'yt-dlp cookies', status: 'warn', detail: `Configured file missing: ${cookiesEnv} (falling back to cookieless mode)` });
    } else {
      const content = readFileSync(cookiesAbs, 'utf8');
      const cookieLines = content
        .split(/\r?\n/)
        .filter((line) => line.trim() && !line.trim().startsWith('#') && line.includes('\t')).length;
      results.push({
        category: 'Dependencies',
        name: 'yt-dlp cookies',
        status: cookieLines > 0 ? 'ok' : 'warn',
        detail: cookieLines > 0 ? `${cookiesEnv} (${cookieLines} cookie entries)` : `${cookiesEnv} exists but has no Netscape cookie rows`,
      });
    }
  }

  return results;
}

async function checkDatabase(root) {
  const rawUrl = process.env.DATABASE_URL?.trim();
  const prismaClientExists =
    existsSync(path.join(root, 'src', 'generated', 'prisma', 'client.ts')) ||
    existsSync(path.join(root, 'src', 'generated', 'prisma', 'client.js'));

  if (!rawUrl) {
    return {
      category: 'Database',
      name: 'PostgreSQL / Prisma',
      status: 'info',
      detail: `DATABASE_URL not set; active commands store data in SESSION_PATH JSON files${prismaClientExists ? ' (Prisma client generated)' : ''}`,
    };
  }

  let Pool;
  try {
    ({ Pool } = require('pg'));
  } catch {
    return { category: 'Database', name: 'PostgreSQL / Prisma', status: 'warn', detail: 'pg package not installed yet (run npm ci)' };
  }

  const target = redactDbUrl(rawUrl);
  const pool = new Pool({ connectionString: rawUrl, connectionTimeoutMillis: NETWORK_TIMEOUT_MS, max: 1 });
  try {
    await withTimeout(pool.query('SELECT 1'), NETWORK_TIMEOUT_MS, 'PostgreSQL connect');
    const tables = await withTimeout(
      pool.query('SELECT tablename FROM pg_tables WHERE schemaname = current_schema()'),
      NETWORK_TIMEOUT_MS,
      'PostgreSQL table scan'
    );
    const tableNames = tables.rows.map((row) => row.tablename);
    if (tableNames.length === 0) {
      return {
        category: 'Database',
        name: 'PostgreSQL / Prisma',
        status: 'warn',
        detail: `Connected to ${target}, but 0 public tables found (run "npx prisma migrate deploy"). Falling back to local JSON until tables exist.`,
      };
    }
    return {
      category: 'Database',
      name: 'PostgreSQL / Prisma',
      status: 'ok',
      detail: `Connected to ${target} (${tableNames.length} public tables${prismaClientExists ? ', Prisma client & persistence ready' : ', Prisma client not generated yet'}).`,
    };
  } catch (err) {
    return {
      category: 'Database',
      name: 'PostgreSQL / Prisma',
      status: 'fail',
      detail: `Connection to ${target} failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    await pool.end().catch(() => {});
  }
}

async function checkRedis() {
  const host = process.env.REDIS_HOST?.trim() || 'localhost';
  const port = Number(process.env.REDIS_PORT || '6379');
  const isLocalDefault = host === 'localhost' || host === '127.0.0.1';

  let Redis;
  try {
    Redis = require('ioredis');
  } catch {
    return { category: 'Database', name: 'Redis (Queue)', status: 'warn', detail: 'ioredis package not installed yet' };
  }

  const client = new Redis({
    host,
    port,
    password: process.env.REDIS_PASSWORD || undefined,
    lazyConnect: true,
    connectTimeout: 4000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  client.on('error', () => {});

  try {
    await withTimeout(client.connect(), 4500, 'Redis connect');
    const pong = await withTimeout(client.ping(), 3000, 'Redis PING');
    return {
      category: 'Database',
      name: 'Redis (Queue)',
      status: 'ok',
      detail: `Connected to ${host}:${port} (PING=${pong})`,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      category: 'Database',
      name: 'Redis (Queue)',
      status: isLocalDefault ? 'warn' : 'fail',
      detail: isLocalDefault
        ? `No local Redis at ${host}:${port} (${reason}) — normal WhatsApp bot works fine; only OutboundQueue queued dashboard sends need external Redis`
        : `Failed connecting to ${host}:${port}: ${reason}`,
    };
  } finally {
    client.disconnect();
  }
}

function normalizeStorageMode(raw) {
  const v = String(raw || 'local').trim().toLowerCase();
  if (v === 'mega') return 'mega';
  if (['gdrive', 'google-drive', 'google_drive', 'google', 'drive'].includes(v)) return 'gdrive';
  return 'local';
}

async function checkGoogleDriveStorage(root) {
  const clientId = process.env.GOOGLE_DRIVE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  let refreshToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim();
  const sessionRel = process.env.SESSION_PATH?.trim() || 'sessions';
  const sessionAbs = path.isAbsolute(sessionRel) ? sessionRel : path.join(root, sessionRel);
  const oauthStore = path.join(sessionAbs, 'gdrive-oauth.json');

  if (!refreshToken && existsSync(oauthStore)) {
    try {
      const parsed = JSON.parse(readFileSync(oauthStore, 'utf8'));
      if (parsed?.refreshToken) refreshToken = String(parsed.refreshToken).trim();
    } catch {
      // Ignore unreadable cache file
    }
  }

  if (!clientId || !clientSecret || !refreshToken) {
    if (process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON?.trim()) {
      return {
        category: 'Storage',
        name: 'Google Drive',
        status: 'warn',
        detail: 'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON set (note: personal Google One storage requires OAuth2 user credentials)',
      };
    }
    const missing = [!clientId && 'GOOGLE_DRIVE_CLIENT_ID', !clientSecret && 'GOOGLE_DRIVE_CLIENT_SECRET', !refreshToken && 'GOOGLE_DRIVE_REFRESH_TOKEN'].filter(Boolean);
    return {
      category: 'Storage',
      name: 'Google Drive',
      status: 'fail',
      detail: `Missing ${missing.join(', ')} while storage=gdrive (run "npm run gdrive:auth" or connect in Dashboard Vault)`,
    };
  }

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const tokenBody = await tokenRes.text();
    if (!tokenRes.ok) {
      return { category: 'Storage', name: 'Google Drive', status: 'fail', detail: `OAuth token refresh failed (${tokenRes.status}): ${tokenBody.slice(0, 180)}` };
    }

    const tokenJson = JSON.parse(tokenBody);
    const aboutRes = await fetch(
      'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress),storageQuota(limit,usage)',
      { headers: { authorization: `Bearer ${tokenJson.access_token}` }, signal: AbortSignal.timeout(10_000) }
    );
    if (!aboutRes.ok) {
      return { category: 'Storage', name: 'Google Drive', status: 'fail', detail: `Drive about API HTTP ${aboutRes.status}` };
    }

    const about = await aboutRes.json();
    const email = about.user?.emailAddress ? maskEmail(about.user.emailAddress) : 'authorized user';
    const quota = about.storageQuota || {};
    const quotaStr = quota.limit ? `, ${formatGb(Number(quota.usage || 0))} / ${formatGb(Number(quota.limit))} used` : '';
    const folderLabel = process.env.GOOGLE_DRIVE_FOLDER_ID?.trim() || process.env.GOOGLE_DRIVE_FOLDER_PATH?.trim() || 'whatsapp-halfbot/deleted-media';

    return {
      category: 'Storage',
      name: 'Google Drive',
      status: 'ok',
      detail: `Connected as ${email} (folder "${folderLabel}"${quotaStr})`,
    };
  } catch (err) {
    return {
      category: 'Storage',
      name: 'Google Drive',
      status: 'fail',
      detail: `Google Drive check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function checkCloudStorage(root) {
  const mode = normalizeStorageMode(process.env.DELETED_MESSAGE_MEDIA_STORAGE);
  if (mode === 'gdrive') {
    return checkGoogleDriveStorage(root);
  }
  if (mode !== 'mega') {
    return { category: 'Storage', name: 'Cloud Media', status: 'info', detail: 'DELETED_MESSAGE_MEDIA_STORAGE=local (cloud upload disabled)' };
  }

  return checkMegaStorage();
}

async function checkMegaStorage() {
  const email = process.env.MEGA_EMAIL?.trim();
  const password = process.env.MEGA_PASSWORD?.trim();
  const folderPath = (process.env.MEGA_FOLDER_PATH || '').trim();
  if (!email || !password) {
    return { category: 'Storage', name: 'MEGA Cloud', status: 'fail', detail: 'MEGA_EMAIL or MEGA_PASSWORD missing while storage=mega' };
  }

  let mega;
  try {
    mega = require('megajs');
  } catch {
    return { category: 'Storage', name: 'MEGA Cloud', status: 'warn', detail: 'megajs package not installed yet' };
  }

  let storage;
  let loggedIn = false;
  try {
    storage = new mega.Storage({
      email,
      password,
      secondFactorCode: process.env.MEGA_2FA_CODE || undefined,
      keepalive: false,
      autoload: false,
    });
    storage.on('error', () => {});
    storage.ready.catch(() => {});
    await withTimeout(storage.ready, 15_000, 'MEGA login');
    loggedIn = true;
    await withTimeout(storage.reload(true), 12_000, 'MEGA file list');

    let folderState = 'root';
    if (folderPath) {
      let current = storage.root;
      let missingPart = null;
      for (const part of folderPath.split(/[\\/]/).map((s) => s.trim()).filter(Boolean)) {
        const next = current.children?.find((f) => f.directory && f.name === part);
        if (!next) {
          missingPart = part;
          break;
        }
        current = next;
      }
      folderState = missingPart
        ? `folder "${folderPath}" missing segment "${missingPart}" (auto-created on first upload)`
        : `folder "${folderPath}" found (${(current.children || []).length} items)`;
    }

    let quota = '';
    try {
      const info = await withTimeout(storage.getAccountInfo(), 4000, 'MEGA account info');
      if (info && typeof info.spaceUsed === 'number' && typeof info.spaceTotal === 'number') {
        quota = `, ${formatMb(info.spaceUsed)} / ${formatGb(info.spaceTotal)} used`;
      }
    } catch {
      // Account info is nice-to-have; login + folder listing already succeeded.
    }

    return {
      category: 'Storage',
      name: 'MEGA Cloud',
      status: 'ok',
      detail: `Logged in as ${maskEmail(email)} (${folderState}${quota})`,
    };
  } catch (err) {
    return {
      category: 'Storage',
      name: 'MEGA Cloud',
      status: 'fail',
      detail: `MEGA auth failed for ${maskEmail(email)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (loggedIn && storage && typeof storage.close === 'function') {
      await storage.close().catch(() => {});
    }
  }
}

async function checkHttpReachable(category, name, rawUrl, headers = {}) {
  try {
    const parsed = new URL(rawUrl);
    const res = await fetch(parsed.toString(), {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return { category, name, status: 'fail', detail: `${parsed.host} returned HTTP ${res.status} (check credentials)` };
    }
    return {
      category,
      name,
      status: res.ok ? 'ok' : 'warn',
      detail: `${parsed.host} reachable (HTTP ${res.status})`,
    };
  } catch (err) {
    return {
      category,
      name,
      status: 'warn',
      detail: `Request failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function checkIntegrations() {
  const checks = [];

  const aiBase = process.env.AI_API_BASE_URL?.trim();
  const aiKey = process.env.AI_API_KEY?.trim();
  if (!aiBase) {
    checks.push({ category: 'Integrations', name: 'AI Chat', status: 'info', detail: 'AI_API_BASE_URL unset' });
  } else if (aiBase.toLowerCase() === 'puter') {
    checks.push({
      category: 'Integrations',
      name: 'AI Chat',
      status: process.env.PUTER_AUTH_TOKEN?.trim() ? 'ok' : 'warn',
      detail: process.env.PUTER_AUTH_TOKEN?.trim() ? 'Puter mode configured (token set)' : 'Puter mode selected but PUTER_AUTH_TOKEN is blank',
    });
  } else {
    const modelsUrl = `${aiBase.replace(/\/+$/, '')}/models`;
    const headers = aiKey ? { authorization: `Bearer ${aiKey}` } : {};
    checks.push(checkHttpReachable('Integrations', 'AI Chat (/models)', modelsUrl, headers));
  }

  const aiImageBase = process.env.AI_IMAGE_API_BASE_URL?.trim();
  if (aiImageBase && aiImageBase.toLowerCase() !== 'puter' && aiImageBase !== aiBase) {
    const imgKey = process.env.AI_IMAGE_API_KEY?.trim() || aiKey;
    const headers = imgKey ? { authorization: `Bearer ${imgKey}` } : {};
    checks.push(checkHttpReachable('Integrations', 'AI Image/Audio Host', aiImageBase, headers));
  }

  const packApi = process.env.WEBSITE_PACK_API_BASE_URL?.trim();
  const packPublic = process.env.PUBLIC_PACK_WEBSITE_URL?.trim();
  if (packApi || packPublic) {
    const targetUrl = packApi ? `${packApi.replace(/\/+$/, '')}/packs` : packPublic;
    checks.push(checkHttpReachable('Integrations', 'Pack Website', targetUrl));
  }

  const spotifyId = process.env.SPOTIFY_CLIENT_ID?.trim();
  const spotifySecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  if (!spotifyId || !spotifySecret) {
    checks.push({ category: 'Integrations', name: 'Spotify API', status: 'info', detail: 'SPOTIFY credentials unset (uses zero-key fallback)' });
  } else {
    checks.push((async () => {
      try {
        const res = await fetch('https://accounts.spotify.com/api/token', {
          method: 'POST',
          headers: {
            authorization: `Basic ${Buffer.from(`${spotifyId}:${spotifySecret}`).toString('base64')}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ grant_type: 'client_credentials' }),
          signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
        });
        let detail = 'Client credentials token verified';
        if (!res.ok) {
          let errCode = '';
          try {
            const data = await res.json();
            if (data?.error) errCode = `: ${data.error}`;
          } catch {}
          detail = `Token request rejected (HTTP ${res.status}${errCode}; falls back cleanly)`;
        }
        return {
          category: 'Integrations',
          name: 'Spotify API',
          status: res.ok ? 'ok' : 'warn',
          detail,
        };
      } catch (err) {
        return {
          category: 'Integrations',
          name: 'Spotify API',
          status: 'warn',
          detail: `Token check error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    })());
  }

  return Promise.all(checks);
}

const BADGE = {
  ok: '[OK]  ',
  warn: '[WARN]',
  fail: '[FAIL]',
  info: '[INFO]',
};

async function runDoctor({ root = path.resolve(__dirname, '..'), print = true } = {}) {
  const staticChecks = [
    ...checkRuntimeAndStorage(root),
    ...checkMediaBinaries(root),
  ];

  const [dbResult, redisResult, cloudResult, integrationResults] = await Promise.all([
    checkDatabase(root),
    checkRedis(),
    checkCloudStorage(root),
    checkIntegrations(),
  ]);

  const results = [...staticChecks, dbResult, redisResult, cloudResult, ...integrationResults];

  if (print) {
    console.log('=== Bot Environment Doctor ===');
    for (const item of results) {
      console.log(`${BADGE[item.status] || '[INFO]'} [${item.category}] ${item.name}: ${item.detail}`);
    }
    const counts = results.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});
    console.log(
      `=== Doctor Summary: ${counts.ok || 0} ok, ${counts.warn || 0} warn, ${counts.fail || 0} fail, ${counts.info || 0} info ===`
    );
  }

  return {
    results,
    hasFailures: results.some((r) => r.status === 'fail'),
  };
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  loadDotEnv(root);
  runDoctor({ root, print: true })
    .then((report) => {
      process.exit(report.hasFailures && process.argv.includes('--strict') ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = {
  runDoctor,
};
