const test = require('node:test');
const assert = require('node:assert/strict');
const { PollCommand, MultiPollCommand } = require('../dist/commands/group-polls');

function context(rawArgs, jid = 'test@g.us') {
  const sent = [];
  const replies = [];
  return {
    rawArgs, args: [], message: { key: { remoteJid: jid } }, sent, replies,
    socket: { sendMessage: async (...args) => { sent.push(args); } },
    reply: async (text) => { replies.push(text); },
  };
}

for (const [command, count] of [[PollCommand, 1], [MultiPollCommand, 3]]) {
  test(`${command.name} sends native poll preserving Unicode and multiline text`, async () => {
    const ctx = context(' Lunch\ntoday? | Pizza 🍕 | Nasi goreng | Sushi ');
    await command.execute(ctx);
    assert.deepEqual(ctx.sent, [['test@g.us', { poll: {
      name: 'Lunch\ntoday?', values: ['Pizza 🍕', 'Nasi goreng', 'Sushi'], selectableCount: count,
    } }]]);
    assert.deepEqual(ctx.replies, []);
    assert.equal(command.category, 'Group');
    assert.ok(command.usage && command.examples.length && command.limits);
  });
}

for (const [label, input, error] of [
  ['empty input', '', /Usage/],
  ['missing question', '| Yes | No', /Usage/],
  ['one option', 'Q | Yes', /Usage/],
  ['empty option', 'Q | Yes | | No', /Usage/],
  ['trailing separator', 'Q | Yes | No |', /Usage/],
  ['too many options', `Q | ${Array.from({ length: 13 }, (_, i) => i).join(' | ')}`, /2–12/],
  ['question too long', `${'Q'.repeat(256)} | Yes | No`, /255/],
  ['option too long', `Q | ${'A'.repeat(101)} | No`, /100/],
  ['duplicate case', 'Q | Yes | YES', /unique/],
  ['duplicate Unicode', 'Q | Café | Cafe\u0301', /unique/],
]) {
  test(`rejects ${label}`, async () => {
    const ctx = context(input);
    await PollCommand.execute(ctx);
    assert.equal(ctx.sent.length, 0);
    assert.equal(ctx.replies.length, 1);
    assert.match(ctx.replies[0], error);
  });
}

test('accepts exact application limits', async () => {
  const options = Array.from({ length: 12 }, (_, i) => String(i).padEnd(100, 'x'));
  const ctx = context(`${'Q'.repeat(255)} | ${options.join(' | ')}`);
  await MultiPollCommand.execute(ctx);
  assert.equal(ctx.sent[0][1].poll.selectableCount, 12);
  assert.deepEqual(ctx.replies, []);
});

test('falls back to args when rawArgs is unavailable', async () => {
  const ctx = context(undefined);
  ctx.args = ['Q', '|', 'Yes', '|', 'No'];
  await PollCommand.execute(ctx);
  assert.equal(ctx.sent[0][1].poll.name, 'Q');
});

test('rejects DMs and missing chat IDs', async () => {
  for (const jid of ['user@s.whatsapp.net', null]) {
    const ctx = context('Q | Yes | No', jid);
    await PollCommand.execute(ctx);
    assert.equal(ctx.sent.length, 0);
    assert.match(ctx.replies[0], /only works in groups/);
  }
});

test('reports send failure without retrying or exposing provider errors', async () => {
  const ctx = context('Q | Yes | No');
  let attempts = 0;
  ctx.socket.sendMessage = async () => { attempts++; throw new Error('private provider details'); };
  await PollCommand.execute(ctx);
  assert.equal(attempts, 1);
  assert.equal(ctx.replies.length, 1);
  assert.match(ctx.replies[0], /Could not send the poll/);
  assert.doesNotMatch(ctx.replies[0], /private/);
});
