const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MessageContentStore,
  TtlCacheStore,
  normalizeOutgoingSelfJid,
} = require('../dist/core/baileys-session-store');

test('TtlCacheStore stores values, evicts oldest past maxEntries, and expires entries', async () => {
  const cache = new TtlCacheStore(40, 2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), 2);

  // Setting 'c' must evict oldest ('a')
  cache.set('c', 3);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b'), 2);
  assert.equal(cache.get('c'), 3);

  cache.del('b');
  assert.equal(cache.get('b'), undefined);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(cache.get('c'), undefined);

  cache.set('d', 4);
  cache.flushAll();
  assert.equal(cache.get('d'), undefined);
});

test('MessageContentStore resolves messages by exact key, device-normalized JID, and retry ID fallback', () => {
  const store = new MessageContentStore(2);
  const firstMsg = { conversation: '*Bot Uptime*\n1m 2s' };
  const secondMsg = { conversation: 'pong' };
  const thirdMsg = { extendedTextMessage: { text: 'third' } };

  store.remember({
    key: { remoteJid: '6281339990411:0@s.whatsapp.net', id: 'MSG_1', fromMe: true },
    message: firstMsg,
  });

  // Exact match
  assert.deepEqual(store.get({ remoteJid: '6281339990411:0@s.whatsapp.net', id: 'MSG_1' }), firstMsg);
  // Device-stripped normalized match
  assert.deepEqual(store.get({ remoteJid: '6281339990411@s.whatsapp.net', id: 'MSG_1' }), firstMsg);
  // Cross-addressing fallback (e.g. retry receipt received over @lid while sent over PN)
  assert.deepEqual(store.get({ remoteJid: '175183545520277@lid', id: 'MSG_1' }), firstMsg);

  store.rememberRaw({ remoteJid: '120363415350969851@g.us', id: 'MSG_2' }, secondMsg);
  store.remember({
    key: { remoteJid: '241334313033791@lid', id: 'MSG_3', fromMe: false },
    message: thirdMsg,
  });

  // Capacity bound (2) evicted MSG_1
  assert.equal(store.get({ remoteJid: '6281339990411@s.whatsapp.net', id: 'MSG_1' }), undefined);
  assert.deepEqual(store.get({ id: 'MSG_2' }), secondMsg);
  assert.deepEqual(store.get({ remoteJid: '241334313033791@lid', id: 'MSG_3' }), thirdMsg);

  store.clear();
  assert.equal(store.get({ id: 'MSG_2' }), undefined);
});

test('normalizeOutgoingSelfJid rewrites own LID to own normalized PN while preserving other chats', () => {
  const me = {
    id: '6281339990411:74@s.whatsapp.net',
    lid: '175183545520277:74@lid',
  };

  assert.equal(normalizeOutgoingSelfJid('175183545520277@lid', me), '6281339990411@s.whatsapp.net');
  assert.equal(normalizeOutgoingSelfJid('175183545520277:0@lid', me), '6281339990411@s.whatsapp.net');
  assert.equal(normalizeOutgoingSelfJid('6281339990411@s.whatsapp.net', me), '6281339990411@s.whatsapp.net');
  assert.equal(normalizeOutgoingSelfJid('241334313033791@lid', me), '241334313033791@lid');
  assert.equal(normalizeOutgoingSelfJid('120363415350969851@g.us', me), '120363415350969851@g.us');
  assert.equal(normalizeOutgoingSelfJid('175183545520277@lid', { id: '6281339990411:74@s.whatsapp.net' }), '175183545520277@lid');
});
