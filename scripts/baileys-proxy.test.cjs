const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const cjsAxios = require('axios');

const {
  configureAxiosInstanceForProxy,
  ensureBaileysProxyEnvironment,
  getBaileysSocketAxiosOptions,
  isProxyHostAuthorityMismatchError,
  shouldDisableAxiosProxy,
  _resetBaileysProxyStateForTests,
} = require('../dist/core/baileys-proxy');

test('shouldDisableAxiosProxy detects Hatch egress proxies, NODE_USE_ENV_PROXY, and overrides', () => {
  assert.equal(shouldDisableAxiosProxy({}), false);
  assert.equal(shouldDisableAxiosProxy({ HTTPS_PROXY: 'http://127.0.0.1:8888' }), false);
  assert.equal(shouldDisableAxiosProxy({ HTTPS_PROXY: 'http://hatch-egress-proxy:3128' }), true);
  assert.equal(shouldDisableAxiosProxy({ http_proxy: 'http://corp.egress-proxy:3128' }), true);
  assert.equal(shouldDisableAxiosProxy({ NODE_USE_ENV_PROXY: '1' }), true);
  assert.equal(
    shouldDisableAxiosProxy({
      HTTPS_PROXY: 'http://hatch-egress-proxy:3128',
      BAILEYS_DISABLE_AXIOS_PROXY: 'false',
    }),
    false
  );
  assert.equal(shouldDisableAxiosProxy({ BAILEYS_DISABLE_AXIOS_PROXY: 'true' }), true);
});

test('isProxyHostAuthorityMismatchError matches Hatch Host-authority error and ignores unrelated errors', () => {
  const exactErr = new TypeError(
    "The property 'Host in options.headers' must match the request authority (hatch-egress-proxy:3128). Received 'mmg.whatsapp.net'"
  );
  assert.equal(isProxyHostAuthorityMismatchError(exactErr), true);

  const wrappedErr = new Error('upload failed', { cause: exactErr });
  assert.equal(isProxyHostAuthorityMismatchError(wrappedErr), true);

  assert.equal(isProxyHostAuthorityMismatchError(new Error('connect ECONNREFUSED 127.0.0.1:443')), false);
});

test('ensureBaileysProxyEnvironment patches both CommonJS and ESM axios instances used by Baileys', async () => {
  _resetBaileysProxyStateForTests();
  const prevCjsProxy = cjsAxios.defaults.proxy;
  const esmMod = await import('axios');
  const esmAxios = esmMod.default;
  const prevEsmProxy = esmAxios.defaults.proxy;

  try {
    const res = await ensureBaileysProxyEnvironment({
      HTTPS_PROXY: 'http://hatch-egress-proxy:3128',
    });

    assert.equal(res.proxyDisabled, true);
    assert.equal(res.patchedCjs, true);
    assert.equal(res.patchedEsm, true);
    assert.equal(cjsAxios.defaults.proxy, false);
    assert.equal(esmAxios.defaults.proxy, false);
    assert.deepEqual(
      getBaileysSocketAxiosOptions({ HTTPS_PROXY: 'http://hatch-egress-proxy:3128' }),
      { proxy: false }
    );
  } finally {
    cjsAxios.defaults.proxy = prevCjsProxy;
    esmAxios.defaults.proxy = prevEsmProxy;
    _resetBaileysProxyStateForTests();
  }
});

test('configured axios adapter forces proxy=false for local HTTP calls under Hatch proxy env', async () => {
  _resetBaileysProxyStateForTests();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          method: req.method,
          hostHeader: req.headers.host || '',
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();

  try {
    const instance = cjsAxios.create();
    const patched = configureAxiosInstanceForProxy(instance, () => ({
      HTTPS_PROXY: 'http://hatch-egress-proxy:3128',
      HTTP_PROXY: 'http://hatch-egress-proxy:3128',
    }));
    assert.equal(patched, true);
    assert.equal(instance.defaults.proxy, false);

    const response = await instance.post(`http://127.0.0.1:${address.port}/mms/image`, 'encrypted-bytes', {
      headers: { Origin: 'https://web.whatsapp.com' },
    });

    assert.equal(response.status, 200);
    assert.equal(response.data.method, 'POST');
    assert.equal(response.data.body, 'encrypted-bytes');
    assert.equal(response.data.hostHeader, `127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    _resetBaileysProxyStateForTests();
  }
});

test('fallback adapter retries once with proxy=false, clean headers, and intact ReadStream on host authority error', async () => {
  _resetBaileysProxyStateForTests();

  const tempFile = path.join(os.tmpdir(), `baileys-proxy-test-${Date.now()}.bin`);
  fs.writeFileSync(tempFile, Buffer.from('hello-sound-sticker-payload'));

  const seenCalls = [];
  const fakeInstance = {
    AxiosHeaders: cjsAxios.AxiosHeaders,
    defaults: {
      proxy: undefined,
      adapter: async (config) => {
        const bodyData =
          config.data && typeof config.data.on === 'function'
            ? await new Promise((resolve, reject) => {
                const parts = [];
                config.data.on('data', (c) => parts.push(c));
                config.data.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
                config.data.on('error', reject);
              })
            : config.data;

        seenCalls.push({
          proxy: config.proxy,
          headers: config.headers?.toJSON ? config.headers.toJSON() : config.headers,
          bodyData,
        });

        if (config.proxy !== false) {
          throw new TypeError(
            "The property 'Host in options.headers' must match the request authority (hatch-egress-proxy:3128). Received 'mmg.whatsapp.net'"
          );
        }

        return { status: 200, data: { ok: true, received: bodyData } };
      },
    },
    getAdapter(adapter) {
      return adapter;
    },
  };

  try {
    configureAxiosInstanceForProxy(fakeInstance, () => ({}));
    assert.equal(fakeInstance.defaults.proxy, undefined);

    const headers = new cjsAxios.AxiosHeaders({
      Host: 'mmg.whatsapp.net',
      'Proxy-Authorization': 'Basic dGVzdDp0ZXN0',
      Origin: 'https://web.whatsapp.com',
    });

    const result = await fakeInstance.defaults.adapter({
      url: 'https://mmg.whatsapp.net/mms/image/abc',
      method: 'post',
      headers,
      data: fs.createReadStream(tempFile),
    });

    assert.equal(result.status, 200);
    assert.equal(result.data.received, 'hello-sound-sticker-payload');
    assert.equal(fakeInstance.defaults.proxy, false);
    assert.equal(seenCalls.length, 2);
    assert.equal(seenCalls[0].proxy, undefined);
    assert.equal(seenCalls[1].proxy, false);
    assert.equal(seenCalls[1].headers.Host, undefined);
    assert.equal(seenCalls[1].headers.host, undefined);
    assert.equal(seenCalls[1].headers['Proxy-Authorization'], undefined);
    assert.equal(seenCalls[1].headers.Origin, 'https://web.whatsapp.com');
  } finally {
    fs.rmSync(tempFile, { force: true });
    _resetBaileysProxyStateForTests();
  }
});
