const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(ROOT, 'scripts', 'setup-vps.sh');

function findBashExecutable() {
  const candidates = [
    process.env.BASH_PATH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    process.platform !== 'win32' ? '/bin/bash' : null,
    process.platform !== 'win32' ? 'bash' : null,
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.includes('\\') || candidate.startsWith('/')) {
      if (!fs.existsSync(candidate)) continue;
    }
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

test('setup-vps.sh uses LF line endings, strict bash header, and .gitattributes rule', () => {
  const gitattrs = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8');
  assert.equal(gitattrs.includes('*.sh text eol=lf'), true);

  const raw = fs.readFileSync(SCRIPT_PATH);
  assert.equal(raw.includes(Buffer.from('\r')), false, 'setup-vps.sh must use pure LF line endings');

  const text = raw.toString('utf8');
  assert.equal(text.startsWith('#!/usr/bin/env bash\n'), true);
  assert.equal(text.includes('set -Eeuo pipefail'), true);
});

test('setup-vps.sh passes bash -n, --help, --dry-run, and rejects unknown options', (t) => {
  const bash = findBashExecutable();
  if (!bash) {
    t.skip('No usable bash executable found in this environment');
    return;
  }

  // bash -n syntax validation
  execFileSync(bash, ['-n', SCRIPT_PATH], { cwd: ROOT, encoding: 'utf8' });

  // --help output
  const helpOut = execFileSync(bash, [SCRIPT_PATH, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(helpOut.includes('Usage: bash scripts/setup-vps.sh'), true);
  assert.equal(helpOut.includes('--with-caddy'), true);
  assert.equal(helpOut.includes('--dry-run'), true);

  // Full --dry-run with optional add-ons enabled
  const dryOut = execFileSync(
    bash,
    [
      SCRIPT_PATH,
      '--dry-run',
      '--with-postgres',
      '--with-docker',
      '--with-caddy',
      '--with-systemd',
      '--with-firewall',
      '--with-swap',
      '--force-node',
      '--force-ytdlp',
    ],
    { cwd: ROOT, encoding: 'utf8' }
  );
  assert.equal(dryOut.includes('[setup-vps] Detected OS:'), true);
  assert.equal(dryOut.includes('[dry-run]'), true);
  assert.match(dryOut, /nodesource/i);
  assert.equal(dryOut.includes('yt-dlp'), true);
  assert.equal(dryOut.includes('redis-server'), true);
  assert.equal(dryOut.includes('postgresql'), true);
  assert.match(dryOut, /docker/i);
  assert.equal(dryOut.includes('caddy'), true);
  assert.equal(dryOut.includes('whatsapp-bot.service'), true);
  assert.equal(dryOut.includes('ufw allow OpenSSH'), true);
  assert.equal(dryOut.includes('npm ci --include=dev'), true);
  assert.equal(dryOut.includes('VPS Prerequisites Ready!'), true);

  // Unknown option returns non-zero cleanly
  const bad = spawnSync(bash, [SCRIPT_PATH, '--definitely-invalid-flag'], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.equal((bad.stderr || bad.stdout).includes('Unknown option'), true);
});
