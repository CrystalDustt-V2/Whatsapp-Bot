import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import config from '../config';

export type GDriveUploadResult = {
  id: string;
  name: string;
  size: number;
};

export type GDriveHealthInfo = {
  configured: boolean;
  authMode: 'oauth2' | 'service_account' | 'none';
  hasClientConfig: boolean;
  hasRefreshToken: boolean;
  tokenSource?: 'env' | 'dashboard' | 'service_account';
  folderPath: string;
  folderId?: string;
  email?: string;
  displayName?: string;
  quotaUsedBytes?: number;
  quotaLimitBytes?: number;
  quotaDriveBytes?: number;
  folderFound?: boolean;
  error?: string;
};

type StoredOAuthState = {
  refreshToken: string;
  scope?: string;
  email?: string;
  updatedAt: string;
};

type ServiceAccountCreds = {
  client_email: string;
  private_key: string;
  token_uri?: string;
};

const OAUTH_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const OAUTH_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const DRIVE_FILES_ENDPOINT = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_ENDPOINT = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_ABOUT_ENDPOINT = 'https://www.googleapis.com/drive/v3/about';
const MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024;
// Google resumable chunk sizes (other than final chunk) must be multiples of 256 KiB.
const RESUMABLE_CHUNK_BYTES = 32 * 256 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

let tokenCache: { token: string; expiresAt: number } | null = null;
let tokenInflight: Promise<string> | null = null;
let folderCache: { key: string; id: string } | null = null;
let folderInflight: Promise<string> | null = null;

function oauthStorePath(): string {
  return path.join(path.resolve(process.cwd(), config.SESSION_PATH || 'sessions'), 'gdrive-oauth.json');
}

export function resetGoogleDriveCaches(): void {
  tokenCache = null;
  tokenInflight = null;
  folderCache = null;
  folderInflight = null;
}

export function readStoredOAuthState(): StoredOAuthState | null {
  try {
    const filePath = oauthStorePath();
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<StoredOAuthState>;
    if (!parsed?.refreshToken || typeof parsed.refreshToken !== 'string') return null;
    return {
      refreshToken: parsed.refreshToken.trim(),
      scope: typeof parsed.scope === 'string' ? parsed.scope : undefined,
      email: typeof parsed.email === 'string' ? parsed.email : undefined,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveStoredOAuthState(state: StoredOAuthState): void {
  const filePath = oauthStorePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  resetGoogleDriveCaches();
}

export function clearStoredOAuthState(): void {
  const filePath = oauthStorePath();
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup
  }
  resetGoogleDriveCaches();
}

function parseServiceAccountCreds(): ServiceAccountCreds | null {
  const raw = config.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return null;

  const candidates = [raw];
  if (!raw.startsWith('{')) {
    try {
      candidates.push(Buffer.from(raw, 'base64').toString('utf8'));
    } catch {
      // Ignore invalid base64
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Partial<ServiceAccountCreds>;
      if (parsed?.client_email && parsed?.private_key) {
        return {
          client_email: String(parsed.client_email).trim(),
          private_key: String(parsed.private_key).replace(/\\n/g, '\n'),
          token_uri: typeof parsed.token_uri === 'string' ? parsed.token_uri.trim() : undefined,
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
}

function resolveOAuthCreds(): {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  source?: 'env' | 'dashboard';
} {
  const clientId = config.GOOGLE_DRIVE_CLIENT_ID?.trim();
  const clientSecret = config.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  const envRefresh = config.GOOGLE_DRIVE_REFRESH_TOKEN?.trim();
  if (envRefresh) {
    return { clientId, clientSecret, refreshToken: envRefresh, source: 'env' };
  }
  const stored = readStoredOAuthState();
  return {
    clientId,
    clientSecret,
    refreshToken: stored?.refreshToken,
    source: stored?.refreshToken ? 'dashboard' : undefined,
  };
}

export function getGoogleDriveConfigSummary(): {
  authMode: 'oauth2' | 'service_account' | 'none';
  hasClientConfig: boolean;
  hasRefreshToken: boolean;
  configured: boolean;
  tokenSource?: 'env' | 'dashboard' | 'service_account';
  folderPath: string;
  folderId?: string;
  email?: string;
} {
  const oauth = resolveOAuthCreds();
  const hasClientConfig = Boolean(oauth.clientId && oauth.clientSecret);
  const hasRefreshToken = Boolean(oauth.refreshToken);
  const sa = parseServiceAccountCreds();
  const stored = readStoredOAuthState();

  const authMode: 'oauth2' | 'service_account' | 'none' =
    hasClientConfig && hasRefreshToken ? 'oauth2' : sa ? 'service_account' : 'none';

  return {
    authMode,
    hasClientConfig,
    hasRefreshToken,
    configured: authMode !== 'none',
    tokenSource: authMode === 'oauth2' ? oauth.source : authMode === 'service_account' ? 'service_account' : undefined,
    folderPath: (config.GOOGLE_DRIVE_FOLDER_PATH || 'whatsapp-halfbot/deleted-media').trim(),
    folderId: config.GOOGLE_DRIVE_FOLDER_ID?.trim() || undefined,
    email: stored?.email || sa?.client_email,
  };
}

export function hasGoogleDriveCredentials(): boolean {
  return getGoogleDriveConfigSummary().configured;
}

function extractGoogleApiError(rawText: string, status: number): string {
  try {
    const parsed = JSON.parse(rawText) as { error?: string | { message?: string; errors?: Array<{ reason?: string; message?: string }> }; error_description?: string };
    if (typeof parsed.error === 'string') {
      const desc = parsed.error_description ? `: ${parsed.error_description}` : '';
      if (parsed.error === 'invalid_grant') {
        return `Google OAuth invalid_grant${desc}. If your OAuth consent screen is still in Testing mode, tokens expire after 7 days — publish the app in Google Cloud Console and re-authorize Google Drive.`;
      }
      return `Google OAuth ${parsed.error}${desc}`;
    }
    if (parsed.error && typeof parsed.error === 'object') {
      const reason = parsed.error.errors?.[0]?.reason;
      const msg = parsed.error.message || rawText;
      if (reason === 'storageQuotaExceeded') {
        return 'Google Drive storage quota exceeded (Note: personal Google One plans require OAuth2 user credentials, not a Service Account).';
      }
      return reason ? `Google Drive API (${status}, ${reason}): ${msg}` : `Google Drive API (${status}): ${msg}`;
    }
  } catch {
    // Non-JSON error body
  }
  return `Google Drive HTTP ${status}${rawText ? `: ${rawText.slice(0, 220)}` : ''}`;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function fetchAccessTokenDirect(): Promise<{ token: string; expiresIn: number }> {
  const oauth = resolveOAuthCreds();
  if (oauth.clientId && oauth.clientSecret && oauth.refreshToken) {
    const body = new URLSearchParams({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      refresh_token: oauth.refreshToken,
      grant_type: 'refresh_token',
    });

    const res = await fetch(OAUTH_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(20_000),
    });

    const raw = await res.text();
    if (!res.ok) throw new Error(extractGoogleApiError(raw, res.status));

    const data = JSON.parse(raw) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw new Error('Google OAuth token refresh response omitted access_token');
    return { token: data.access_token, expiresIn: Number(data.expires_in || 3600) };
  }

  const sa = parseServiceAccountCreds();
  if (sa) {
    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(
      JSON.stringify({
        iss: sa.client_email,
        scope: config.GOOGLE_DRIVE_SCOPE || 'https://www.googleapis.com/auth/drive.file',
        aud: sa.token_uri || OAUTH_TOKEN_ENDPOINT,
        exp: now + 3600,
        iat: now,
      })
    );
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    const signature = base64Url(signer.sign(sa.private_key));
    const assertion = `${header}.${payload}.${signature}`;

    const res = await fetch(sa.token_uri || OAUTH_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(20_000),
    });

    const raw = await res.text();
    if (!res.ok) throw new Error(extractGoogleApiError(raw, res.status));

    const data = JSON.parse(raw) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw new Error('Google service account response omitted access_token');
    return { token: data.access_token, expiresIn: Number(data.expires_in || 3600) };
  }

  throw new Error(
    'Google Drive credentials not configured. Set GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, and GOOGLE_DRIVE_REFRESH_TOKEN (or connect via dashboard Vault).'
  );
}

async function getAccessToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && tokenCache && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  if (!forceRefresh && tokenInflight) return tokenInflight;

  tokenInflight = (async () => {
    const { token, expiresIn } = await fetchAccessTokenDirect();
    const ttlMs = Math.max(60, expiresIn - 60) * 1000;
    tokenCache = { token, expiresAt: Date.now() + ttlMs };
    return token;
  })().finally(() => {
    tokenInflight = null;
  });

  return tokenInflight;
}

async function driveFetch(url: string, init: RequestInit = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getAccessToken(attempt > 0);
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);

    const response = await fetch(url, {
      ...init,
      headers,
      signal: init.signal || AbortSignal.timeout(timeoutMs),
    });

    if (response.status === 401 && attempt === 0) {
      tokenCache = null;
      await response.arrayBuffer().catch(() => undefined);
      continue;
    }

    return response;
  }

  throw new Error('Google Drive authorization failed after token refresh');
}

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function folderParts(): string[] {
  return (config.GOOGLE_DRIVE_FOLDER_PATH || 'whatsapp-halfbot/deleted-media')
    .split(/[\\/]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

async function findOrCreateFolder(name: string, parentId: string): Promise<string> {
  const escapedName = escapeDriveQueryValue(name);
  const escapedParent = escapeDriveQueryValue(parentId);
  const q = `name = '${escapedName}' and mimeType = 'application/vnd.google-apps.folder' and '${escapedParent}' in parents and trashed = false`;
  const searchUrl = `${DRIVE_FILES_ENDPOINT}?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`;

  const searchRes = await driveFetch(searchUrl);
  const searchBody = await searchRes.text();
  if (!searchRes.ok) throw new Error(extractGoogleApiError(searchBody, searchRes.status));

  const parsedSearch = JSON.parse(searchBody) as { files?: Array<{ id?: string; name?: string }> };
  const existingId = parsedSearch.files?.find((f) => f.id)?.id;
  if (existingId) return existingId;

  const createRes = await driveFetch(`${DRIVE_FILES_ENDPOINT}?fields=id&supportsAllDrives=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId],
    }),
  });
  const createBody = await createRes.text();
  if (!createRes.ok) throw new Error(extractGoogleApiError(createBody, createRes.status));

  const created = JSON.parse(createBody) as { id?: string };
  if (!created.id) throw new Error(`Google Drive did not return folder ID for "${name}"`);
  return created.id;
}

async function ensureTargetFolder(forceRefresh = false): Promise<string> {
  const explicitId = config.GOOGLE_DRIVE_FOLDER_ID?.trim();
  if (explicitId) return explicitId;

  const parts = folderParts();
  if (parts.length === 0) return 'root';

  const cacheKey = parts.join('/');
  if (!forceRefresh && folderCache?.key === cacheKey) {
    return folderCache.id;
  }
  if (!forceRefresh && folderInflight) return folderInflight;

  folderInflight = (async () => {
    let parentId = 'root';
    for (const part of parts) {
      parentId = await findOrCreateFolder(part, parentId);
    }
    folderCache = { key: cacheKey, id: parentId };
    return parentId;
  })().finally(() => {
    folderInflight = null;
  });

  return folderInflight;
}

async function uploadMultipart(
  fileName: string,
  parentId: string,
  buffer: Buffer,
  mimeType: string
): Promise<Response> {
  const boundary = `gdrive_boundary_${crypto.randomBytes(12).toString('hex')}`;
  const metadataPart = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({
      name: fileName,
      parents: [parentId],
    })}\r\n`
  );
  const mediaHeader = Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`);
  const closing = Buffer.from(`\r\n--${boundary}--`);
  const body = Buffer.concat([metadataPart, mediaHeader, buffer, closing]);

  return driveFetch(`${DRIVE_UPLOAD_ENDPOINT}?uploadType=multipart&fields=id,name,size&supportsAllDrives=true`, {
    method: 'POST',
    headers: {
      'content-type': `multipart/related; boundary=${boundary}`,
      'content-length': String(body.length),
    },
    body,
  });
}

async function uploadResumable(
  fileName: string,
  parentId: string,
  buffer: Buffer,
  mimeType: string
): Promise<Response> {
  const initRes = await driveFetch(`${DRIVE_UPLOAD_ENDPOINT}?uploadType=resumable&fields=id,name,size&supportsAllDrives=true`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-type': mimeType,
      'x-upload-content-length': String(buffer.length),
    },
    body: JSON.stringify({
      name: fileName,
      parents: [parentId],
    }),
  });

  if (!initRes.ok) return initRes;

  const sessionUri = initRes.headers.get('location');
  await initRes.arrayBuffer().catch(() => undefined);
  if (!sessionUri) {
    throw new Error('Google Drive resumable upload did not return a session URI');
  }

  let offset = 0;
  let lastRes: Response | null = null;
  while (offset < buffer.length || (buffer.length === 0 && offset === 0)) {
    const end = Math.min(buffer.length, offset + RESUMABLE_CHUNK_BYTES);
    const chunk = buffer.subarray(offset, end);
    const contentRange = buffer.length > 0
      ? `bytes ${offset}-${end - 1}/${buffer.length}`
      : 'bytes */0';

    lastRes = await fetch(sessionUri, {
      method: 'PUT',
      headers: {
        'content-type': mimeType,
        'content-length': String(chunk.length),
        'content-range': contentRange,
      },
      body: chunk,
      signal: AbortSignal.timeout(Math.max(DEFAULT_REQUEST_TIMEOUT_MS, 120_000)),
    });

    if (lastRes.status === 308) {
      await lastRes.arrayBuffer().catch(() => undefined);
      const range = lastRes.headers.get('range');
      if (range) {
        const match = range.match(/bytes=0-(\d+)/i);
        offset = match ? Number(match[1]) + 1 : end;
      } else {
        offset = end;
      }
      continue;
    }

    return lastRes;
  }

  if (!lastRes) throw new Error('Google Drive resumable upload did not execute');
  return lastRes;
}

export async function uploadGDriveFile(
  fileName: string,
  buffer: Buffer,
  mimeType = 'application/octet-stream'
): Promise<GDriveUploadResult> {
  const safeMime = mimeType?.trim() || 'application/octet-stream';
  for (let attempt = 0; attempt < 2; attempt++) {
    const parentId = await ensureTargetFolder(attempt > 0);
    const res =
      buffer.length <= MULTIPART_THRESHOLD_BYTES
        ? await uploadMultipart(fileName, parentId, buffer, safeMime)
        : await uploadResumable(fileName, parentId, buffer, safeMime);

    const raw = await res.text();
    if (res.status === 404 && attempt === 0 && !config.GOOGLE_DRIVE_FOLDER_ID?.trim()) {
      folderCache = null;
      continue;
    }
    if (!res.ok) {
      throw new Error(extractGoogleApiError(raw, res.status));
    }

    const parsed = JSON.parse(raw) as { id?: string; name?: string; size?: string | number };
    if (!parsed.id) throw new Error('Google Drive upload did not return a file id');
    return {
      id: parsed.id,
      name: parsed.name || fileName,
      size: Number(parsed.size) || buffer.length,
    };
  }

  throw new Error('Google Drive upload failed after retrying folder lookup');
}

export async function downloadGDriveFile(fileId: string): Promise<Buffer> {
  const url = `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const res = await driveFetch(url);
  if (!res.ok) {
    const raw = await res.text();
    throw new Error(extractGoogleApiError(raw, res.status));
  }
  return Buffer.from(await res.arrayBuffer());
}

export async function deleteGDriveFile(fileId: string): Promise<void> {
  const url = `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(fileId)}?supportsAllDrives=true`;
  const res = await driveFetch(url, { method: 'DELETE' });
  if (res.status === 404) {
    await res.arrayBuffer().catch(() => undefined);
    return;
  }
  if (!res.ok) {
    const raw = await res.text();
    throw new Error(extractGoogleApiError(raw, res.status));
  }
}

export async function findGDriveFileByNamePattern(
  pattern: string
): Promise<{ fileId: string; name: string; size: number } | null> {
  if (!pattern) return null;
  try {
    const folderId = await ensureTargetFolder();
    const escapedPattern = escapeDriveQueryValue(pattern);
    const parentFilter = folderId ? `'${escapeDriveQueryValue(folderId)}' in parents and ` : '';
    const q = `${parentFilter}name contains '${escapedPattern}' and trashed = false`;
    const url = `${DRIVE_FILES_ENDPOINT}?q=${encodeURIComponent(q)}&fields=files(id,name,size)&pageSize=10&supportsAllDrives=true&includeItemsFromAllDrives=true`;

    const res = await driveFetch(url);
    if (!res.ok) return null;

    const data = (await res.json()) as { files?: Array<{ id?: string; name?: string; size?: string | number }> };
    const found = (data.files || []).find((f) => f.id && f.name && f.name.includes(pattern));
    if (!found?.id) return null;

    return {
      fileId: found.id,
      name: found.name || '',
      size: Number(found.size || 0),
    };
  } catch {
    return null;
  }
}

export function getGoogleDriveAuthUrl(redirectUri: string, state?: string): string {
  const clientId = config.GOOGLE_DRIVE_CLIENT_ID?.trim();
  if (!clientId) {
    throw new Error('GOOGLE_DRIVE_CLIENT_ID is required before generating an OAuth authorization URL');
  }

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: config.GOOGLE_DRIVE_SCOPE || 'https://www.googleapis.com/auth/drive.file',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });
  if (state) params.set('state', state);

  return `${OAUTH_AUTH_ENDPOINT}?${params.toString()}`;
}

export async function exchangeGoogleDriveCode(
  code: string,
  redirectUri: string
): Promise<{ refreshToken: string; email?: string; scope?: string }> {
  const clientId = config.GOOGLE_DRIVE_CLIENT_ID?.trim();
  const clientSecret = config.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET are required');
  }

  const res = await fetch(OAUTH_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: code.trim(),
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
    signal: AbortSignal.timeout(20_000),
  });

  const raw = await res.text();
  if (!res.ok) throw new Error(extractGoogleApiError(raw, res.status));

  const parsed = JSON.parse(raw) as { access_token?: string; refresh_token?: string; scope?: string };
  if (!parsed.refresh_token) {
    throw new Error(
      'Google did not return a refresh_token. Ensure prompt=consent & access_type=offline are used, or revoke prior app access in myaccount.google.com/permissions and retry.'
    );
  }

  let email: string | undefined;
  if (parsed.access_token) {
    try {
      const aboutRes = await fetch(`${DRIVE_ABOUT_ENDPOINT}?fields=user(emailAddress)`, {
        headers: { authorization: `Bearer ${parsed.access_token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (aboutRes.ok) {
        const about = (await aboutRes.json()) as { user?: { emailAddress?: string } };
        email = about.user?.emailAddress;
      }
    } catch {
      // Optional user email lookup
    }
  }

  saveStoredOAuthState({
    refreshToken: parsed.refresh_token,
    scope: parsed.scope || config.GOOGLE_DRIVE_SCOPE,
    email,
    updatedAt: new Date().toISOString(),
  });

  return {
    refreshToken: parsed.refresh_token,
    email,
    scope: parsed.scope,
  };
}

export async function getGoogleDriveHealth(checkRemote = true): Promise<GDriveHealthInfo> {
  const summary = getGoogleDriveConfigSummary();
  if (!summary.configured || !checkRemote) {
    return summary;
  }

  try {
    const aboutRes = await driveFetch(
      `${DRIVE_ABOUT_ENDPOINT}?fields=user(emailAddress,displayName),storageQuota(limit,usage,usageInDrive)`,
      {},
      12_000
    );
    const aboutBody = await aboutRes.text();
    if (!aboutRes.ok) {
      return {
        ...summary,
        error: extractGoogleApiError(aboutBody, aboutRes.status),
      };
    }

    const about = JSON.parse(aboutBody) as {
      user?: { emailAddress?: string; displayName?: string };
      storageQuota?: { limit?: string; usage?: string; usageInDrive?: string };
    };

    let folderFound = false;
    try {
      const folderId = await ensureTargetFolder();
      if (folderId === 'root') {
        folderFound = true;
      } else {
        const folderRes = await driveFetch(
          `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(folderId)}?fields=id,name,trashed&supportsAllDrives=true`,
          {},
          8_000
        );
        folderFound = folderRes.ok;
      }
    } catch {
      folderFound = false;
    }

    return {
      ...summary,
      email: about.user?.emailAddress || summary.email,
      displayName: about.user?.displayName,
      quotaUsedBytes: about.storageQuota?.usage !== undefined ? Number(about.storageQuota.usage) : undefined,
      quotaLimitBytes: about.storageQuota?.limit !== undefined ? Number(about.storageQuota.limit) : undefined,
      quotaDriveBytes: about.storageQuota?.usageInDrive !== undefined ? Number(about.storageQuota.usageInDrive) : undefined,
      folderFound,
    };
  } catch (err: any) {
    return {
      ...summary,
      error: err?.message || String(err),
    };
  }
}
