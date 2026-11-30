import { formatFailed, formatUsageError } from '../core/response-formatter';
import { BotContext, Command, CommandCategory } from '../types';
import { downloadMediaFromContext, MediaSizeError } from './media/helpers';
import { StickerRevertCommand } from './sticker/convert';
import { MemeStickerCommand, QuoteStickerCommand, StickerTextCommand } from './sticker/meme';
import { buildVisualStickerWebp, parseStickerFlags } from './sticker/options';
import { SbratStickerCommand } from './sticker/sbrat';
import { BorderStickerCommand } from './sticker/shape';
import { executeSoundSticker, SoundStickerCommand } from './sticker/sound';
import { UrlStickerCommand } from './sticker/url';

const MAX_STICKER_INPUT_BYTES = 15 * 1024 * 1024;

const SUBCOMMANDS: Record<string, Command> = {
  border: BorderStickerCommand,
  text: StickerTextCommand,
  stext: StickerTextCommand,
  meme: MemeStickerCommand,
  memesticker: MemeStickerCommand,
  quote: QuoteStickerCommand,
  quotesticker: QuoteStickerCommand,
  url: UrlStickerCommand,
  link: UrlStickerCommand,
  revert: StickerRevertCommand,
  srevert: StickerRevertCommand,
  brat: SbratStickerCommand,
  sbrat: SbratStickerCommand,
  sound: SoundStickerCommand,
  ssticker: SoundStickerCommand,
};

function subcommandContext(ctx: BotContext, rawArgs: string): BotContext {
  return {
    ...ctx,
    args: rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [],
    rawArgs,
  };
}

async function runSubcommand(ctx: BotContext): Promise<boolean> {
  const raw = (ctx.rawArgs || ctx.args.join(' ')).trim();
  const [first = ''] = raw.split(/\s+/, 1);

  const command = SUBCOMMANDS[first.toLowerCase()];
  if (!command) return false;

  await command.execute(subcommandContext(ctx, raw.slice(first.length).trim()));
  return true;
}

export const StickerCommand: Command = {
  name: 'sticker',
  aliases: ['s', 'stiker'],
  category: CommandCategory.STICKER,
  description: 'Convert images/videos into WhatsApp stickers with shapes, filters, animated WebP, sound, and pack info',
  usage: 'sticker [--sound] [--circle|--rounded] [--nocrop] [--bw|--sepia|--glitch|--cartoon] [--start <sec>] [--duration <sec>] [--pack <name>] [--author <name>]',
  examples: [
    'sticker',
    'sticker --circle',
    'sticker --rounded --bw',
    'sticker --nocrop --pack "My Cool Pack"',
    'sticker --sound',
    's sound --start 5 --duration 6',
    's glitch',
    's brat hello world',
  ],
  inputs: 'Attached or quoted image, GIF, short video (<10s), or video+audio for sound stickers',
  limits: 'Max 15MB media, max 10s animated/sound length',
  async execute(ctx) {
    if (await runSubcommand(ctx)) return;

    const parsed = parseStickerFlags(ctx.rawArgs || ctx.args.join(' '));

    if (parsed.helpRequested) {
      const helpText = [
        `🎨 *Sticker Generator Options & Flags*`,
        `\n*Sound Stickers:*`,
        `• \`--sound\` : Create a tap-to-play sticker with sound (or use \`.ssticker\`)`,
        `• \`--tts "text"\` : Generate spoken TTS voice for the sticker`,
        `• \`--search "query"\` : Search & attach YouTube/SoundCloud audio`,
        `• \`--bass\` / \`--nightcore\` / \`--reverb\` / \`--echo\` : Meme audio FX`,
        `• \`--speed <0.5-2.0>\` : Speed up or slow down audio/video`,
        `• \`--start <sec>\` / \`--duration <1-10>\` : Trim video/audio clip`,
        `• \`--volume <0.1-3.0>\` : Adjust sound volume`,
        `\n*Meme Captions & Shapes:*`,
        `• \`--top "text"\` / \`--bottom "text"\` : Add meme text overlay (static & animated!)`,
        `• \`--circle\` : Crop image/video into a circle`,
        `• \`--rounded\` : Crop image/video with rounded corners`,
        `• \`--nocrop\` : Preserve original aspect ratio without smart cropping`,
        `\n*Visual Effects:*`,
        `• \`--bw\` : Black & White grayscale`,
        `• \`--sepia\` : Vintage warm sepia filter`,
        `• \`--glitch\` : Cyberpunk RGB glitch effect`,
        `• \`--cartoon\` : Comic book style filter`,
        `\n*Metadata:*`,
        `• \`--pack "Name"\` / \`--author "Name"\` : Set sticker pack metadata`,
        `\n*Special Subcommands:*`,
        `• \`.s sound\` / \`.ssticker\` : Sticker with sound maker`,
        `• \`.s brat <text> [--tts "..."]\` : Brat aesthetic text sticker (+ optional sound)`,
        `• \`.s meme <top>|<bottom> [--sound]\` : Meme sticker (supports video + sound!)`,
        `• \`.s revert\` : Convert sticker back to image/GIF (+ audio)`,
        `\n*Usage:* Send media with caption \`.sticker --circle\` or reply to an image/video.`,
      ];
      await ctx.reply(helpText.join('\n'));
      return;
    }

    if (parsed.withSound) {
      await executeSoundSticker(ctx, parsed);
      return;
    }

    try {
      const media = await downloadMediaFromContext(ctx, ['image', 'video', 'sticker'], MAX_STICKER_INPUT_BYTES);
      if (!media) {
        await ctx.reply(
          formatUsageError({
            command: 'sticker',
            reason: 'No image or video detected in this message or quoted reply.',
            examples: [
              'sticker (send with image/video)',
              'sticker --circle (reply to image)',
              'sticker --sound (reply to video)',
              'sticker --bw --pack "My Pack"',
            ],
            hint: 'Send an image/video with caption .sticker or reply to an existing media. Type .sticker --help for all flags.',
          })
        );
        return;
      }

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
    } catch (err) {
      if (err instanceof MediaSizeError) {
        await ctx.reply(
          formatFailed({
            title: 'Sticker Creation',
            reason: 'Media exceeds the 15MB processing limit.',
            tryHint: 'Trim your video or use a smaller image/GIF.',
          })
        );
        return;
      }
      console.error(err);
      await ctx.reply(
        formatFailed({
          title: 'Sticker Creation',
          reason: 'Could not process media into a sticker. File format might not be supported or file exceeds limits.',
          tryHint: 'Try sending a standard JPEG/PNG image or short MP4 video (<10s).',
        })
      );
    }
  },
};

export default StickerCommand;
