import { Command, CommandCategory } from '../types';

async function sendPoll(ctx: Parameters<Command['execute']>[0], multiple: boolean): Promise<void> {
  const jid = ctx.message.key.remoteJid;
  if (!jid?.endsWith('@g.us')) {
    await ctx.reply('This command only works in groups.');
    return;
  }

  const [name, ...values] = (ctx.rawArgs ?? ctx.args.join(' ')).split('|').map((part) => part.trim());
  const command = multiple ? 'multipoll' : 'poll';
  if (!name || values.length < 2 || values.length > 12 || values.some((value) => !value)) {
    await ctx.reply(`Usage: ${command} Question | Option 1 | Option 2\nProvide a question and 2–12 nonempty options separated by |.`);
    return;
  }
  if (name.length > 255 || values.some((value) => value.length > 100)) {
    await ctx.reply('Poll question limit: 255 characters. Each option limit: 100 characters.');
    return;
  }
  if (new Set(values.map((value) => value.normalize('NFKC').toLowerCase())).size !== values.length) {
    await ctx.reply('Poll options must be unique (ignoring case).');
    return;
  }

  try {
    await ctx.socket.sendMessage(jid, {
      poll: { name, values, selectableCount: multiple ? values.length : 1 },
    });
  } catch {
    await ctx.reply('Could not send the poll. Check the WhatsApp connection and whether this account can send messages in this group.');
  }
}

export const PollCommand: Command = {
  name: 'poll',
  category: CommandCategory.GROUP,
  description: 'Create a native WhatsApp single-choice group poll',
  usage: 'poll <question> | <option 1> | <option 2> [| ...]',
  examples: ['poll Lunch? | Pizza | Sushi'],
  inputs: 'Group only. Separate question and options with |. Vote and view results in WhatsApp.',
  limits: '2–12 unique options; question up to 255 characters; each option up to 100 characters. | cannot appear inside a question or option.',
  execute: (ctx) => sendPoll(ctx, false),
};

export const MultiPollCommand: Command = {
  ...PollCommand,
  name: 'multipoll',
  description: 'Create a native WhatsApp multiple-choice group poll',
  usage: 'multipoll <question> | <option 1> | <option 2> [| ...]',
  examples: ['multipoll Available days? | Monday | Tuesday | Friday'],
  execute: (ctx) => sendPoll(ctx, true),
};
