import {
  Browsers,
  default as makeWASocket,
  AuthenticationState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
  WASocket,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode';
import logger from './logger';
import config from '../config';
import * as fs from 'fs';
import * as path from 'path';

interface ConnectionManagerOptions {
  sessionPath?: string;
  onQR?: (qr: string) => Promise<void>;
  onPairingCode?: (code: string) => Promise<void>;
  onAuthCleared?: () => void;
  onConnected?: (socket: WASocket) => Promise<void>;
  onDisconnected?: (reason?: DisconnectReason) => Promise<void>;
}

export type AuthConnectionState =
  | 'idle'
  | 'connecting'
  | 'waiting_qr'
  | 'waiting_pairing'
  | 'open'
  | 'reconnecting';

export interface AuthDebugState {
  state: AuthConnectionState;
  mode: 'pairing' | 'qr';
  pairingPhoneMasked: string | null;
  lastDisconnectReason: number | null;
  lastAuthError: string | null;
  retryCount: number;
}

export class ConnectionManager {
  private socket: WASocket | null = null;
  private options: ConnectionManagerOptions;
  private retryCount: number = 0;
  private readonly maxRetries: number = 10;
  private pairingCodeRequested = false;
  private pairingPhoneNumber: string | null = config.AUTH_PHONE_NUMBER?.replace(/\D/g, '') || null;
  private authConnectionState: AuthConnectionState = 'idle';
  private lastDisconnectReason?: number;
  private lastAuthError?: string;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(options: ConnectionManagerOptions = {}) {
    this.options = {
      sessionPath: config.SESSION_PATH,
      ...options,
    };

    if (!fs.existsSync(this.options.sessionPath!)) {
      fs.mkdirSync(this.options.sessionPath!, { recursive: true });
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(delayMs: number): void {
    this.clearReconnectTimer();
    this.authConnectionState = 'reconnecting';
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch((err) => {
        this.lastAuthError = (err as Error)?.message || 'Reconnect failed';
        logger.error({ err }, 'Scheduled WhatsApp reconnect failed');
      });
    }, delayMs);
  }

  private getRetryDelay(reason?: number): number {
    if (reason === 405) {
      const baseDelay = 60000;
      const exponentialDelay = baseDelay * Math.pow(1.5, Math.min(this.retryCount, 5));
      return Math.min(exponentialDelay, 300000);
    }
    return 5000;
  }

  private async requestPairingCodeIfNeeded(
    sock: WASocket,
    state: AuthenticationState,
    saveCreds: () => Promise<void>
  ): Promise<void> {
    const phoneNumber = this.pairingPhoneNumber;
    if (this.socket !== sock || !phoneNumber || state.creds.registered || this.pairingCodeRequested) return;

    this.pairingCodeRequested = true;
    this.authConnectionState = 'waiting_pairing';

    try {
      const code = await sock.requestPairingCode(phoneNumber);
      if (this.socket !== sock) return;
      this.lastAuthError = undefined;
      logger.info(`Pairing code: ${code}`);
      await this.options.onPairingCode?.(code);
    } catch (err) {
      if (!state.creds.registered && state.creds.me?.id === `${phoneNumber}@s.whatsapp.net`) {
        state.creds.me = undefined;
        state.creds.pairingCode = undefined;
        await saveCreds();
      }

      this.pairingCodeRequested = false;
      this.lastAuthError = (err as Error)?.message || 'Failed to request pairing code';
      logger.error({ err }, 'Failed to request pairing code');
    }
  }

  private async clearStalePairingCreds(state: AuthenticationState, saveCreds: () => Promise<void>): Promise<void> {
    if (state.creds.registered || !state.creds.me?.id) return;
    if (!state.creds.pairingCode && state.creds.me.name !== '~') return;

    state.creds.me = undefined;
    state.creds.pairingCode = undefined;
    await saveCreds();
  }

  getAuthDebugState(): AuthDebugState {
    const masked = this.pairingPhoneNumber
      ? this.pairingPhoneNumber.replace(/^(\d{2,4})\d+(\d{3,4})$/, '$1****$2')
      : null;
    return {
      state: this.authConnectionState,
      mode: this.pairingPhoneNumber ? 'pairing' : 'qr',
      pairingPhoneMasked: masked,
      lastDisconnectReason: this.lastDisconnectReason ?? null,
      lastAuthError: this.lastAuthError || null,
      retryCount: this.retryCount,
    };
  }

  purgeSessionAuthFiles(): void {
    const sessionDir = this.options.sessionPath!;
    try {
      if (fs.existsSync(sessionDir)) {
        const files = fs.readdirSync(sessionDir);
        for (const file of files) {
          if (
            file === 'creds.json' ||
            file.startsWith('app-state-sync-') ||
            file.startsWith('pre-key-') ||
            file.startsWith('session-') ||
            file.startsWith('sender-key-')
          ) {
            const filePath = path.join(sessionDir, file);
            try {
              fs.rmSync(filePath, { recursive: true, force: true });
            } catch (e) {
              logger.warn({ filePath, err: e }, 'Failed to remove session auth file');
            }
          }
        }
        logger.info('Purged stale session credentials');
      }
    } catch (err) {
      logger.error({ err }, 'Failed to purge session directory');
    }
  }

  async resetSession(options?: { phoneNumber?: string | null }): Promise<void> {
    logger.info('Resetting WhatsApp session requested...');
    if (options && 'phoneNumber' in options) {
      const normalized = options.phoneNumber?.replace(/\D/g, '') || '';
      this.pairingPhoneNumber = normalized || null;
    }
    this.disconnect();
    this.purgeSessionAuthFiles();
    this.retryCount = 0;
    this.pairingCodeRequested = false;
    this.lastDisconnectReason = undefined;
    this.lastAuthError = undefined;
    this.options.onAuthCleared?.();
    await this.connect();
  }

  async connect(): Promise<WASocket> {
    this.clearReconnectTimer();
    this.pairingCodeRequested = false;
    this.authConnectionState = 'connecting';

    const { state, saveCreds } = await useMultiFileAuthState(
      this.options.sessionPath!
    );
    await this.clearStalePairingCreds(state, saveCreds);

    const { version, isLatest, error } = await fetchLatestWaWebVersion({ timeout: 10000 } as any);

    if (error) {
      logger.warn({ err: error }, 'Could not fetch latest WhatsApp Web version, using bundled Baileys version');
    } else {
      logger.info({ version, isLatest }, 'Using WhatsApp Web version');
    }

    const sock = makeWASocket({
      auth: state,
      version,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: true,
      markOnlineOnConnect: false,
      qrTimeout: 60000,
      generateHighQualityLinkPreview: false,
      appStateMacVerification: {
        patch: false,
        snapshot: false,
      },
      shouldIgnoreJid: (jid) => Boolean(jid && config.IGNORE_NEWSLETTER_MESSAGES && jid.endsWith('@newsletter')),
    });
    this.socket = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      if (this.socket !== sock) return;
      const { connection, qr } = update;

      if (qr) {
        try {
          if (this.pairingPhoneNumber) {
            await this.requestPairingCodeIfNeeded(sock, state, saveCreds);
          } else if (this.options.onQR) {
            this.authConnectionState = 'waiting_qr';
            this.lastAuthError = undefined;
            const qrString = await qrcode.toString(qr, { type: 'terminal' });
            logger.info('QR Code received:');
            console.log(qrString);
            await this.options.onQR(qr);
          }
        } catch (err) {
          this.lastAuthError = (err as Error)?.message || 'Failed to handle auth QR';
          logger.error({ err }, 'Failed to handle auth QR');
        }
      }

      if (connection === 'close') {
        const err = update.lastDisconnect?.error as Error | undefined;
        const reason = new Boom(err)?.output?.statusCode;
        const isLoggedOut = reason === DisconnectReason.loggedOut || reason === 401;

        this.pairingCodeRequested = false;
        this.lastDisconnectReason = reason;
        this.lastAuthError = err?.message;
        this.options.onAuthCleared?.();

        if (this.options.onDisconnected) {
          await this.options.onDisconnected(reason);
        }

        if (isLoggedOut) {
          logger.warn('WhatsApp session was logged out / revoked (401). Purging stale auth and generating fresh QR / pairing code...');
          this.purgeSessionAuthFiles();
          this.retryCount = 0;
          this.scheduleReconnect(1000);
          return;
        }

        this.retryCount++;

        if (this.retryCount > this.maxRetries) {
          logger.error('Maximum retries reached. Purging stale auth and restarting pairing flow...');
          this.purgeSessionAuthFiles();
          this.retryCount = 0;
          this.scheduleReconnect(2000);
          return;
        }

        const delay = this.getRetryDelay(reason);
        const delayMinutes = (delay / 60000).toFixed(1);

        logger.info(
          { reason, attempt: this.retryCount, max: this.maxRetries },
          `Reconnecting in ${delayMinutes} minutes... (Attempt ${this.retryCount}/${this.maxRetries})`
        );

        this.scheduleReconnect(delay);
      } else if (connection === 'open') {
        this.retryCount = 0;
        this.pairingCodeRequested = false;
        this.authConnectionState = 'open';
        this.lastDisconnectReason = undefined;
        this.lastAuthError = undefined;
        logger.info('Connected to WhatsApp');
        if (this.options.onConnected && this.socket === sock) {
          await this.options.onConnected(sock);
        }
      }
    });

    return sock;
  }

  getSocket(): WASocket | null {
    return this.socket;
  }

  disconnect(): void {
    this.clearReconnectTimer();
    if (this.socket) {
      const current = this.socket;
      this.socket = null;
      current.end(undefined);
    }
  }
}

export default ConnectionManager;
