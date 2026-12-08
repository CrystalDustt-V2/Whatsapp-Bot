#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const FFBINARIES_API_URL = 'https://ffbinaries.com/api/v1/version/latest';
const FFBINARIES_FALLBACK_VERSION = '6.1';
const DOWNLOAD_TIMEOUT_MS = 90_000;

const BINARIES = {
  ffmpeg: { envKey: 'FFMPEG_PATH', versionArgs: ['-version'] },
  ffprobe: { envKey: 'FFPROBE_PATH', versionArgs: ['-version'] },
  'yt-dlp': { envKey: 'YT_DLP_PATH', versionArgs: ['--version'] },
};

function getPlatformTarget() {
  const { platform, arch } = process;
  if (platform === 'linux' && arch === 'x64') {
    return {
      ffbinariesKey: 'linux-64',
      ytdlpAsset: 'yt-dlp_linux',
      exeSuffix: '',
    };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return {
      ffbinariesKey: 'linux-arm64',
      ytdlpAsset: 'yt-dlp_linux_aarch64',
      exeSuffix: '',
    };
  }
  if (platform === 'win32' && arch === 'x64') {
    return {
      ffbinariesKey: 'windows-64',
      ytdlpAsset: 'yt-dlp.exe',
      exeSuffix: '.exe',
    };
  }
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) {
    return {
      ffbinariesKey: 'osx-64',
      ytdlpAsset: 'yt-dlp_macos',
      exeSuffix: '',
    };
  }
  return null;
}

function exeName(baseName) {
  return process.platform === 'win32' ? `${baseName}.exe` : baseName;
}

function resolveConfiguredPath(root, value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return path.resolve(root, trimmed);
  }
  return trimmed;
}

function candidatePaths(root, name) {
  const { envKey } = BINARIES[name];
  const file = exeName(name);
  const configured = resolveConfiguredPath(root, process.env[envKey]);
  const raw = [
    configured,
    path.join(root, '.local', 'bin', file),
    path.join(root, 'bin', file),
    ...(process.platform !== 'win32'
      ? [`/home/container/.local/bin/${file}`, `/home/container/bin/${file}`]
      : []),
    file,
  ].filter(Boolean);

  return [...new Set(raw)];
}

function probeBinary(command, args) {
  try {
    const result = spawnSync(command, args, {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (result.error) {
      return { ok: false, code: result.error.code || 'ERROR', error: result.error.message };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        code: `EXIT_${result.status}`,
        error: (result.stderr || result.stdout || `Exited with status ${result.status}`).trim().split(/\r?\n/)[0],
      };
    }
    const firstLine = (result.stdout || result.stderr || '').trim().split(/\r?\n/)[0] || 'ok';
    return { ok: true, versionLine: firstLine };
  } catch (err) {
    return { ok: false, code: err?.code || 'ERROR', error: err?.message || String(err) };
  }
}

function ensureExecutablePermission(filePath) {
  if (process.platform === 'win32') return;
  if (!path.isAbsolute(filePath) || !existsSync(filePath)) return;
  try {
    chmodSync(filePath, 0o755);
  } catch {
    // Ignore permission errors on read-only paths; probeBinary will report actual failure.
  }
}

function findWorkingBinary(root, name) {
  const { versionArgs } = BINARIES[name];
  for (const candidate of candidatePaths(root, name)) {
    const isBareCommand = !path.isAbsolute(candidate);
    if (!isBareCommand && !existsSync(candidate)) continue;

    let probe = probeBinary(candidate, versionArgs);
    if (!probe.ok && probe.code === 'EACCES') {
      ensureExecutablePermission(candidate);
      probe = probeBinary(candidate, versionArgs);
    }

    if (probe.ok) {
      return { ok: true, path: candidate, versionLine: probe.versionLine };
    }
  }
  return { ok: false };
}

function prependPathDir(binDir) {
  const current = process.env.PATH || '';
  const parts = current.split(path.delimiter).filter(Boolean);
  if (!parts.includes(binDir)) {
    process.env.PATH = [binDir, ...parts].join(path.delimiter);
  }
}

function extractSingleZipEntry(zipBuffer, expectedBaseName) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP archive: End of Central Directory missing');

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  let offset = zipBuffer.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < totalEntries; i++) {
    if (zipBuffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: Central Directory header corrupted');
    }

    const method = zipBuffer.readUInt16LE(offset + 10);
    const compressedSize = zipBuffer.readUInt32LE(offset + 20);
    const nameLen = zipBuffer.readUInt16LE(offset + 28);
    const extraLen = zipBuffer.readUInt16LE(offset + 30);
    const commentLen = zipBuffer.readUInt16LE(offset + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(offset + 42);
    const entryName = zipBuffer.toString('utf8', offset + 46, offset + 46 + nameLen);

    offset += 46 + nameLen + extraLen + commentLen;

    if (path.posix.basename(entryName.replace(/\\/g, '/')) !== expectedBaseName) {
      continue;
    }

    if (compressedSize === 0xffffffff) {
      throw new Error(`ZIP64 entry is not supported for ${expectedBaseName}`);
    }
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('Invalid ZIP archive: local file header corrupted');
    }

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const payload = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) return Buffer.from(payload);
    if (method === 8) return zlib.inflateRawSync(payload);
    throw new Error(`Unsupported ZIP compression method ${method}`);
  }

  throw new Error(`Binary "${expectedBaseName}" was not found inside ZIP archive`);
}

async function fetchBuffer(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    headers: { 'user-agent': 'whatsapp-hybrid-bot-bootstrap/1.0' },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} downloading ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function resolveFfmpegUrls(ffbinariesKey) {
  const fallbackBase = `https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v${FFBINARIES_FALLBACK_VERSION}`;
  const fallbackSuffix = ffbinariesKey === 'osx-64' ? 'macos-64' : ffbinariesKey;
  const fallback = {
    ffmpeg: `${fallbackBase}/ffmpeg-${FFBINARIES_FALLBACK_VERSION}-${fallbackSuffix}.zip`,
    ffprobe: `${fallbackBase}/ffprobe-${FFBINARIES_FALLBACK_VERSION}-${fallbackSuffix}.zip`,
  };

  try {
    const response = await fetch(FFBINARIES_API_URL, {
      signal: AbortSignal.timeout(12_000),
      headers: { 'user-agent': 'whatsapp-hybrid-bot-bootstrap/1.0' },
    });
    if (!response.ok) return fallback;
    const data = await response.json();
    const pair = data?.bin?.[ffbinariesKey];
    if (pair?.ffmpeg && pair?.ffprobe) return pair;
  } catch {
    // Use deterministic GitHub fallback URLs if ffbinaries API is unavailable.
  }

  return fallback;
}

function writeExecutableAtomically(targetPath, data) {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tempPath, data);
    if (process.platform !== 'win32') {
      chmodSync(tempPath, 0o755);
    }
    renameSync(tempPath, targetPath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

function targetInstallPath(root, name) {
  const { envKey } = BINARIES[name];
  const configured = resolveConfiguredPath(root, process.env[envKey]);
  if (configured && path.isAbsolute(configured)) {
    return configured;
  }
  return path.join(root, '.local', 'bin', exeName(name));
}

function exportResolvedEnv(root, name, resolvedPath) {
  const { envKey } = BINARIES[name];
  if (path.isAbsolute(resolvedPath)) {
    prependPathDir(path.dirname(resolvedPath));
    process.env[envKey] ||= resolvedPath;
    return;
  }
  prependPathDir(path.join(root, '.local', 'bin'));
}

async function ensureMediaBinaries({ root = path.resolve(__dirname, '..'), autoInstall = false, quiet = false, forceNames = [] } = {}) {
  const forceSet = new Set(Array.isArray(forceNames) ? forceNames : []);
  const log = quiet ? () => {} : (...args) => console.log(...args);
  const warn = quiet ? () => {} : (...args) => console.warn(...args);
  const target = getPlatformTarget();
  const binDir = path.join(root, '.local', 'bin');
  prependPathDir(binDir);

  const missing = [];
  const results = {};

  for (const name of Object.keys(BINARIES)) {
    const found = forceSet.has(name) ? { ok: false } : findWorkingBinary(root, name);
    if (found.ok) {
      exportResolvedEnv(root, name, found.path);
      results[name] = { status: 'present', path: found.path, versionLine: found.versionLine };
    } else {
      missing.push(name);
    }
  }

  if (missing.length === 0) {
    return results;
  }

  if (!autoInstall) {
    for (const name of missing) {
      results[name] = { status: 'missing' };
    }
    return results;
  }

  if (!target) {
    warn(`Skipping media binary auto-install: unsupported platform ${process.platform}/${process.arch}.`);
    for (const name of missing) {
      results[name] = { status: 'unsupported' };
    }
    return results;
  }

  let ffUrls = null;
  if (missing.includes('ffmpeg') || missing.includes('ffprobe')) {
    ffUrls = await resolveFfmpegUrls(target.ffbinariesKey);
  }

  for (const name of missing) {
    const destPath = targetInstallPath(root, name);
    const { envKey, versionArgs } = BINARIES[name];
    try {
      log(`Installing missing media binary "${name}" into ${destPath}...`);
      let payload;
      if (name === 'yt-dlp') {
        const ytdlpUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${target.ytdlpAsset}`;
        payload = await fetchBuffer(ytdlpUrl);
      } else {
        const zipBuf = await fetchBuffer(ffUrls[name]);
        payload = extractSingleZipEntry(zipBuf, `${name}${target.exeSuffix}`);
      }

      writeExecutableAtomically(destPath, payload);
      const probe = probeBinary(destPath, versionArgs);
      if (!probe.ok) {
        throw new Error(`Installed binary failed self-test (${probe.error || probe.code})`);
      }

      prependPathDir(path.dirname(destPath));
      if (!process.env[envKey]) {
        process.env[envKey] = destPath;
      }
      log(`Installed ${name}: ${probe.versionLine}`);
      results[name] = { status: 'installed', path: destPath, versionLine: probe.versionLine };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      warn(`Could not auto-install ${name} (${reason}). Continuing startup.`);
      results[name] = { status: 'failed', error: reason };
    }
  }

  return results;
}

if (require.main === module) {
  const { loadDotEnv } = require('./env-loader');
  const root = path.resolve(__dirname, '..');
  loadDotEnv(root);
  const forceNames = process.argv.includes('--force-ffmpeg') ? ['ffmpeg', 'ffprobe'] : [];
  ensureMediaBinaries({ root, autoInstall: true, forceNames })
    .then((res) => {
      const failed = Object.entries(res).filter(([, info]) => info.status === 'failed' || info.status === 'unsupported');
      if (failed.length > 0 && process.argv.includes('--strict')) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = {
  BINARIES,
  ensureMediaBinaries,
  extractSingleZipEntry,
  findWorkingBinary,
  probeBinary,
  resolveConfiguredPath,
};
