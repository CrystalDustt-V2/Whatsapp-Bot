import { formatFailed, formatUsageError } from '../../core/response-formatter';
import { normalizeHttpUrl } from '../../services/network-tools';
import {
  NoAudioTrackError,
  sendSoundSticker,
  transcodeToStickerOpus,
} from '../../services/sticker-engine/sound-sticker';
import { measureAnimatedWebpDurationMs } from '../../services/sticker-engine/rendering/animated';
import {
  downloadYtDlpAudioFile,
  downloadYtDlpVideoFile,
  searchAndDownloadYtDlpAudio,
} from '../../services/tiktok-downloader';
import { formatTtsErrorMessage, generateSpeech } from '../../services/tts-service';
import { BotContext, Command, CommandCategory } from '../../types';
import {
  downloadOwnMediaFromContext,
  downloadQuotedMediaFromContext,
  MediaSizeError,
  type DownloadedMedia,
} from '../media/helpers';
import {
  buildVisualStickerWebp,
  parseStickerFlags,
  type ParsedStickerOptions,
} from './options';

const MAX_SOUND_STICKER_INPUT_BYTES = 15 * 1024 * 1024;

function extractFirstUrl(text: string): string | null {
  const match = text.match(/https?:\/\/\S+/i);
  return match ? normalizeHttpUrl(match[0]) : null;
}

function sendSoundStickerHelp(): string {
  return [
    `🔊 *Sticker With Sound Maker*`,
    ``,
    `Create WhatsApp stickers with embedded audio (tap-to-play)!`,
    ``,
    `*Ways to create one:*`,
    `• Reply to a *video* with \`.ssticker\` (or send video with caption \`.ssticker\`)`,
    `• Send an *image* with caption \`.ssticker\` while replying to an *audio / voice note*`,
    `• Reply to an *image/video/sticker* with \`.ssticker --tts "Bro what?!"\``,
    `• Reply to an *image/video/sticker* with \`.ssticker --search "vine boom"\``,
    `• Reply to an *image/sticker* with \`.ssticker <video/music link>\``,
    `• Send \`.ssticker <TikTok / Reels / Shorts / YouTube URL>\``,
    ``,
    `*Audio & Clip Flags:*`,
    `• \`--tts "text"\` : Generate spoken TTS voice audio`,
    `• \`--search "query"\` / \`--song "query"\` : Search & attach YouTube/SoundCloud audio`,
    `• \`--bass\` / \`--nightcore\` / \`--reverb\` / \`--echo\` : Meme audio FX`,
    `• \`--speed <0.5-2.0>\` : Speed up or slow down audio/video`,
    `• \`--start <sec|mm:ss>\` : Start timestamp (e.g. \`--start 12\` or \`--start 0:45\`)`,
    `• \`--duration <1-10>\` : Clip length in seconds (max 10s, default 10s)`,
    `• \`--volume <0.1-3.0>\` : Adjust audio loudness`,
    ``,
    `*Visual & Meme Flags:*`,
    `• \`--top "text"\` / \`--bottom "text"\` : Animated/static meme captions`,
    `• \`--nocrop\` / \`--circle\` / \`--rounded\` : Frame crop & shape`,
    `• \`--bw\` / \`--sepia\` / \`--vintage\` / \`--glitch\` / \`--cartoon\` : Filters`,
    `• \`--pack "Name"\` / \`--author "Name"\` : Sticker pack info`,
  ].join('\n');
}

export interface SoundSourceInput {
  buffer: Buffer;
  extension: string;
}

export async function resolveOptionalSoundSource(
  ctx: BotContext,
  parsed: ParsedStickerOptions
): Promise<SoundSourceInput | null> {
  if (parsed.ttsText) {
    const speech = await generateSpeech(parsed.ttsText);
    return { buffer: speech.buffer, extension: speech.extension };
  }

  if (parsed.searchQuery) {
    const foundAudio = await searchAndDownloadYtDlpAudio(parsed.searchQuery);
    return { buffer: foundAudio.buffer, extension: 'mp3' };
  }

  const url = extractFirstUrl(parsed.remainingText);
  if (url) {
    const dlAudio = await downloadYtDlpAudioFile(url);
    return { buffer: dlAudio.buffer, extension: 'mp3' };
  }

  const [ownAudio, quotedAudio] = await Promise.all([
    downloadOwnMediaFromContext(ctx, ['audio'], MAX_SOUND_STICKER_INPUT_BYTES),
    downloadQuotedMediaFromContext(ctx, ['audio'], MAX_SOUND_STICKER_INPUT_BYTES),
  ]);
  const audioMedia = ownAudio || quotedAudio;
  if (audioMedia) {
    return { buffer: audioMedia.buffer, extension: audioMedia.extension || 'ogg' };
  }

  const videoMedia =
    (await downloadOwnMediaFromContext(ctx, ['video'], MAX_SOUND_STICKER_INPUT_BYTES)) ||
    (await downloadQuotedMediaFromContext(ctx, ['video'], MAX_SOUND_STICKER_INPUT_BYTES));
  if (videoMedia) {
    return { buffer: videoMedia.buffer, extension: videoMedia.extension || 'mp4' };
  }

  return null;
}

export async function attachAudioAndSendSticker(
  ctx: BotContext,
  webpBuffer: Buffer,
  isAnimated: boolean,
  audioSource: SoundSourceInput,
  parsed: ParsedStickerOptions
): Promise<void> {
  // Sync rule: an animated WebP loop is the clock, so the audio is cut to
  // its measured length. A static image has no loop of its own, so the
  // audio length becomes the frame's display length instead.
  const visualDurationMs = isAnimated ? await measureAnimatedWebpDurationMs(webpBuffer) : 0;
  const transcodedAudio = await transcodeToStickerOpus(audioSource.buffer, audioSource.extension, {
    startSeconds: parsed.startSeconds,
    durationSeconds: parsed.durationSeconds,
    volume: parsed.volume,
    audioEffect: parsed.audioEffect,
    speed: parsed.speed,
    ...(visualDurationMs > 0 ? { exactDurationSeconds: visualDurationMs / 1000 } : {}),
  });

  await sendSoundSticker(ctx.socket, ctx.message.key.remoteJid!, {
    stickerWebp: webpBuffer,
    audioOgg: transcodedAudio.oggBuffer,
    seconds: transcodedAudio.seconds,
    waveform: transcodedAudio.waveform,
    isAnimated,
    quoted: ctx.message,
    ...(!isAnimated && transcodedAudio.durationMs > 0
      ? { frameDurationMs: transcodedAudio.durationMs }
      : {}),
  });
}

async function resolveVisualAndAudioInputs(
  ctx: BotContext,
  parsed: ParsedStickerOptions
): Promise<{
  visual: Pick<DownloadedMedia, 'buffer' | 'kind' | 'mimetype' | 'extension'>;
  audio: SoundSourceInput;
} | null> {
  const url = extractFirstUrl(parsed.remainingText);

  const [ownVisual, quotedVisual, ownAudio, quotedAudio] = await Promise.all([
    downloadOwnMediaFromContext(ctx, ['image', 'video', 'sticker'], MAX_SOUND_STICKER_INPUT_BYTES),
    downloadQuotedMediaFromContext(ctx, ['image', 'video', 'sticker'], MAX_SOUND_STICKER_INPUT_BYTES),
    downloadOwnMediaFromContext(ctx, ['audio'], MAX_SOUND_STICKER_INPUT_BYTES),
    downloadQuotedMediaFromContext(ctx, ['audio'], MAX_SOUND_STICKER_INPUT_BYTES),
  ]);

  const visual = ownVisual || quotedVisual;

  // 1. TTS speech audio paired with any visual media
  if (parsed.ttsText && visual) {
    const speech = await generateSpeech(parsed.ttsText);
    return {
      visual,
      audio: { buffer: speech.buffer, extension: speech.extension },
    };
  }

  // 2. Search-to-sound paired with any visual media
  if (parsed.searchQuery && visual) {
    const dlAudio = await searchAndDownloadYtDlpAudio(parsed.searchQuery);
    return {
      visual,
      audio: { buffer: dlAudio.buffer, extension: 'mp3' },
    };
  }

  // 3. Visual attachment + quoted audio (or audio attachment + quoted visual)
  if (ownVisual && quotedAudio) {
    return {
      visual: ownVisual,
      audio: { buffer: quotedAudio.buffer, extension: quotedAudio.extension || 'ogg' },
    };
  }

  if (ownAudio && quotedVisual) {
    return {
      visual: quotedVisual,
      audio: { buffer: ownAudio.buffer, extension: ownAudio.extension || 'ogg' },
    };
  }

  // 4. Visual + URL audio track
  if (url && visual) {
    const dlAudio = await downloadYtDlpAudioFile(url);
    return {
      visual,
      audio: { buffer: dlAudio.buffer, extension: 'mp3' },
    };
  }

  // 5. Quoting an existing Sound Sticker (remix with visual/audio filters/captions)
  if (quotedVisual && quotedAudio) {
    return {
      visual: quotedVisual,
      audio: { buffer: quotedAudio.buffer, extension: quotedAudio.extension || 'ogg' },
    };
  }

  // 6. Standalone video (uses both video frames and video audio)
  if (visual && visual.kind === 'video') {
    return {
      visual,
      audio: {
        buffer: visual.buffer,
        extension: visual.extension || 'mp4',
      },
    };
  }

  // 7. Standalone video URL (downloads video & uses both video frames + audio)
  if (url) {
    const dlVideo = await downloadYtDlpVideoFile(url);
    return {
      visual: {
        buffer: dlVideo.buffer,
        kind: 'video',
        mimetype: dlVideo.mimetype || 'video/mp4',
        extension: 'mp4',
      },
      audio: { buffer: dlVideo.buffer, extension: 'mp4' },
    };
  }

  return null;
}

async function sendReactionSafe(ctx: BotContext, emoji: string): Promise<void> {
  const jid = ctx.message.key.remoteJid;
  if (!jid || !ctx.message.key.id) return;
  try {
    await ctx.socket.sendMessage(jid, {
      react: { text: emoji, key: ctx.message.key },
    });
  } catch {
    // Ignore non-critical reaction feedback failures.
  }
}

export async function executeSoundSticker(ctx: BotContext, parsed: ParsedStickerOptions): Promise<void> {
  if (parsed.helpRequested) {
    await ctx.reply(sendSoundStickerHelp());
    return;
  }

  await sendReactionSafe(ctx, '⏳');

  try {
    const resolved = await resolveVisualAndAudioInputs(ctx, parsed);
    if (!resolved) {
      await sendReactionSafe(ctx, '');
      await ctx.reply(
        formatUsageError({
          command: 'ssticker',
          reason: 'Could not find both visual media and audio.',
          examples: [
            'ssticker (reply to a video with sound)',
            'ssticker --tts "Hello there!" (reply to an image/sticker)',
            'ssticker --search "vine boom" (reply to an image/sticker)',
            'ssticker --bass --start 5 --duration 6 (reply to a video)',
            'ssticker https://vt.tiktok.com/...',
          ],
          hint: 'Type .ssticker --help for all pairing modes and audio FX.',
        })
      );
      return;
    }

    // Visual first: the animated WebP's measured loop length is the clock
    // the audio must match. Building both in parallel with the same
    // requested duration drifted, because the WebP loop can end up
    // shorter (input ends early, fps frame grid, size fallbacks) while
    // the audio kept the requested length.
    const builtSticker = await buildVisualStickerWebp(resolved.visual, parsed);
    const visualDurationMs = builtSticker.isAnimated
      ? await measureAnimatedWebpDurationMs(builtSticker.webpBuffer)
      : 0;
    const transcodedAudio = await transcodeToStickerOpus(resolved.audio.buffer, resolved.audio.extension, {
      startSeconds: parsed.startSeconds,
      durationSeconds: parsed.durationSeconds,
      volume: parsed.volume,
      audioEffect: parsed.audioEffect,
      speed: parsed.speed,
      ...(visualDurationMs > 0 ? { exactDurationSeconds: visualDurationMs / 1000 } : {}),
    });

    await sendSoundSticker(ctx.socket, ctx.message.key.remoteJid!, {
      stickerWebp: builtSticker.webpBuffer,
      audioOgg: transcodedAudio.oggBuffer,
      seconds: transcodedAudio.seconds,
      waveform: transcodedAudio.waveform,
      isAnimated: builtSticker.isAnimated,
      quoted: ctx.message,
      ...(!builtSticker.isAnimated && transcodedAudio.durationMs > 0
        ? { frameDurationMs: transcodedAudio.durationMs }
        : {}),
    });
    await sendReactionSafe(ctx, '🔊');
  } catch (err) {
    await sendReactionSafe(ctx, '');
    if (err instanceof MediaSizeError) {
      await ctx.reply(
        formatFailed({
          title: 'Sound Sticker',
          reason: 'Media exceeds the 15MB processing limit.',
          tryHint: 'Trim your video/audio clip first or use --start / --duration with a smaller file.',
        })
      );
      return;
    }

    if (err instanceof NoAudioTrackError) {
      await ctx.reply(
        formatFailed({
          title: 'Sound Sticker',
          reason: 'That video or GIF has no audio track.',
          tryHint: 'Add --tts "text", --search "sound effect", or quote a voice note.',
        })
      );
      return;
    }

    const ttsMsg = formatTtsErrorMessage(err);
    if (ttsMsg !== 'Failed to generate speech.') {
      await ctx.reply(ttsMsg);
      return;
    }

    console.error(err);
    await ctx.reply(
      formatFailed({
        title: 'Sound Sticker Creation',
        reason: err instanceof Error ? err.message : 'Failed to build sound sticker.',
        tryHint: 'Try a shorter MP4/audio clip (<10s, <15MB) or check .ssticker --help.',
      })
    );
  }
}

export const SoundStickerCommand: Command = {
  name: 'ssticker',
  aliases: ['soundsticker', 'stickeraudio', 'stickersound', 'sws', 'ssound', 'som'],
  category: CommandCategory.STICKER,
  description: 'Create a WhatsApp sticker with embedded tap-to-play sound from video, audio, TTS, search, or link',
  usage: 'ssticker [--tts "text"] [--search "query"] [--bass|--nightcore|--reverb|--echo] [--top "text"] [--bottom "text"] [--start <sec>] [--duration <1-10>] [url]',
  examples: [
    'ssticker (reply to video)',
    'ssticker --tts "Bro really?" (reply to photo)',
    'ssticker --search "vine boom" --bass (reply to photo)',
    'ssticker --top "ME AT 3AM" --nightcore (reply to video)',
    'ssticker https://www.tiktok.com/... --duration 5',
  ],
  inputs: 'Video with audio, image/sticker + quoted audio / --tts / --search, or video/audio URL',
  limits: 'Max 15MB input, max 10s sticker & audio duration',
  async execute(ctx) {
    const parsed = parseStickerFlags(ctx.rawArgs || ctx.args.join(' '));
    await executeSoundSticker(ctx, parsed);
  },
};

export default SoundStickerCommand;
