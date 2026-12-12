// Suppress noisy raw console logs from libsignal-node
const rawConsoleInfo = console.info.bind(console);
console.info = (...args: any[]) => {
  if (
    typeof args[0] === 'string' &&
    (args[0].startsWith('Closing session:') ||
      args[0].startsWith('Removing old closed session:') ||
      args[0].startsWith('Opening session:') ||
      args[0].includes('closed session'))
  ) {
    return;
  }
  rawConsoleInfo(...args);
};

const rawConsoleWarn = console.warn.bind(console);
console.warn = (...args: any[]) => {
  if (
    typeof args[0] === 'string' &&
    (args[0].startsWith('Session already closed') ||
      args[0].startsWith('Session already open'))
  ) {
    return;
  }
  rawConsoleWarn(...args);
};

import qrcode from 'qrcode';
import loadCommands from './commands';
import config from './config';
import { initApiServer } from './core/api-server';
import { ConnectionManager } from './core/connection-manager';
import { ensureBaileysProxyEnvironmentOnce } from './core/baileys-proxy';
import logger from './core/logger';
import { MessageHandler } from './core/message-handler';
import { ensureSoundStickerProtoPatch } from './services/sound-sticker-proto';
import { syncContacts, triggerFullContactSync } from './services/message-memory';
import { getReminderService } from './services/reminders';
import { connectDatabase, disconnectDatabase } from './database';
import {
  deleteReminderFromDb,
  flushDatabaseWrites,
  hydratePendingRemindersFromDb,
  markReminderSentInDb,
  recordLogToDb,
  syncReminderToDb,
} from './database/bot-persistence';
import { hydrateEconomyFromDatabase } from './commands/economy';

async function main() {
  ensureSoundStickerProtoPatch();
  await ensureBaileysProxyEnvironmentOnce();
  logger.info('Starting WhatsApp Hybrid Bot...');

  const dbConnected = await connectDatabase();
  const reminderService = getReminderService();
  reminderService.setPersistenceHooks({
    onSave: (item) => syncReminderToDb(item),
    onSent: (id) => markReminderSentInDb(id),
    onCancel: (id) => deleteReminderFromDb(id),
  });

  if (dbConnected) {
    const [restoredPlayers, restoredReminders] = await Promise.all([
      hydrateEconomyFromDatabase(),
      hydratePendingRemindersFromDb().then((items) => reminderService.hydrateMissing(items)),
    ]);
    if (restoredPlayers > 0 || restoredReminders > 0) {
      logger.info({ restoredPlayers, restoredReminders }, 'Hydrated persisted records from PostgreSQL');
    }
    recordLogToDb('startup', 'Bot started with PostgreSQL persistence enabled');
  }

  loadCommands();

  const apiServer = initApiServer({ port: config.PORT });
  apiServer.start();

  logger.info('');
  logger.info('╔══════════════════════════════════════════════════════════╗');
  logger.info('║     📱 WhatsApp Hybrid Bot - Web Auth Interface            ║');
  logger.info('╠══════════════════════════════════════════════════════════╣');
  logger.info('║  Open your browser and visit:                             ║');
  logger.info(`║  \x1b[36mhttp://localhost:${config.PORT}\x1b[0m                                      ║`);
  logger.info('║                                                           ║');
  logger.info('║  Or scan the QR code that will appear below...           ║');
  logger.info('╚══════════════════════════════════════════════════════════╝');
  logger.info('');

  const connectionManager = new ConnectionManager({
    async onQR(qr) {
      logger.info('QR Code received!');
      logger.info('');

      try {
        const qrTerminal = await qrcode.toString(qr, { type: 'terminal' });
        console.log(qrTerminal);
      } catch (err) {
        logger.warn('Could not generate terminal QR, using web interface instead');
      }

      logger.info('');
      logger.info(`📱 Scan with WhatsApp or open http://localhost:${config.PORT}`);
      apiServer.setAuthQR(qr);
    },
    async onPairingCode(code) {
      logger.info(`Link with phone number code: ${code}`);
      apiServer.setPairingCode(code);
    },
    onAuthCleared() {
      apiServer.clearAuthChallenges();
    },
    async onConnected(socket) {
      logger.info('');
      logger.info('╔══════════════════════════════════════════════════════════╗');
      logger.info('║                   ✅ Bot Connected!                       ║');
      logger.info('╠══════════════════════════════════════════════════════════╣');
      logger.info('║  Your WhatsApp account is now connected!                  ║');
      logger.info('║  Use commands starting with . (dot)                       ║');
      logger.info('╚══════════════════════════════════════════════════════════╝');
      logger.info('');

      apiServer.setBotSocket(socket);
      try {
        getReminderService().start(socket);
      } catch (err) {
        logger.error({ err }, 'Could not load saved reminders');
      }

      // Trigger automatic comprehensive contact sync from primary phone in the background
      triggerFullContactSync(socket)
        .then((res) => {
          logger.info({ count: res.count }, 'Startup primary phone contact sync finished');
          apiServer.handleContactsSync([]);
        })
        .catch((err) => {
          logger.debug({ err }, 'Background contact sync encountered error');
        });

      const messageHandler = new MessageHandler(socket);

      // One promise chain per chat (see the upsert handler below). The
      // entry for a chat is removed when its chain settles and it is
      // still the latest entry, so the map does not grow forever. A
      // failed message is logged and does not break later messages
      // in the same chat.
      const chatChains = new Map<string, Promise<void>>();
      const enqueueForChat = (chatJid: string, task: () => Promise<void>): void => {
        const previous = chatChains.get(chatJid) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(task);
        const settled = next.then(
          () => {},
          (err) => {
            logger.error({ err, chatJid }, 'Queued message handling failed');
          }
        );
        chatChains.set(chatJid, settled);
        void settled.finally(() => {
          if (chatChains.get(chatJid) === settled) {
            chatChains.delete(chatJid);
          }
        });
      };

      socket.ev.on('messages.upsert', async (m) => {
        const messages = m.messages;
        if (!messages) return;

        if (config.DELETED_MESSAGE_DEBUG) {
          logger.info(
            {
              type: m.type,
              count: messages.length,
              messageTypes: messages.map((msg) => Object.keys(msg.message || {})[0] || 'none'),
            },
            'Received message upsert batch'
          );
        }

        for (const msg of messages) {
          // Ingest all messages into admin dashboard live buffer & stream
          try {
            apiServer.handleIncomingMessage(msg);
          } catch (dashErr) {
            logger.debug({ dashErr }, 'Failed to pass message to dashboard');
          }

          const fromMe = Boolean(msg.key.fromMe);
          const shouldHandle = fromMe
            ? config.HANDLE_SELF_MESSAGES
            : config.HANDLE_INCOMING_MESSAGES;

          if (!shouldHandle) {
            logger.info(
              { fromMe, remoteJid: msg.key.remoteJid, messageId: msg.key.id },
              'Skipping message because this direction is disabled'
            );
            continue;
          }

          // One promise chain per chat: messages in the same chat run in
          // order, messages in different chats run in parallel. A slow
          // command (e.g. a ~1 minute .ai reply) in one chat no longer
          // blocks commands in other chats.
          enqueueForChat(msg.key.remoteJid || 'unknown', () => messageHandler.handleMessage(msg));
        }
      });

      socket.ev.on('groups.update', (updates) => {
        try {
          apiServer.handleGroupsUpdate(updates);
        } catch (grpErr) {
          logger.debug({ grpErr }, 'Failed to handle groups update in dashboard');
        }
      });

      socket.ev.on('contacts.upsert', (newContacts) => {
        try {
          syncContacts(newContacts);
          apiServer.handleContactsSync(newContacts);
        } catch (cErr) {
          logger.debug({ cErr }, 'Failed to sync contacts upsert');
        }
      });

      socket.ev.on('contacts.update', (updates) => {
        try {
          syncContacts(updates as any);
          apiServer.handleContactsSync(updates as any);
        } catch (cErr) {
          logger.debug({ cErr }, 'Failed to sync contacts update');
        }
      });

      socket.ev.on('messaging-history.set', ({ contacts, chats, messages }) => {
        try {
          apiServer.handleChatsUpdate(chats || [], false);
          apiServer.handleMessageUpdates((messages || []).map((message) => ({ key: message.key, update: message })), false);
          if (contacts && contacts.length) {
            syncContacts(contacts);
          }
          if (chats && chats.length) {
            const direct = chats
              .filter((ch) => ch.id && !ch.id.endsWith('@g.us') && !ch.id.endsWith('@newsletter') && (ch as any).name)
              .map((ch) => ({ id: ch.id, name: (ch as any).name }));
            if (direct.length) syncContacts(direct);
          }
          apiServer.handleContactsSync(contacts || []);
        } catch (cErr) {
          logger.debug({ cErr }, 'Failed to sync messaging-history contacts');
        }
      });

      socket.ev.on('chats.upsert', (newChats) => {
        try {
          apiServer.handleChatsUpdate(newChats);
          const direct = newChats
            .filter((ch) => ch.id && !ch.id.endsWith('@g.us') && !ch.id.endsWith('@newsletter') && (ch as any).name)
            .map((ch) => ({ id: ch.id, name: (ch as any).name }));
          if (direct.length) {
            syncContacts(direct);
            apiServer.handleContactsSync(direct);
          }
        } catch (chErr) {
          logger.debug({ chErr }, 'Failed to sync direct chats upsert names');
        }
      });

      socket.ev.on('chats.update', (updates) => {
        try {
          apiServer.handleChatsUpdate(updates);
          const direct = updates
            .filter((ch) => ch.id && !ch.id.endsWith('@g.us') && !ch.id.endsWith('@newsletter') && (ch as any).name)
            .map((ch) => ({ id: ch.id, name: (ch as any).name }));
          if (direct.length) {
            syncContacts(direct);
            apiServer.handleContactsSync(direct);
          }
        } catch (chErr) {
          logger.debug({ chErr }, 'Failed to sync direct chats update names');
        }
      });

      socket.ev.on('chats.phoneNumberShare', ({ lid, jid }) => {
        try {
          if (lid && jid) {
            syncContacts([{ id: jid, lid, jid }]);
            apiServer.handleContactsSync([]);
          }
        } catch (pnErr) {
          logger.debug({ pnErr }, 'Failed to sync phoneNumberShare mapping');
        }
      });

      socket.ev.on('messages.update', async (updates) => {
        try {
          apiServer.handleMessageUpdates(updates);
        } catch (err) {
          logger.warn({ err }, 'Could not persist dashboard message updates');
        }
        for (const update of updates) {
          await messageHandler.handleMessageUpdate(update);
        }
      });

      socket.ev.on('message-receipt.update', (updates) => {
        apiServer.handleMessageReceipts(updates);
      });

      socket.ev.on('messages.reaction', (updates) => {
        apiServer.handleMessageReactions(updates);
      });

      socket.ev.on('messages.delete', async (update) => {
        await messageHandler.handleMessageDelete(update);
      });
    },
    async onDisconnected() {
      apiServer.clearBotSocket();
      try { getReminderService().stop(); } catch (err) { logger.warn({ err }, 'Could not stop reminders'); }
    },
  });

  apiServer.setConnectionManager(connectionManager);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void flushDatabaseWrites().finally(() => disconnectDatabase());
    });
  }

  await connectionManager.connect();
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start bot');
  process.exit(1);
});
