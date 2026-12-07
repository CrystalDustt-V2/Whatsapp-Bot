import type { WAMessage } from '@whiskeysockets/baileys';
import { getPrismaClient, isDatabaseConnected } from './index';
import logger from '../core/logger';
import type { SenderIdentity } from '../types';
import type { Reminder } from '../services/reminders';

type SyncablePlayer = {
  jid: string;
  name: string;
  wallet: number;
  bank: number;
  xp: number;
  inventory: Record<string, number>;
  skills: Record<string, number>;
  stats?: Record<string, number | undefined>;
  lastDaily?: string;
  pet?: {
    name: string;
    type: string;
    hunger: number;
    xp: number;
  };
};

const playerSnapshots = new Map<string, string>();
let writeChain: Promise<void> = Promise.resolve();

function enqueueDbWrite(label: string, work: () => Promise<void>): void {
  if (!isDatabaseConnected()) return;
  writeChain = writeChain
    .then(work)
    .catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err, op: label }, 'PostgreSQL sync skipped');
    });
}

export async function flushDatabaseWrites(): Promise<void> {
  await writeChain;
}

function safeInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-2_147_483_648, Math.min(2_147_483_647, Math.trunc(value)));
}

function levelFromXp(xp: number): number {
  return Math.floor(Math.sqrt(Math.max(0, xp) / 100)) + 1;
}

export function syncUserAndGroupToDb(sender: SenderIdentity, message: WAMessage): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  const userJid = sender.jid || (sender.phoneNumber ? `${sender.phoneNumber}@s.whatsapp.net` : '');
  const chatJid = message.key.remoteJid || '';

  enqueueDbWrite('syncUserAndGroup', async () => {
    if (userJid) {
      await prisma.user.upsert({
        where: { jid: userJid },
        update: { name: sender.displayName || undefined },
        create: { jid: userJid, name: sender.displayName || null },
      });
    }

    if (chatJid.endsWith('@g.us')) {
      await prisma.group.upsert({
        where: { jid: chatJid },
        update: {},
        create: { jid: chatJid },
      });
    }
  });
}

export function recordCommandUsageToDb(command: string, sender: SenderIdentity, message: WAMessage): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  const userJid = sender.jid || (sender.phoneNumber ? `${sender.phoneNumber}@s.whatsapp.net` : 'unknown');
  const chatJid = message.key.remoteJid || userJid;

  enqueueDbWrite('recordCommandUsage', async () => {
    await prisma.user.upsert({
      where: { jid: userJid },
      update: { name: sender.displayName || undefined },
      create: { jid: userJid, name: sender.displayName || null },
    });

    if (chatJid.endsWith('@g.us')) {
      await prisma.group.upsert({
        where: { jid: chatJid },
        update: {},
        create: { jid: chatJid },
      });
    }

    await prisma.commandUsage.create({
      data: {
        command,
        userId: userJid,
        jid: chatJid,
      },
    });
  });
}

export function recordLogToDb(type: string, message: string, data?: Record<string, unknown>): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  enqueueDbWrite('recordLog', async () => {
    await prisma.log.create({
      data: {
        type,
        message: message.slice(0, 500),
        data: data ? (JSON.parse(JSON.stringify(data)) as any) : undefined,
      },
    });
  });
}

export function syncEconomyPlayersToDb(players: Record<string, SyncablePlayer>): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  const dirty: SyncablePlayer[] = [];
  for (const player of Object.values(players)) {
    const signature = JSON.stringify({
      name: player.name,
      wallet: player.wallet,
      bank: player.bank,
      xp: player.xp,
      inventory: player.inventory,
      pet: player.pet,
    });
    if (playerSnapshots.get(player.jid) !== signature) {
      playerSnapshots.set(player.jid, signature);
      dirty.push(JSON.parse(JSON.stringify(player)) as SyncablePlayer);
    }
  }

  if (dirty.length === 0) return;

  enqueueDbWrite('syncEconomy', async () => {
    for (const player of dirty) {
      const dbUser = await prisma.user.upsert({
        where: { jid: player.jid },
        update: { name: player.name || undefined },
        create: { jid: player.jid, name: player.name || null },
      });

      await prisma.economy.upsert({
        where: { userId: dbUser.id },
        update: { wallet: safeInt(player.wallet), bank: safeInt(player.bank) },
        create: { userId: dbUser.id, wallet: safeInt(player.wallet), bank: safeInt(player.bank) },
      });

      const level = levelFromXp(player.xp);
      await prisma.levels.upsert({
        where: { userId: dbUser.id },
        update: { xp: safeInt(player.xp), level },
        create: { userId: dbUser.id, xp: safeInt(player.xp), level },
      });

      await prisma.inventoryItem.deleteMany({ where: { userId: dbUser.id } });
      const invEntries = Object.entries(player.inventory || {}).filter(([, qty]) => qty > 0);
      if (invEntries.length > 0) {
        await prisma.inventoryItem.createMany({
          data: invEntries.map(([itemName, quantity]) => ({
            userId: dbUser.id,
            itemName,
            quantity: safeInt(quantity),
          })),
        });
      }

      if (player.pet) {
        await prisma.pet.deleteMany({ where: { userId: dbUser.id } });
        await prisma.pet.create({
          data: {
            userId: dbUser.id,
            name: player.pet.name,
            type: player.pet.type,
            level: Math.max(1, Math.floor(player.pet.xp / 100) + 1),
            xp: safeInt(player.pet.xp),
          },
        });
      }
    }
  });
}

export async function hydrateEconomyPlayersFromDb(): Promise<Record<string, SyncablePlayer>> {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return {};

  try {
    const users = await prisma.user.findMany({
      include: {
        economy: true,
        levels: true,
        inventory: true,
        pets: true,
      },
    });

    const players: Record<string, SyncablePlayer> = {};
    for (const user of users) {
      if (!user.economy && !user.levels && user.inventory.length === 0) continue;
      const inventory: Record<string, number> = {};
      for (const item of user.inventory) {
        inventory[item.itemName] = item.quantity;
      }
      const firstPet = user.pets[0];
      const restored: SyncablePlayer = {
        jid: user.jid,
        name: user.name || 'Adventurer',
        wallet: user.economy?.wallet ?? 500,
        bank: user.economy?.bank ?? 0,
        xp: user.levels?.xp ?? 0,
        inventory,
        skills: { hunting: 0, crafting: 0, farming: 0, fishing: 0, mining: 0, combat: 0 },
        pet: firstPet
          ? { name: firstPet.name, type: firstPet.type, hunger: 100, xp: firstPet.xp }
          : undefined,
      };
      players[user.jid] = restored;
      playerSnapshots.set(
        user.jid,
        JSON.stringify({
          name: restored.name,
          wallet: restored.wallet,
          bank: restored.bank,
          xp: restored.xp,
          inventory: restored.inventory,
          pet: restored.pet,
        })
      );
    }

    return players;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err }, 'Failed hydrating economy from PostgreSQL');
    return {};
  }
}

export function syncReminderToDb(reminder: Reminder): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  enqueueDbWrite('upsertReminder', async () => {
    const payload = JSON.stringify({
      chatJid: reminder.chatJid,
      ownerId: reminder.ownerId,
      ownerJid: reminder.ownerJid,
      text: reminder.text,
    });
    await prisma.reminder.upsert({
      where: { id: reminder.id },
      update: {
        userId: reminder.ownerJid,
        message: payload,
        remindAt: new Date(reminder.dueAt),
        sent: false,
      },
      create: {
        id: reminder.id,
        userId: reminder.ownerJid,
        message: payload,
        remindAt: new Date(reminder.dueAt),
        sent: false,
      },
    });
  });
}

export function markReminderSentInDb(id: string): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  enqueueDbWrite('markReminderSent', async () => {
    await prisma.reminder.updateMany({
      where: { id },
      data: { sent: true },
    });
  });
}

export function deleteReminderFromDb(id: string): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  enqueueDbWrite('deleteReminder', async () => {
    await prisma.reminder.deleteMany({ where: { id } });
  });
}

export async function hydratePendingRemindersFromDb(): Promise<Reminder[]> {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return [];

  try {
    const rows = await prisma.reminder.findMany({ where: { sent: false } });
    const parsed: Reminder[] = [];
    for (const row of rows) {
      try {
        const meta = JSON.parse(row.message) as Partial<Reminder>;
        if (!meta.chatJid || !meta.ownerId || !meta.ownerJid || !meta.text) continue;
        parsed.push({
          id: row.id,
          chatJid: meta.chatJid,
          ownerId: meta.ownerId,
          ownerJid: meta.ownerJid,
          text: meta.text,
          dueAt: row.remindAt.getTime(),
        });
      } catch {
        // Ignore legacy/plain rows that lack structured chat context.
      }
    }
    return parsed;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err }, 'Failed hydrating reminders from PostgreSQL');
    return [];
  }
}

export function syncStickerPackToDb(pack: { id: string; name: string; author: string; stickerCount: number }): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  enqueueDbWrite('upsertStickerPack', async () => {
    await prisma.stickerPack.upsert({
      where: { id: pack.id },
      update: {
        name: pack.name,
        author: pack.author,
        stickerCount: pack.stickerCount,
      },
      create: {
        id: pack.id,
        name: pack.name,
        author: pack.author,
        stickerCount: pack.stickerCount,
      },
    });
  });
}

export function deleteStickerPackFromDb(id: string): void {
  const prisma = getPrismaClient();
  if (!prisma || !isDatabaseConnected()) return;

  enqueueDbWrite('deleteStickerPack', async () => {
    await prisma.stickerPack.deleteMany({ where: { id } });
  });
}
