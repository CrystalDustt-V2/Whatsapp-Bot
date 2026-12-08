#!/usr/bin/env node
/**
 * Generate a Google Drive OAuth2 Refresh Token for personal / Google One storage.
 * Works either via a local loopback callback (http://127.0.0.1:3489/callback)
 * or manual pasted code/redirect URL for headless environments.
 *
 * Usage:
 *   npm run gdrive:auth
 *   node scripts/gdrive-auth.js --write
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline/promises');

require('dotenv').config({ path: path.resolve(process.cwd(), '.env') });

const DEFAULT_PORT = Number(process.env.GDRIVE_AUTH_PORT || 3489);
const SCOPE = (process.env.GOOGLE_DRIVE_SCOPE || 'https://www.googleapis.com/auth/drive.file').trim();
const SHOULD_WRITE_ENV = process.argv.includes('--write');

function upsertEnvValue(content, key, value) {
  const line = `${key}=${value}`;
  const regex = new RegExp(`^${key}=.*$`, 'm');
  if (regex.test(content)) return content.replace(regex, line);
  return `${content.replace(/\r?\n$/, '')}\n${line}\n`;
}

function extractCode(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    return parsed.searchParams.get('code') || '';
  }
  return trimmed;
}

async function exchangeCode(code, clientId, clientSecret, redirectUri) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Token exchange failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const clientId = (process.env.GOOGLE_DRIVE_CLIENT_ID || await rl.question('Google OAuth Client ID: ')).trim();
    const clientSecret = (process.env.GOOGLE_DRIVE_CLIENT_SECRET || await rl.question('Google OAuth Client Secret: ')).trim();
    if (!clientId || !clientSecret) {
      throw new Error('Client ID and Client Secret are required.');
    }

    const customRedirect = process.env.GOOGLE_DRIVE_REDIRECT_URI?.trim();
    const redirectUri = customRedirect || `http://127.0.0.1:${DEFAULT_PORT}/callback`;
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', SCOPE);
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');
    authUrl.searchParams.set('include_granted_scopes', 'true');

    console.log('\n1. Make sure this Redirect URI is allowed on your Google Cloud OAuth Client:');
    console.log(`   ${redirectUri}`);
    console.log('\n2. Open this URL in your browser and approve access:\n');
    console.log(authUrl.toString());
    console.log('');

    let code = '';
    if (!customRedirect) {
      code = await new Promise((resolve, reject) => {
        let settled = false;
        const server = http.createServer((req, res) => {
          try {
            const url = new URL(req.url || '/', `http://127.0.0.1:${DEFAULT_PORT}`);
            if (url.pathname !== '/callback') {
              res.writeHead(404);
              res.end('Not found');
              return;
            }
            const err = url.searchParams.get('error');
            const authCode = url.searchParams.get('code');
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(
              err
                ? `<h3>Authorization error: ${err}</h3><p>Close this tab and return to terminal.</p>`
                : '<h3>Google Drive authorized!</h3><p>You can close this tab and return to your terminal.</p>'
            );
            if (!settled) {
              settled = true;
              server.close();
              if (err) reject(new Error(`Google returned OAuth error: ${err}`));
              else resolve(authCode || '');
            }
          } catch (cbErr) {
            if (!settled) {
              settled = true;
              server.close();
              reject(cbErr);
            }
          }
        });

        server.listen(DEFAULT_PORT, '127.0.0.1', async () => {
          console.log(`Waiting on ${redirectUri} ...`);
          console.log('(Or paste the callback URL / code here and press Enter)');
          try {
            const manual = await rl.question('');
            if (!settled && manual.trim()) {
              settled = true;
              server.close();
              resolve(extractCode(manual));
            }
          } catch {
            // Ignored if server already resolved
          }
        });

        server.on('error', async () => {
          if (settled) return;
          try {
            const manual = await rl.question('Paste the redirected URL (or ?code= value): ');
            settled = true;
            resolve(extractCode(manual));
          } catch (e) {
            reject(e);
          }
        });
      });
    } else {
      const manual = await rl.question('Paste the full redirected callback URL or authorization code: ');
      code = extractCode(manual);
    }

    if (!code) throw new Error('No authorization code received.');

    const tokens = await exchangeCode(code, clientId, clientSecret, redirectUri);
    if (!tokens.refresh_token) {
      throw new Error(
        'Google did not issue a refresh_token. Revoke previous consent at https://myaccount.google.com/permissions and retry.'
      );
    }

    console.log('\nAdd these variables to your Nodaroo / local .env:\n');
    console.log('DELETED_MESSAGE_MEDIA_STORAGE=gdrive');
    console.log(`GOOGLE_DRIVE_CLIENT_ID=${clientId}`);
    console.log(`GOOGLE_DRIVE_CLIENT_SECRET=${clientSecret}`);
    console.log(`GOOGLE_DRIVE_REFRESH_TOKEN=${tokens.refresh_token}`);

    if (SHOULD_WRITE_ENV) {
      const envPath = path.resolve(process.cwd(), '.env');
      const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      let next = upsertEnvValue(existing, 'DELETED_MESSAGE_MEDIA_STORAGE', 'gdrive');
      next = upsertEnvValue(next, 'GOOGLE_DRIVE_CLIENT_ID', clientId);
      next = upsertEnvValue(next, 'GOOGLE_DRIVE_CLIENT_SECRET', clientSecret);
      next = upsertEnvValue(next, 'GOOGLE_DRIVE_REFRESH_TOKEN', tokens.refresh_token);
      fs.writeFileSync(envPath, next, 'utf8');
      console.log(`\nUpdated ${envPath}`);
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\nError: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
