const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../dist/config').default;
const {
  buildPublicPackUrl,
  resolveRemotePackId,
  syncPackWithWebsite,
} = require('../dist/services/pack-website-sync');
const { ReminderService } = require('../dist/services/reminders');
const { StatusCommand } = require('../dist/commands/core-extra');

test('resolveRemotePackId preserves clean pack IDs for bot owner and scopes third-party IDs', () => {
  const prevOwner = config.OWNER_NUMBER;
  try {
    config.OWNER_NUMBER = '+6281339990411';
    assert.equal(resolveRemotePackId({ id: 'anime', name: 'Anime', stickers: [] }, '6281339990411'), 'anime');
    assert.equal(resolveRemotePackId({ id: 'anime', name: 'Anime', stickers: [] }, '6285112345678'), 'anime-5678');
    assert.equal(resolveRemotePackId({ id: 'anime', name: 'Anime', remoteId: 'custom-id', stickers: [] }, '6285112345678'), 'custom-id');
  } finally {
    config.OWNER_NUMBER = prevOwner;
  }
});

test('syncPackWithWebsite creates metadata, uploads missing stickers, prunes removed remote stickers, and skips unchanged ones', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-sync-unit-'));
  const prevBase = config.WEBSITE_PACK_API_BASE_URL;
  const prevToken = config.WEBSITE_PACK_API_TOKEN;
  const prevPublic = config.PUBLIC_PACK_WEBSITE_URL;
  const prevFetch = globalThis.fetch;

  const calls = [];
  config.WEBSITE_PACK_API_BASE_URL = 'https://example.test/api';
  config.WEBSITE_PACK_API_TOKEN = 'test-pack-token';
  config.PUBLIC_PACK_WEBSITE_URL = 'https://example.test/#/stickers';

  fs.writeFileSync(path.join(tmpDir, 's1.webp'), Buffer.from('webp-1'));
  fs.writeFileSync(path.join(tmpDir, 's2.webp'), Buffer.from('webp-2'));

  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), method, headers: init.headers, body });

    if (method === 'POST' && url === 'https://example.test/api/bot/packs') {
      return new Response(JSON.stringify({ ok: true, pack: { id: body.id } }), { status: 201 });
    }
    if (method === 'GET' && url === `https://example.test/api/packs/${encodeURIComponent(calls[0].body.id)}`) {
      return new Response(
        JSON.stringify({ ok: true, pack: { stickers: [{ id: 's1' }, { id: 'stale-remote' }] } }),
        { status: 200 }
      );
    }
    if (method === 'POST' && String(url).endsWith('/stickers')) {
      return new Response(
        JSON.stringify({ ok: true, sticker: { fileUrl: `/api/sticker-media/${body.id}.webp` } }),
        { status: 201 }
      );
    }
    if (method === 'DELETE' && String(url).endsWith('/stickers/stale-remote')) {
      return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  try {
    const pack = {
      id: 'my-pack',
      name: 'My Pack',
      category: 'Memes',
      stickers: [
        { id: 's1', label: 'Existing', tags: ['a'], fileName: 's1.webp', bytes: 6, remoteSynced: true },
        { id: 's2', label: 'New One', tags: ['b'], fileName: 's2.webp', bytes: 6 },
      ],
    };

    const result = await syncPackWithWebsite(
      { displayName: 'Tester', phoneNumber: '62811111111' },
      pack,
      tmpDir
    );

    assert.equal(result.uploadedCount, 1);
    assert.equal(result.removedCount, 1);
    assert.equal(result.totalStickers, 2);
    assert.equal(pack.stickers[1].remoteSynced, true);
    assert.equal(pack.stickers[1].remoteFileUrl, '/api/sticker-media/s2.webp');
    assert.equal(buildPublicPackUrl(result.remoteId), `https://example.test/#/stickers/${encodeURIComponent(result.remoteId)}`);
    assert.equal(calls[0].headers.authorization, 'Bearer test-pack-token');
    assert.equal(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/stale-remote')), true);
  } finally {
    globalThis.fetch = prevFetch;
    config.WEBSITE_PACK_API_BASE_URL = prevBase;
    config.WEBSITE_PACK_API_TOKEN = prevToken;
    config.PUBLIC_PACK_WEBSITE_URL = prevPublic;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ReminderService invokes persistence hooks cleanly on add, deliver, and cancel', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-hooks-test-'));
  const events = [];
  try {
    const service = new ReminderService(path.join(tmpDir, 'reminders.json'));
    service.setPersistenceHooks({
      onSave: (r) => events.push(['save', r.id]),
      onSent: (id) => events.push(['sent', id]),
      onCancel: (id) => events.push(['cancel', id]),
    });

    const due = service.add({
      chatJid: '123@s.whatsapp.net',
      ownerId: '123',
      ownerJid: '123@s.whatsapp.net',
      text: 'Hydrate check',
      dueAt: Date.now() + 5000,
    });
    const toCancel = service.add({
      chatJid: '123@s.whatsapp.net',
      ownerId: '123',
      ownerJid: '123@s.whatsapp.net',
      text: 'Cancel me',
      dueAt: Date.now() + 5000,
    });

    assert.equal(service.cancel(toCancel.id, '123@s.whatsapp.net', '123'), true);
    service.start({ sendMessage: async () => ({}) });
    await service.deliverDue(due.dueAt + 100);
    service.stop();

    assert.deepEqual(events, [
      ['save', due.id],
      ['save', toCancel.id],
      ['cancel', toCancel.id],
      ['sent', due.id],
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StatusCommand reports live integration health rather than static labels', async () => {
  const replies = [];
  await StatusCommand.execute({
    reply: async (text) => replies.push(text),
  });
  assert.equal(replies.length, 1);
  assert.match(replies[0], /Live Integration Health:/);
  assert.match(replies[0], /PostgreSQL:/);
  assert.match(replies[0], /Media & Tools:/);
  assert.match(replies[0], /Pack Website:/);
});
