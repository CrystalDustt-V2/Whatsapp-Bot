import sharp from 'sharp';
import {
  buildStickerTextOverlaySvg,
  escapeXml,
  wrapOverlayText,
} from '../../services/sticker-engine/rendering/meme-overlay';
import { Command, CommandCategory } from '../../types';
import { downloadMediaFromContext } from '../media/helpers';
import { buildVisualStickerWebp, parseStickerFlags } from './options';
import { attachAudioAndSendSticker, executeSoundSticker, resolveOptionalSoundSource } from './sound';

const MAX_MEME_MEDIA_BYTES = 15 * 1024 * 1024;

async function makeQuoteSticker(author: string, quote: string): Promise<Buffer> {
  const quoteLines = wrapOverlayText(quote, 26, 7);
  const fontSize = quoteLines.length > 4 ? 28 : 34;
  const text = quoteLines
    .map((line, index) => `<tspan x="46" dy="${index === 0 ? 0 : fontSize * 1.22}">${escapeXml(line)}</tspan>`)
    .join('');

  const svg = `
    <svg width="512" height="512" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
      <rect width="512" height="512" rx="54" fill="#111827"/>
      <rect x="32" y="32" width="448" height="448" rx="42" fill="#f8fafc"/>
      <text x="48" y="92" font-family="Georgia, serif" font-size="74" fill="#94a3b8">"</text>
      <text x="46" y="158" font-family="Arial, Helvetica, sans-serif" font-size="${fontSize}" fill="#111827">
        ${text}
      </text>
      <text x="46" y="438" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="700" fill="#475569">- ${escapeXml(author.slice(0, 42))}</text>
    </svg>
  `;

  return sharp(Buffer.from(svg)).webp({ quality: 90 }).toBuffer();
}

export const MemeStickerCommand: Command = {
  name: 'memesticker',
  aliases: ['mstick', 'memestick'],
  category: CommandCategory.STICKER,
  description: 'Add meme text to an image, video, or sticker (supports --sound, --tts, --search)',
  usage: 'memesticker <top text>|<bottom text> [--sound] [--tts "text"] [--search "query"]',
  async execute(ctx) {
    const parsed = parseStickerFlags(ctx.rawArgs || ctx.args.join(' '));
    const [splitTop = '', splitBottom = ''] = parsed.remainingText.split('|').map((part) => part.trim());
    const top = parsed.topText || splitTop;
    const bottom = parsed.bottomText || splitBottom;

    if (!top && !bottom) {
      await ctx.reply('Usage: .memesticker <top text>|<bottom text> [--sound] [--tts "..."]');
      return;
    }

    parsed.topText = top;
    parsed.bottomText = bottom;
    parsed.remainingText = '';

    if (parsed.withSound) {
      await executeSoundSticker(ctx, parsed);
      return;
    }

    const media = await downloadMediaFromContext(ctx, ['image', 'video', 'sticker'], MAX_MEME_MEDIA_BYTES);
    if (!media) {
      await ctx.reply('Please send or reply to an image/video/sticker with .memesticker <top>|<bottom>');
      return;
    }

    try {
      const { webpBuffer, isAnimated } = await buildVisualStickerWebp(media, parsed);
      await ctx.socket.sendMessage(
        ctx.message.key.remoteJid!,
        {
          sticker: webpBuffer,
          mimetype: 'image/webp',
          isAnimated,
        },
        { quoted: ctx.message }
      );
    } catch {
      await ctx.reply('Failed to create meme sticker.');
    }
  },
};

export const StickerTextCommand: Command = {
  name: 'stext',
  aliases: ['stickertext', 'textsticker'],
  category: CommandCategory.STICKER,
  description: 'Add top or bottom text to a replied sticker',
  usage: 'stext top|bottom <text>',
  async execute(ctx) {
    const match = (ctx.rawArgs || ctx.args.join(' ')).trim().match(/^(top|bottom)\s+([\s\S]+)$/i);
    if (!match) {
      await ctx.reply('Usage: .stext top|bottom <text>');
      return;
    }

    try {
      const media = await downloadMediaFromContext(ctx, ['sticker'], MAX_MEME_MEDIA_BYTES);
      if (!media) {
        await ctx.reply('Please reply to a sticker with .stext top|bottom <text>');
        return;
      }

      const pos = match[1].toLowerCase() as 'top' | 'bottom';
      const meta = await sharp(media.buffer, { animated: true }).metadata();
      if ((meta.pages || 1) > 1) {
        const parsed = parseStickerFlags('');
        if (pos === 'top') parsed.topText = match[2];
        else parsed.bottomText = match[2];
        const { webpBuffer } = await buildVisualStickerWebp(media, parsed);
        await ctx.socket.sendMessage(
          ctx.message.key.remoteJid!,
          { sticker: webpBuffer, mimetype: 'image/webp', isAnimated: true },
          { quoted: ctx.message }
        );
        return;
      }

      const sticker = await sharp(media.buffer, { animated: false })
        .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .composite([{ input: buildStickerTextOverlaySvg(pos, match[2]) }])
        .webp({ quality: 90 })
        .toBuffer();

      await ctx.socket.sendMessage(ctx.message.key.remoteJid!, {
        sticker,
        mimetype: 'image/webp',
      }, { quoted: ctx.message });
    } catch {
      await ctx.reply('Failed to add text to that sticker.');
    }
  },
};

export const QuoteStickerCommand: Command = {
  name: 'quotesticker',
  aliases: ['qstick', 'quote2sticker'],
  category: CommandCategory.STICKER,
  description: 'Create a quote sticker (supports optional --sound / --tts / --search)',
  usage: 'quotesticker [author]|<quote> [--sound] [--tts "text"]',
  async execute(ctx) {
    const raw = (ctx.rawArgs || ctx.args.join(' ')).trim();
    const hasFlags = /(?:^|\s)--[a-z]/i.test(raw);
    const parsed = hasFlags ? parseStickerFlags(raw) : parseStickerFlags('');
    const body = hasFlags ? parsed.remainingText : raw;

    if (!body) {
      await ctx.reply('Usage: .quotesticker [author]|<quote>');
      return;
    }

    const parts = body.split('|').map((part) => part.trim());
    const author = parts.length > 1 ? parts[0] || 'Anonymous' : 'Anonymous';
    const quote = parts.length > 1 ? parts.slice(1).join(' | ') : parts[0];

    const sticker = await makeQuoteSticker(author, quote);
    if (parsed.withSound) {
      const sound = await resolveOptionalSoundSource(ctx, parsed);
      const finalSound = sound || (await resolveOptionalSoundSource(ctx, { ...parsed, ttsText: quote }));
      if (finalSound) {
        await attachAudioAndSendSticker(ctx, sticker, false, finalSound, parsed);
        return;
      }
    }

    await ctx.socket.sendMessage(ctx.message.key.remoteJid!, {
      sticker,
      mimetype: 'image/webp',
    }, { quoted: ctx.message });
  },
};
