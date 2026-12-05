import { areJidsSameUser, isLidUser, jidNormalizedUser, type CacheStore, type proto, type WAMessage, type WAMessageContent } from '@whiskeysockets/baileys';

type TimedEntry = {
  value: unknown;
  expiresAt: number;
};

/** Bounded in-memory TTL cache implementing Baileys CacheStore without external runtime dependencies. */
export class TtlCacheStore implements CacheStore {
  private entries = new Map<string, TimedEntry>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 5000
  ) {}

  get<T>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  set<T>(key: string, value: T): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      value,
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  del(key: string): void {
    this.entries.delete(key);
  }

  flushAll(): void {
    this.entries.clear();
  }
}

/** Bounded message store backing Baileys getMessage() so retry receipts re-encrypt and resend reliably. */
export class MessageContentStore {
  private byScopedKey = new Map<string, proto.IMessage>();
  private byMessageId = new Map<string, proto.IMessage>();

  constructor(private readonly maxEntries = 2000) {}

  private putBounded(map: Map<string, proto.IMessage>, key: string, value: proto.IMessage): void {
    map.delete(key);
    if (map.size >= this.maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
    map.set(key, value);
  }

  remember(message: Partial<WAMessage> | undefined | null): void {
    const id = message?.key?.id;
    const content = message?.message;
    if (!id || !content) return;

    this.putBounded(this.byMessageId, id, content);

    const remoteJid = message?.key?.remoteJid;
    if (remoteJid) {
      this.putBounded(this.byScopedKey, `${remoteJid}:${id}`, content);
      const normalizedJid = jidNormalizedUser(remoteJid);
      if (normalizedJid && normalizedJid !== remoteJid) {
        this.putBounded(this.byScopedKey, `${normalizedJid}:${id}`, content);
      }
    }
  }

  rememberRaw(key: proto.IMessageKey | undefined, content: WAMessageContent | undefined | null): void {
    if (!key?.id || !content) return;
    this.remember({ key, message: content });
  }

  get(key: proto.IMessageKey): proto.IMessage | undefined {
    const id = key.id;
    if (!id) return undefined;

    if (key.remoteJid) {
      const direct = this.byScopedKey.get(`${key.remoteJid}:${id}`);
      if (direct) return direct;

      const normalizedJid = jidNormalizedUser(key.remoteJid);
      if (normalizedJid) {
        const normalized = this.byScopedKey.get(`${normalizedJid}:${id}`);
        if (normalized) return normalized;
      }
    }

    return this.byMessageId.get(id);
  }

  clear(): void {
    this.byScopedKey.clear();
    this.byMessageId.clear();
  }
}

/**
 * Rewrites self-chat targets addressed by own LID to own PN JID.
 * Baileys 6.7.x checks `user === meId.user` without checking `me.lid`,
 * which otherwise double-encrypts self-chat replies as both meJids and otherJids.
 */
export function normalizeOutgoingSelfJid(
  jid: string,
  me?: { id?: string; lid?: string } | null
): string {
  if (!jid || !me?.id || !me?.lid) return jid;
  if (isLidUser(jid) && areJidsSameUser(jid, me.lid)) {
    return jidNormalizedUser(me.id) || jid;
  }
  return jid;
}
