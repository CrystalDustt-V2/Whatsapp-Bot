const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../dist/config').default;
const mediaCache = require('../dist/services/media-cache').default;
const {
  extractYouTubeVideoId,
  getInvidiousInstances,
  getYouTubeFallbackOrder,
  isYouTubeUrl,
  searchYouTubeFallback,
  downloadPipedMedia,
  downloadInvidiousMedia,
} = require('../dist/services/yt-fallback-downloader');
const downloader = require('../dist/services/tiktok-downloader');

test('extractYouTubeVideoId and isYouTubeUrl handle standard, short, shorts, music, and non-YouTube URLs', () => {
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?si=xyz'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeVideoId('https://youtube.com/shorts/AbCdEfGhIjk'), 'AbCdEfGhIjk');
  assert.equal(extractYouTubeVideoId('https://music.youtube.com/watch?v=12345678901'), '12345678901');
  assert.equal(isYouTubeUrl('https://www.youtube.com/embed/12345678901'), true);

  assert.equal(extractYouTubeVideoId('https://www.tiktok.com/@user/video/71234567890'), null);
  assert.equal(isYouTubeUrl('https://soundcloud.com/artist/track'), false);
  assert.equal(isYouTubeUrl('not-a-url'), false);
});

test('getYouTubeFallbackOrder parses custom order and restores default when empty', () => {
  const prevOrder = config.YT_FALLBACK_ORDER;
  try {
    config.YT_FALLBACK_ORDER = ' invidious, PIPED , cobalt ';
    assert.deepEqual(getYouTubeFallbackOrder(), ['invidious', 'piped', 'cobalt']);

    config.YT_FALLBACK_ORDER = '   ';
    assert.deepEqual(getYouTubeFallbackOrder(), ['cobalt', 'piped', 'invidious']);
  } finally {
    config.YT_FALLBACK_ORDER = prevOrder;
  }
});

test('searchYouTubeFallback respects YT_FALLBACK_ORDER and normalizes Piped and Invidious results', async () => {
  const prevEnabled = config.YT_FALLBACK_ENABLED;
  const prevOrder = config.YT_FALLBACK_ORDER;
  const prevPiped = config.PIPED_INSTANCES;
  const prevInvidious = config.INVIDIOUS_INSTANCES;
  const prevFetch = globalThis.fetch;

  const hitUrls = [];
  config.YT_FALLBACK_ENABLED = true;
  config.PIPED_INSTANCES = 'https://piped.unit.test';
  config.INVIDIOUS_INSTANCES = 'https://inv.unit.test';

  globalThis.fetch = async (url) => {
    const u = String(url);
    hitUrls.push(u);
    if (u.startsWith('https://raw.githubusercontent.com/TeamPiped/')) {
      return new Response('', { status: 200 });
    }
    if (u.startsWith('https://api.invidious.io/instances.json')) {
      return new Response(JSON.stringify([
        ['inv.dir.test', { type: 'https', api: true, monitor: { down: false }, uri: 'https://inv.dir.test' }],
        ['inv.down.test', { type: 'https', api: true, monitor: { down: true }, uri: 'https://inv.down.test' }],
      ]), { status: 200 });
    }
    if (u.startsWith('https://piped.unit.test/search')) {
      return new Response(JSON.stringify({
        items: [{ url: '/watch?v=piped123456', title: 'Piped Song', uploaderName: 'PipedArtist', duration: 125 }],
      }), { status: 200 });
    }
    if (u.startsWith('https://inv.unit.test/api/v1/search')) {
      return new Response(JSON.stringify([
        { videoId: 'invid123456', title: 'Invidious Song', author: 'InvArtist', lengthSeconds: 185 },
      ]), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    config.YT_FALLBACK_ORDER = 'invidious,piped,cobalt';
    const invResults = await searchYouTubeFallback('creative control', 3);
    assert.equal(invResults.length, 1);
    assert.equal(invResults[0].extractor, 'invidious');
    assert.equal(invResults[0].title, 'Invidious Song');
    assert.equal(invResults[0].duration, '3:05');

    const discovered = await getInvidiousInstances();
    assert.equal(discovered.includes('https://inv.dir.test'), true);
    assert.equal(discovered.includes('https://inv.down.test'), false);

    config.YT_FALLBACK_ORDER = 'piped,invidious';
    const pipedResults = await searchYouTubeFallback('creative control', 3);
    assert.equal(pipedResults.length, 1);
    assert.equal(pipedResults[0].extractor, 'piped');
    assert.equal(pipedResults[0].webpageUrl, 'https://www.youtube.com/watch?v=piped123456');
    assert.equal(hitUrls.some((u) => u.includes('/search?q=')), true);
  } finally {
    config.YT_FALLBACK_ENABLED = prevEnabled;
    config.YT_FALLBACK_ORDER = prevOrder;
    config.PIPED_INSTANCES = prevPiped;
    config.INVIDIOUS_INSTANCES = prevInvidious;
    globalThis.fetch = prevFetch;
  }
});

test('downloadPipedMedia skips LBRY/HLS streams, downloads audio/mp4 & muxed video/mp4, and enforces duration cap', async () => {
  const prevPiped = config.PIPED_INSTANCES;
  const prevTimeout = config.YT_FALLBACK_TIMEOUT_MS;
  const prevFetch = globalThis.fetch;

  config.PIPED_INSTANCES = 'https://piped.unit.test';
  config.YT_FALLBACK_TIMEOUT_MS = 10000;

  let currentModeDuration = 210;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('https://raw.githubusercontent.com/TeamPiped/')) {
      return new Response('', { status: 200 });
    }
    if (u === 'https://piped.unit.test/streams/AbCdEfGhIjk') {
      return new Response(JSON.stringify({
        title: 'Test Track',
        uploader: 'Test Channel',
        duration: currentModeDuration,
        audioStreams: [
          { url: 'https://cdn.test/audio.webm', mimeType: 'audio/webm', bitrate: 160000, contentLength: 16 },
          { url: 'https://cdn.test/audio.m4a', mimeType: 'audio/mp4', bitrate: 128000, contentLength: 12 },
        ],
        videoStreams: [
          { url: 'https://cdn.test/lbry', quality: 'LBRY', format: 'LBRY', videoOnly: false },
          { url: 'https://cdn.test/hls.m3u8', quality: '720p', format: 'HLS', mimeType: 'application/x-mpegurl', videoOnly: false },
          { url: 'https://cdn.test/video-360.mp4', quality: '360p', format: 'MPEG_4', mimeType: 'video/mp4', videoOnly: false },
        ],
      }), { status: 200 });
    }
    if (u === 'https://cdn.test/audio.m4a') {
      return new Response(Buffer.from('fake-m4a-bytes'), {
        status: 200,
        headers: { 'content-type': 'audio/mp4', 'content-length': '14' },
      });
    }
    if (u === 'https://cdn.test/video-360.mp4') {
      return new Response(Buffer.from('fake-mp4-video'), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': '14' },
      });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  try {
    const audio = await downloadPipedMedia('https://www.youtube.com/watch?v=AbCdEfGhIjk', 'audio');
    assert.ok(audio);
    assert.equal(audio.mimetype, 'audio/mp4');
    assert.equal(audio.buffer.toString(), 'fake-m4a-bytes');
    assert.equal(audio.info?.extractor, 'piped');

    const video = await downloadPipedMedia('https://www.youtube.com/watch?v=AbCdEfGhIjk', 'video');
    assert.ok(video);
    assert.equal(video.mimetype, 'video/mp4');
    assert.equal(video.buffer.toString(), 'fake-mp4-video');

    currentModeDuration = 1200; // 20 mins > 15m video limit
    await assert.rejects(
      () => downloadPipedMedia('https://www.youtube.com/watch?v=AbCdEfGhIjk', 'video'),
      /duration exceeds/i
    );
  } finally {
    config.PIPED_INSTANCES = prevPiped;
    config.YT_FALLBACK_TIMEOUT_MS = prevTimeout;
    globalThis.fetch = prevFetch;
  }
});

test('downloadInvidiousMedia downloads adaptive audio and muxed video streams cleanly', async () => {
  const prevInvidious = config.INVIDIOUS_INSTANCES;
  const prevFetch = globalThis.fetch;

  config.INVIDIOUS_INSTANCES = 'https://inv.unit.test';
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('https://api.invidious.io/instances.json')) {
      return new Response('[]', { status: 200 });
    }
    if (u === 'https://inv.unit.test/api/v1/videos/ZyXwVuTsRqP') {
      return new Response(JSON.stringify({
        title: 'Inv Track',
        author: 'Inv Author',
        lengthSeconds: 95,
        adaptiveFormats: [
          { url: 'https://cdn.test/inv-audio.m4a', type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: '128000', clen: '15' },
        ],
        formatStreams: [
          { url: 'https://cdn.test/inv-video.mp4', type: 'video/mp4; codecs="avc1"', qualityLabel: '360p' },
        ],
      }), { status: 200 });
    }
    if (u === 'https://cdn.test/inv-audio.m4a') {
      return new Response(Buffer.from('inv-audio-bytes'), {
        status: 200,
        headers: { 'content-type': 'audio/mp4' },
      });
    }
    if (u === 'https://cdn.test/inv-video.mp4') {
      return new Response(Buffer.from('inv-video-bytes'), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  try {
    const audio = await downloadInvidiousMedia('https://youtu.be/ZyXwVuTsRqP', 'audio');
    assert.ok(audio);
    assert.equal(audio.mimetype, 'audio/mp4');
    assert.equal(audio.buffer.toString(), 'inv-audio-bytes');
    assert.equal(audio.info?.extractor, 'invidious');

    const video = await downloadInvidiousMedia('https://youtu.be/ZyXwVuTsRqP', 'video');
    assert.ok(video);
    assert.equal(video.mimetype, 'video/mp4');
    assert.equal(video.buffer.toString(), 'inv-video-bytes');
  } finally {
    config.INVIDIOUS_INSTANCES = prevInvidious;
    globalThis.fetch = prevFetch;
  }
});

test('downloadYtDlpAudioFile orchestrates configured fallback order on yt-dlp failure and skips Piped/Invidious on non-YouTube URLs', async () => {
  const prevYtDlpPath = process.env.YT_DLP_PATH;
  const prevCobaltEnabled = config.COBALT_FALLBACK_ENABLED;
  const prevYtEnabled = config.YT_FALLBACK_ENABLED;
  const prevOrder = config.YT_FALLBACK_ORDER;
  const prevPiped = config.PIPED_INSTANCES;
  const prevInvidious = config.INVIDIOUS_INSTANCES;
  const prevFetch = globalThis.fetch;

  const ytUrl = 'https://www.youtube.com/watch?v=FallbackT11';
  const ttUrl = 'https://www.tiktok.com/@creator/video/987654321';
  const requestedUrls = [];

  process.env.YT_DLP_PATH = process.execPath;
  config.COBALT_FALLBACK_ENABLED = false;
  config.YT_FALLBACK_ENABLED = true;
  config.YT_FALLBACK_ORDER = 'cobalt,invidious,piped';
  config.PIPED_INSTANCES = 'https://piped.unit.test';
  config.INVIDIOUS_INSTANCES = 'https://inv.unit.test';

  globalThis.fetch = async (url) => {
    const u = String(url);
    requestedUrls.push(u);
    if (u.startsWith('https://api.invidious.io/instances.json')) return new Response('[]', { status: 200 });
    if (u.startsWith('https://raw.githubusercontent.com/TeamPiped/')) return new Response('', { status: 200 });
    if (u === 'https://inv.unit.test/api/v1/videos/FallbackT11') {
      return new Response(JSON.stringify({
        title: 'Fallback Inv',
        author: 'Artist',
        lengthSeconds: 60,
        adaptiveFormats: [
          { url: 'https://cdn.test/fallback-inv.m4a', type: 'audio/mp4', bitrate: '128000', clen: '12' },
        ],
        formatStreams: [],
      }), { status: 200 });
    }
    if (u === 'https://cdn.test/fallback-inv.m4a') {
      return new Response(Buffer.from('fallback-inv'), { status: 200, headers: { 'content-type': 'audio/mp4' } });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  try {
    const audio = await downloader.downloadYtDlpAudioFile(ytUrl);
    assert.equal(audio.buffer.toString(), 'fallback-inv');
    assert.equal(audio.info?.extractor, 'invidious');
    assert.equal(requestedUrls.some((u) => u.includes('piped.unit.test')), false);
    assert.equal(requestedUrls.some((u) => u.includes('/FallbackT11')), true);

    requestedUrls.length = 0;
    mediaCache.clear?.();
    await assert.rejects(() => downloader.downloadYtDlpAudioFile(ttUrl));
    assert.equal(requestedUrls.length, 0);
  } finally {
    if (prevYtDlpPath === undefined) delete process.env.YT_DLP_PATH;
    else process.env.YT_DLP_PATH = prevYtDlpPath;
    config.COBALT_FALLBACK_ENABLED = prevCobaltEnabled;
    config.YT_FALLBACK_ENABLED = prevYtEnabled;
    config.YT_FALLBACK_ORDER = prevOrder;
    config.PIPED_INSTANCES = prevPiped;
    config.INVIDIOUS_INSTANCES = prevInvidious;
    globalThis.fetch = prevFetch;
  }
});
