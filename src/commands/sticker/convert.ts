import sharp from 'sharp';
import { Command, CommandCategory } from '../../types';
import {
  downloadMediaFromContext,
  downloadMediaMessageBuffer,
  getSoundStickerFromContext,
} from '../media/helpers';

const MAX_REVERT_BYTES = 15 * 1024 * 1024;

export const StickerRevertCommand: Command = {
  name: 'srevert',
  aliases: ['stickerimage', 'stickertoimg', 'stickerpng', 'stimg', 'stickertogif', 'stgif'],
  category: CommandCategory.STICKER,
  description: 'Convert a sticker back to PNG or GIF (and extract audio if it is a sound sticker)',
  usage: 'srevert',
  async execute(ctx) {
    const media = await downloadMediaFromContext(ctx, ['sticker'], MAX_REVERT_BYTES);
    if (!media) {
      await ctx.reply('Please reply to a sticker with .srevert');
      return;
    }

    try {
      const metadata = await sharp(media.buffer, { animated: true }).metadata();
      if ((metadata.pages || 1) > 1) {
        const gif = await sharp(media.buffer, { animated: true }).gif().toBuffer();
        await ctx.socket.sendMessage(
          ctx.message.key.remoteJid!,
          {
            document: gif,
            mimetype: 'image/gif',
            fileName: 'sticker.gif',
          },
          { quoted: ctx.message }
        );
      } else {
        const image = await sharp(media.buffer).png().toBuffer();
        await ctx.socket.sendMessage(
          ctx.message.key.remoteJid!,
          {
            image,
            mimetype: 'image/png',
            caption: 'Sticker converted to image.',
          },
          { quoted: ctx.message }
        );
      }

      const soundSticker = getSoundStickerFromContext(ctx);
      if (soundSticker?.audio) {
        const audioBuffer = await downloadMediaMessageBuffer(soundSticker.audio, 'audio', MAX_REVERT_BYTES);
        await ctx.socket.sendMessage(
          ctx.message.key.remoteJid!,
          {
            audio: audioBuffer,
            mimetype: soundSticker.audio.mimetype || 'audio/ogg; codecs=opus',
            ptt: false,
          },
          { quoted: ctx.message }
        );
      }
    } catch (err) {
      await ctx.reply('Failed to revert this sticker.');
    }
  },
};
