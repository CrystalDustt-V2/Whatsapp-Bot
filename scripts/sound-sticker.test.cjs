const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { proto } = require('@whiskeysockets/baileys');

const {
  ensureSoundStickerProtoPatch,
  extractStickerAndAudio,
  registerPendingSoundSticker,
  unregisterPendingSoundSticker,
} = require('../dist/services/sound-sticker-proto');
const { StickerMetadataManager } = require('../dist/services/sticker-engine/metadata');
const { resolveMediaBinary } = require('../dist/services/sticker-engine/rendering/animated');
const {
  NoAudioTrackError,
  createSoundStickerFromVideo,
  sendSoundSticker,
} = require('../dist/services/sticker-engine/sound-sticker');

test('sound-sticker-proto round-trips pending stickerMessage into field 134 + fields 24/25/26 without dropping top-level stickerMessage before encode', () => {
  ensureSoundStickerProtoPatch();

  const msg = proto.Message.fromObject({
    stickerMessage: {
      url: 'https://mmg.whatsapp.net/v/sticker',
      directPath: '/v/sticker',
      mimetype: 'image/webp',
      width: 512,
      height: 512,
      isAnimated: true,
      fileSha256: Buffer.alloc(32, 1),
      fileEncSha256: Buffer.alloc(32, 2),
      mediaKey: Buffer.alloc(32, 3),
      fileLength: 1024,
    },
  });

  const entry = registerPendingSoundSticker(msg.stickerMessage, {
    audioMessage: {
      url: 'https://mmg.whatsapp.net/v/audio',
      directPath: '/v/audio',
      mimetype: 'audio/ogg; codecs=opus',
      seconds: 3,
      ptt: false,
      fileSha256: Buffer.alloc(32, 4),
      fileEncSha256: Buffer.alloc(32, 5),
      mediaKey: Buffer.alloc(32, 6),
      fileLength: 512,
    },
    premium: 0,
    emojis: '🔊',
  });

  try {
    // Top-level stickerMessage stays visible so Baileys getMediaType returns 'sticker'.
    assert.ok(msg.stickerMessage);

    const wireBytes = proto.Message.encode(msg).finish();
    const decoded = proto.Message.decode(wireBytes);

    assert.equal(Boolean(decoded.stickerMessage), false);
    assert.ok(decoded.audioStickerMessage?.message?.stickerMessage);

    const extracted = extractStickerAndAudio(decoded);
    assert.ok(extracted);
    assert.equal(extracted.sticker.premium, 0);
    assert.equal(extracted.sticker.emojis, '🔊');
    assert.equal(extracted.audio?.url, 'https://mmg.whatsapp.net/v/audio');
    assert.equal(extracted.audio?.ptt, false);
    assert.equal(extracted.audio?.seconds, 3);
  } finally {
    unregisterPendingSoundSticker(msg.stickerMessage, entry);
  }
});

test('StickerMetadataManager.prepareSoundStickerWebp wraps static WebP as 1-frame animated WebP with sound-sha256 EXIF', async () => {
  const manager = new StickerMetadataManager();
  const staticWebp = await sharp({
    create: { width: 512, height: 512, channels: 4, background: { r: 24, g: 180, b: 120, alpha: 1 } },
  })
    .webp({ quality: 80 })
    .toBuffer();

  const result = await manager.prepareSoundStickerWebp(staticWebp, {
    packName: 'Sound Pack',
    author: 'CrystalDust',
    emojis: ['🔊'],
    soundSha256: 'test-sound-sha256-b64==',
  });

  assert.equal(result.toString('ascii', 0, 4), 'RIFF');
  assert.equal(result.toString('ascii', 8, 12), 'WEBP');
  assert.equal(result.includes(Buffer.from('VP8X')), true);
  assert.equal(result.includes(Buffer.from('ANIM')), true);
  assert.equal(result.includes(Buffer.from('ANMF')), true);
  assert.equal(result.includes(Buffer.from('EXIF')), true);

  const meta = await sharp(result, { animated: true }).metadata();
  assert.equal(meta.width, 512);
  assert.equal(meta.pageHeight || meta.height, 512);

  const exif = manager.extractExifJson(result);
  assert.equal(exif?.['sticker-pack-name'], 'Sound Pack');
  assert.equal(exif?.['sticker-pack-publisher'], 'CrystalDust');
  assert.deepEqual(exif?.emojis, ['🔊']);
  assert.equal(exif?.['sound-sha256'], 'test-sound-sha256-b64==');
});

test('createSoundStickerFromVideo produces <500KB 512x512 animated WebP + OGG/Opus audio and sendSoundSticker relays field 134', async (t) => {
  const ffmpeg = resolveMediaBinary('ffmpeg', process.env.FFMPEG_PATH);
  try {
    execFileSync(ffmpeg, ['-version'], { stdio: 'ignore' });
  } catch {
    t.skip('ffmpeg not installed in PATH/.local/bin');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssticker-unit-'));
  const mp4AudioPath = path.join(tmpDir, 'with-audio.mp4');
  const mp4SilentPath = path.join(tmpDir, 'silent.mp4');

  try {
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:d=2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', mp4AudioPath,
      ],
      { stdio: 'ignore' }
    );
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=10:d=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', mp4SilentPath,
      ],
      { stdio: 'ignore' }
    );

    const mp4Buf = fs.readFileSync(mp4AudioPath);
    const silentBuf = fs.readFileSync(mp4SilentPath);

    await assert.rejects(() => createSoundStickerFromVideo(silentBuf, 'mp4'), NoAudioTrackError);

    const generated = await createSoundStickerFromVideo(mp4Buf, 'mp4', {
      packName: 'UnitSound',
      author: 'Tester',
      emojis: ['🔊'],
    });

    assert.equal(generated.isAnimated, true);
    assert.equal(generated.stickerBuffer.length <= 480 * 1024, true, 'WebP must stay strictly under 500 KB');
    assert.equal(generated.audioBuffer.toString('ascii', 0, 4), 'OggS');
    assert.equal(generated.seconds >= 1 && generated.seconds <= 10, true);
    assert.equal(generated.waveform.length, 64);

    const manager = new StickerMetadataManager();
    const exif = manager.extractExifJson(generated.stickerBuffer);
    const expectedSha = crypto.createHash('sha256').update(generated.audioBuffer).digest('base64');
    assert.equal(exif?.['sound-sha256'], expectedSha);

    // End-to-end sendSoundSticker relay check with mocked Baileys socket upload + relayMessage
    const uploadCalls = [];
    let relayedWireBytes = null;
    let relayedMessageHasTopLevelSticker = false;
    let relayedAttrs = null;

    const mockSocket = {
      user: { id: '62811111111:1@s.whatsapp.net' },
      waUploadToServer: async (_filePath, opts) => {
        uploadCalls.push(opts.mediaType);
        return {
          mediaUrl: `https://mmg.whatsapp.net/${opts.mediaType}`,
          directPath: `/${opts.mediaType}`,
        };
      },
      relayMessage: async (_jid, messageContent, opts) => {
        relayedMessageHasTopLevelSticker = Boolean(messageContent?.stickerMessage);
        relayedAttrs = opts.additionalAttributes;
        relayedWireBytes = proto.Message.encode(messageContent).finish();
        return opts.messageId;
      },
    };

    await sendSoundSticker(mockSocket, '62899999999@s.whatsapp.net', {
      stickerWebp: generated.stickerBuffer,
      audioOgg: generated.audioBuffer,
      seconds: generated.seconds,
      waveform: generated.waveform,
      isAnimated: true,
      emojis: ['🔊'],
    });

    assert.equal(uploadCalls.includes('sticker'), true);
    assert.equal(uploadCalls.includes('audio'), true);
    assert.equal(relayedMessageHasTopLevelSticker, true);
    assert.equal(relayedAttrs?.mediatype, 'sticker');
    assert.ok(relayedWireBytes);

    const decoded = proto.Message.decode(relayedWireBytes);
    const extracted = extractStickerAndAudio(decoded);
    assert.ok(extracted);
    assert.equal(extracted.sticker.emojis, '🔊');
    assert.equal(extracted.audio?.ptt, false);
    assert.equal(extracted.audio?.url, 'https://mmg.whatsapp.net/audio');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
