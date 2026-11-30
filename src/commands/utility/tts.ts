import { Command, CommandCategory } from '../../types';
import { getQuotedText } from '../../services/message-text';
import { formatTtsErrorMessage, generateSpeech, TTS_MAX_TEXT_LENGTH } from '../../services/tts-service';

export const TextToSpeechCommand: Command = {
  name: 'tts',
  aliases: ['say', 'voice', 'texttospeech'],
  category: CommandCategory.UTILITY,
  description: 'Convert text to speech audio',
  usage: 'tts <text> (or reply to text with tts)',
  limits: '2990 characters with Puter; 4000 with other configured providers',
  async execute(ctx) {
    const text = (ctx.rawArgs || ctx.args.join(' ')).trim() || getQuotedText(ctx);
    if (!text) {
      await ctx.reply('Usage: .tts <text>, or reply to a text message with .tts.');
      return;
    }
    if (text.length > TTS_MAX_TEXT_LENGTH) {
      await ctx.reply(`Speech text must be at most ${TTS_MAX_TEXT_LENGTH} characters.`);
      return;
    }

    try {
      const audio = await generateSpeech(text);
      await ctx.socket.sendMessage(ctx.message.key.remoteJid!, {
        audio: audio.buffer,
        mimetype: audio.mimetype.startsWith('audio/') ? audio.mimetype : 'audio/mpeg',
        ptt: true,
      });
    } catch (err) {
      await ctx.reply(formatTtsErrorMessage(err));
    }
  },
};

export default TextToSpeechCommand;
