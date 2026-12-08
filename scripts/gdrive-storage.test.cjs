const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const config = require('../dist/config').default;
const gdrive = require('../dist/services/gdrive-storage');
const recovery = require('../dist/services/deleted-message-recovery');
const { collectRuntimeHealth } = require('../dist/services/runtime-health');

test('config normalizes DELETED_MESSAGE_MEDIA_STORAGE variants for Google Drive, MEGA, and Local', () => {
  const out = execFileSync(
    process.execPath,
    [
      '-e',
      [
        "const results = [];",
        "for (const v of ['gdrive', 'google-drive', 'GOOGLE_DRIVE', 'drive', 'mega', 'local']) {",
        "  process.env.DELETED_MESSAGE_MEDIA_STORAGE = v;",
        "  delete require.cache[require.resolve('./dist/config')];",
        "  results.push(require('./dist/config').default.DELETED_MESSAGE_MEDIA_STORAGE);",
        "}",
        "console.log(JSON.stringify(results));",
      ].join('\n'),
    ],
    { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }
  );

  assert.deepEqual(JSON.parse(out.trim().split(/\r?\n/).pop()), [
    'gdrive',
    'gdrive',
    'gdrive',
    'gdrive',
    'mega',
    'local',
  ]);
});

test('gdrive-storage handles OAuth exchange, token caching, 401 refresh retry, folder lookup, multipart upload, download, search, and delete', async () => {
  const tmpSession = fs.mkdtempSync(path.join(os.tmpdir(), 'gdrive-oauth-unit-'));
  const prevSession = config.SESSION_PATH;
  const prevClientId = config.GOOGLE_DRIVE_CLIENT_ID;
  const prevClientSecret = config.GOOGLE_DRIVE_CLIENT_SECRET;
  const prevRefresh = config.GOOGLE_DRIVE_REFRESH_TOKEN;
  const prevFolderId = config.GOOGLE_DRIVE_FOLDER_ID;
  const prevFolderPath = config.GOOGLE_DRIVE_FOLDER_PATH;
  const prevFetch = globalThis.fetch;

  let tokenRefreshCalls = 0;
  let folderCreateCalls = 0;
  let force401Once = false;
  const deletedIds = [];

  config.SESSION_PATH = tmpSession;
  config.GOOGLE_DRIVE_CLIENT_ID = 'unit-client-id';
  config.GOOGLE_DRIVE_CLIENT_SECRET = 'unit-client-secret';
  config.GOOGLE_DRIVE_REFRESH_TOKEN = '';
  config.GOOGLE_DRIVE_FOLDER_ID = '';
  config.GOOGLE_DRIVE_FOLDER_PATH = 'whatsapp-halfbot/deleted-media';
  gdrive.resetGoogleDriveCaches();

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();

    if (u === 'https://oauth2.googleapis.com/token') {
      const bodyStr = String(init.body || '');
      if (bodyStr.includes('grant_type=authorization_code')) {
        return new Response(
          JSON.stringify({
            access_token: 'access-auth-1',
            refresh_token: 'persisted-refresh-token',
            expires_in: 3600,
          }),
          { status: 200 }
        );
      }
      tokenRefreshCalls += 1;
      return new Response(
        JSON.stringify({
          access_token: `access-refreshed-${tokenRefreshCalls}`,
          expires_in: 3600,
        }),
        { status: 200 }
      );
    }

    if (u.startsWith('https://www.googleapis.com/drive/v3/about')) {
      return new Response(
        JSON.stringify({
          user: { emailAddress: 'owner@gmail.com', displayName: 'Owner' },
          storageQuota: { limit: '214748364800', usage: '10737418240', usageInDrive: '5368709120' },
        }),
        { status: 200 }
      );
    }

    if (u.startsWith('https://www.googleapis.com/drive/v3/files?q=')) {
      const decoded = decodeURIComponent(u);
      if (force401Once) {
        force401Once = false;
        return new Response(JSON.stringify({ error: { message: 'Token expired' } }), { status: 401 });
      }
      if (decoded.includes('name contains')) {
        return new Response(JSON.stringify({ files: [{ id: 'drive-file-123', name: 'chat-MSG99.jpg', size: '11' }] }), { status: 200 });
      }
      if (decoded.includes('deleted-media') && decoded.includes('in parents')) {
        return new Response(JSON.stringify({ files: [{ id: 'folder-deleted-media', name: 'deleted-media' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }

    if (u.startsWith('https://www.googleapis.com/drive/v3/files?fields=id') && method === 'POST') {
      folderCreateCalls += 1;
      return new Response(JSON.stringify({ id: 'folder-whatsapp-halfbot' }), { status: 200 });
    }

    if (u.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart') && method === 'POST') {
      const contentType = new Headers(init.headers).get('content-type') || '';
      assert.equal(contentType.includes('multipart/related; boundary='), true);
      return new Response(JSON.stringify({ id: 'drive-file-123', name: 'chat-MSG99.jpg', size: '11' }), { status: 200 });
    }

    if (u === 'https://www.googleapis.com/drive/v3/files/drive-file-123?alt=media&supportsAllDrives=true') {
      return new Response(Buffer.from('hello-image'), { status: 200 });
    }

    if (u === 'https://www.googleapis.com/drive/v3/files/drive-file-123?supportsAllDrives=true' && method === 'DELETE') {
      deletedIds.push('drive-file-123');
      return new Response(null, { status: 204 });
    }

    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  try {
    const authUrl = gdrive.getGoogleDriveAuthUrl('https://bot.test/api/storage/gdrive/callback', 'csrf-state-1');
    assert.equal(authUrl.includes('access_type=offline'), true);
    assert.equal(authUrl.includes('state=csrf-state-1'), true);

    const exchanged = await gdrive.exchangeGoogleDriveCode('auth-code-1', 'https://bot.test/api/storage/gdrive/callback');
    assert.equal(exchanged.refreshToken, 'persisted-refresh-token');
    assert.equal(exchanged.email, 'owner@gmail.com');

    // Stored token in SESSION_PATH/gdrive-oauth.json enables zero-env-restart usage
    assert.equal(gdrive.hasGoogleDriveCredentials(), true);
    const stored = gdrive.readStoredOAuthState();
    assert.equal(stored?.refreshToken, 'persisted-refresh-token');

    const uploaded = await gdrive.uploadGDriveFile('chat-MSG99.jpg', Buffer.from('hello-image'), 'image/jpeg');
    assert.equal(uploaded.id, 'drive-file-123');
    assert.equal(folderCreateCalls, 1);
    assert.equal(tokenRefreshCalls, 1);

    // Trigger 401 on search to verify automatic token refresh retry
    force401Once = true;
    const found = await gdrive.findGDriveFileByNamePattern('MSG99');
    assert.deepEqual(found, { fileId: 'drive-file-123', name: 'chat-MSG99.jpg', size: 11 });
    assert.equal(tokenRefreshCalls, 2);

    const downloaded = await gdrive.downloadGDriveFile('drive-file-123');
    assert.equal(downloaded.toString(), 'hello-image');

    const health = await gdrive.getGoogleDriveHealth(true);
    assert.equal(health.email, 'owner@gmail.com');
    assert.equal(health.quotaLimitBytes, 214748364800);

    await gdrive.deleteGDriveFile('drive-file-123');
    assert.deepEqual(deletedIds, ['drive-file-123']);

    gdrive.clearStoredOAuthState();
    assert.equal(gdrive.hasGoogleDriveCredentials(), false);
  } finally {
    gdrive.resetGoogleDriveCaches();
    config.SESSION_PATH = prevSession;
    config.GOOGLE_DRIVE_CLIENT_ID = prevClientId;
    config.GOOGLE_DRIVE_CLIENT_SECRET = prevClientSecret;
    config.GOOGLE_DRIVE_REFRESH_TOKEN = prevRefresh;
    config.GOOGLE_DRIVE_FOLDER_ID = prevFolderId;
    config.GOOGLE_DRIVE_FOLDER_PATH = prevFolderPath;
    globalThis.fetch = prevFetch;
    fs.rmSync(tmpSession, { recursive: true, force: true });
  }
});

test('gdrive-storage uses chunked resumable upload for files larger than 5 MiB', async () => {
  const prevClientId = config.GOOGLE_DRIVE_CLIENT_ID;
  const prevClientSecret = config.GOOGLE_DRIVE_CLIENT_SECRET;
  const prevRefresh = config.GOOGLE_DRIVE_REFRESH_TOKEN;
  const prevFolderId = config.GOOGLE_DRIVE_FOLDER_ID;
  const prevFetch = globalThis.fetch;

  config.GOOGLE_DRIVE_CLIENT_ID = 'unit-client-id';
  config.GOOGLE_DRIVE_CLIENT_SECRET = 'unit-client-secret';
  config.GOOGLE_DRIVE_REFRESH_TOKEN = 'refresh-token';
  config.GOOGLE_DRIVE_FOLDER_ID = 'direct-folder-id';
  gdrive.resetGoogleDriveCaches();

  const ranges = [];
  const totalSize = 9 * 1024 * 1024 + 512; // > 8 MiB chunk size -> 2 PUT chunks

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'resumable-token', expires_in: 3600 }), { status: 200 });
    }
    if (u.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable') && method === 'POST') {
      return new Response('', {
        status: 200,
        headers: { location: 'https://upload.session.test/resumable-1' },
      });
    }
    if (u === 'https://upload.session.test/resumable-1' && method === 'PUT') {
      const range = new Headers(init.headers).get('content-range');
      ranges.push(range);
      if (ranges.length === 1) {
        return new Response('', { status: 308, headers: { range: 'bytes=0-8388607' } });
      }
      return new Response(JSON.stringify({ id: 'large-video-id', name: 'big.mp4', size: String(totalSize) }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  try {
    const buf = Buffer.alloc(totalSize, 7);
    const result = await gdrive.uploadGDriveFile('big.mp4', buf, 'video/mp4');
    assert.equal(result.id, 'large-video-id');
    assert.deepEqual(ranges, [
      `bytes 0-8388607/${totalSize}`,
      `bytes 8388608-${totalSize - 1}/${totalSize}`,
    ]);
  } finally {
    gdrive.resetGoogleDriveCaches();
    config.GOOGLE_DRIVE_CLIENT_ID = prevClientId;
    config.GOOGLE_DRIVE_CLIENT_SECRET = prevClientSecret;
    config.GOOGLE_DRIVE_REFRESH_TOKEN = prevRefresh;
    config.GOOGLE_DRIVE_FOLDER_ID = prevFolderId;
    globalThis.fetch = prevFetch;
  }
});

test('deleted-message-recovery uploads to Google Drive, respects GOOGLE_DRIVE_LOCAL_CACHE=false, and falls back to local on cloud error', async () => {
  const prevStorage = config.DELETED_MESSAGE_MEDIA_STORAGE;
  const prevLocalCache = config.GOOGLE_DRIVE_LOCAL_CACHE;
  const prevDeleteOnPrune = config.GOOGLE_DRIVE_DELETE_ON_PRUNE;
  const prevClientId = config.GOOGLE_DRIVE_CLIENT_ID;
  const prevClientSecret = config.GOOGLE_DRIVE_CLIENT_SECRET;
  const prevRefresh = config.GOOGLE_DRIVE_REFRESH_TOKEN;
  const prevFolderId = config.GOOGLE_DRIVE_FOLDER_ID;
  const prevFetch = globalThis.fetch;

  const prevState = JSON.stringify(recovery.loadState());
  const stateFilePath = path.resolve(process.cwd(), config.DELETED_MESSAGE_FILE || path.join(config.SESSION_PATH, 'deleted-messages.json'));
  const hadStateFile = fs.existsSync(stateFilePath);
  const rawStateBefore = hadStateFile ? fs.readFileSync(stateFilePath, 'utf8') : null;
  const msgId1 = `GDRIVE-TEST-${Date.now()}-1`;
  const msgId2 = `GDRIVE-FAIL-${Date.now()}-2`;
  const createdFiles = [];

  config.DELETED_MESSAGE_MEDIA_STORAGE = 'gdrive';
  config.GOOGLE_DRIVE_LOCAL_CACHE = false;
  config.GOOGLE_DRIVE_DELETE_ON_PRUNE = true;
  config.GOOGLE_DRIVE_CLIENT_ID = 'unit-client-id';
  config.GOOGLE_DRIVE_CLIENT_SECRET = 'unit-client-secret';
  config.GOOGLE_DRIVE_REFRESH_TOKEN = 'refresh-token';
  config.GOOGLE_DRIVE_FOLDER_ID = 'folder-123';
  gdrive.resetGoogleDriveCaches();

  let failNextUpload = false;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok-rec', expires_in: 3600 }), { status: 200 });
    }
    if (u.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart')) {
      if (failNextUpload) return new Response(JSON.stringify({ error: { message: 'Temporary Drive outage' } }), { status: 503 });
      return new Response(JSON.stringify({ id: 'rec-drive-1', name: 'unit.png', size: '10' }), { status: 200 });
    }
    if (u === 'https://www.googleapis.com/drive/v3/files/rec-drive-1?alt=media&supportsAllDrives=true') {
      return new Response(Buffer.from('cloud-only'), { status: 200 });
    }
    if (u.startsWith('https://www.googleapis.com/drive/v3/about')) {
      return new Response(
        JSON.stringify({ user: { emailAddress: 'plan@gmail.com' }, storageQuota: { limit: '107374182400', usage: '1073741824' } }),
        { status: 200 }
      );
    }
    if (u.startsWith('https://www.googleapis.com/drive/v3/files/folder-123')) {
      return new Response(JSON.stringify({ id: 'folder-123', name: 'deleted-media' }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const savedCloud = await recovery.cacheAndStoreMedia(
      '62811111111@s.whatsapp.net',
      msgId1,
      { jid: '62811111111@s.whatsapp.net', displayName: 'Tester', phoneNumber: '62811111111' },
      Buffer.from('cloud-only'),
      'image',
      'image/png',
      'caption',
      true,
      false
    );
    assert.equal(savedCloud.media?.storage, 'gdrive');
    assert.equal(savedCloud.media?.gdriveFileId, 'rec-drive-1');
    assert.equal(savedCloud.media?.path, undefined);

    const fetched = await recovery.readDeletedMessageMedia(savedCloud);
    assert.equal(fetched?.toString(), 'cloud-only');

    // Verify runtime health reflects Google Drive + quota
    const health = await collectRuntimeHealth();
    const storageItem = health.items.find((i) => i.label.includes('Recovery Storage'));
    assert.equal(storageItem?.ok, true);
    assert.equal(storageItem?.detail.includes('Google Drive (plan@gmail.com'), true);

    // Fallback to local file when Google Drive upload fails
    failNextUpload = true;
    const savedFallback = await recovery.cacheAndStoreMedia(
      '62811111111@s.whatsapp.net',
      msgId2,
      { jid: '62811111111@s.whatsapp.net', displayName: 'Tester', phoneNumber: '62811111111' },
      Buffer.from('local-fallback'),
      'image',
      'image/png',
      '',
      true,
      false
    );
    assert.equal(savedFallback.media?.storage, 'local');
    assert.ok(savedFallback.media?.path);
    createdFiles.push(savedFallback.media.path);
  } finally {
    // Clean up test state records & temporary fallback file
    const state = recovery.loadState();
    state.viewOnce = (state.viewOnce || []).filter((r) => r.messageId !== msgId1 && r.messageId !== msgId2);
    const restored = JSON.parse(prevState);
    state.messages = restored.messages;
    state.deleted = restored.deleted;
    state.viewOnce = restored.viewOnce;
    for (const f of createdFiles) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
    try {
      if (hadStateFile && rawStateBefore !== null) fs.writeFileSync(stateFilePath, rawStateBefore, 'utf8');
      else if (!hadStateFile && fs.existsSync(stateFilePath)) fs.unlinkSync(stateFilePath);
    } catch {}

    gdrive.resetGoogleDriveCaches();
    config.DELETED_MESSAGE_MEDIA_STORAGE = prevStorage;
    config.GOOGLE_DRIVE_LOCAL_CACHE = prevLocalCache;
    config.GOOGLE_DRIVE_DELETE_ON_PRUNE = prevDeleteOnPrune;
    config.GOOGLE_DRIVE_CLIENT_ID = prevClientId;
    config.GOOGLE_DRIVE_CLIENT_SECRET = prevClientSecret;
    config.GOOGLE_DRIVE_REFRESH_TOKEN = prevRefresh;
    config.GOOGLE_DRIVE_FOLDER_ID = prevFolderId;
    globalThis.fetch = prevFetch;
  }
});
