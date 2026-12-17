import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from '@whiskeysockets/baileys';
import pino from 'pino';

export type WhatsAppState = 'DISCONNECTED' | 'CONNECTING' | 'PAIRING' | 'CONNECTED';

export interface WhatsAppStatusDto {
  state: WhatsAppState;
  /** Linked number (digits), when connected. */
  phone: string | null;
  /** 8-character code to type in WhatsApp > Linked devices > Link with phone number, while PAIRING. */
  pairingCode: string | null;
  /** Dev/test: every message goes to this number instead of the real recipient. */
  redirectTo: string | null;
  queued: number;
}

type Socket = ReturnType<typeof makeWASocket>;

/** Seconds between two messages (random in range): slow sending lowers the risk of the number being banned. */
const MIN_GAP_MS = 4_000;
const MAX_GAP_MS = 9_000;
const MAX_QUEUE = 500;

const digits = (phone: string) => phone.replace(/\D/g, '');

/**
 * WhatsApp Lite (management 2026-12-17): an unofficial channel through a linked WhatsApp device (WhatsApp Web
 * protocol, Baileys). The session lives in WHATSAPP_AUTH_DIR (default .whatsapp-auth, gitignored, secret). Messages
 * are queued and sent slowly, one at a time. WHATSAPP_REDIRECT_TO (testing) sends every message to one number,
 * prefixed with the real recipient. Never throws to callers; logs no phone number or message text.
 */
@Injectable()
export class WhatsAppService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('WhatsApp');
  private sock: Socket | null = null;
  private state: WhatsAppState = 'DISCONNECTED';
  private pairingCode: string | null = null;
  private queue: { to: string; text: string }[] = [];
  private draining = false;
  private stopped = false;

  constructor(private readonly config: ConfigService) {}

  private get authDir() {
    return path.resolve(this.config.get<string>('WHATSAPP_AUTH_DIR') ?? '.whatsapp-auth');
  }
  get redirectTo(): string | null {
    const v = this.config.get<string>('WHATSAPP_REDIRECT_TO')?.trim();
    return v ? digits(v) : null;
  }

  async onModuleInit() {
    // Reconnect on boot when a linked session exists (nothing happens until someone links a device).
    try {
      await fs.access(path.join(this.authDir, 'creds.json'));
      void this.connect();
    } catch { /* not linked */ }
  }
  async onModuleDestroy() {
    this.stopped = true;
    this.sock?.end(undefined);
  }

  status(): WhatsAppStatusDto {
    const me = this.sock?.user?.id?.split(':')[0]?.split('@')[0] ?? null;
    return { state: this.state, phone: this.state === 'CONNECTED' ? me : null, pairingCode: this.state === 'PAIRING' ? this.pairingCode : null, redirectTo: this.redirectTo, queued: this.queue.length };
  }

  get connected() {
    return this.state === 'CONNECTED';
  }

  /** Opens the connection; with `pairPhone` (not yet linked) asks WhatsApp for a pairing code for that number. */
  async connect(pairPhone?: string): Promise<WhatsAppStatusDto> {
    if (this.state === 'CONNECTED' || (this.state === 'CONNECTING' && !pairPhone)) return this.status();
    this.stopped = false;
    this.sock?.end(undefined);
    this.state = 'CONNECTING';
    this.pairingCode = null;
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined as never }));
    const sock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      browser: ['Lets Relax', 'Chrome', '1.0'],
    });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'open') {
        this.state = 'CONNECTED';
        this.pairingCode = null;
        this.logger.log('WhatsApp linked device connected.');
        void this.drain();
      }
      if (u.connection === 'close') {
        const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        this.state = 'DISCONNECTED';
        this.logger.warn(`WhatsApp connection closed${loggedOut ? ' (logged out)' : ''}.`);
        if (loggedOut) void fs.rm(this.authDir, { recursive: true, force: true });
        else if (!this.stopped && sock === this.sock) setTimeout(() => void this.connect(), 5_000);
      }
    });
    if (pairPhone && !state.creds.registered) {
      // The code can be requested once the socket is up; wait briefly for the handshake.
      await new Promise((r) => setTimeout(r, 2_500));
      try {
        this.pairingCode = await sock.requestPairingCode(digits(pairPhone));
        this.state = 'PAIRING';
      } catch {
        this.logger.error('WhatsApp pairing code request failed.');
        this.state = 'DISCONNECTED';
      }
    }
    return this.status();
  }

  /** Unlinks this device and deletes the stored session. */
  async logout(): Promise<WhatsAppStatusDto> {
    this.stopped = true;
    try { await this.sock?.logout(); } catch { /* already closed */ }
    this.sock = null;
    this.state = 'DISCONNECTED';
    this.pairingCode = null;
    await fs.rm(this.authDir, { recursive: true, force: true });
    return this.status();
  }

  /**
   * Queues one message. Returns false when it cannot be sent (not linked, no number, queue full) so the caller can
   * fall back to another channel. `to` is an international number (e.g. +9665…).
   */
  enqueue(to: string | null | undefined, text: string): boolean {
    if (!this.connected || !to || this.queue.length >= MAX_QUEUE) return false;
    const redirect = this.redirectTo;
    this.queue.push(redirect ? { to: redirect, text: `[تجربة: الرسالة الأصلية لـ ${to}]\n${text}` } : { to: digits(to), text });
    void this.drain();
    return true;
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length && this.connected && this.sock) {
        const m = this.queue.shift()!;
        try {
          await this.sock.sendMessage(`${m.to}@s.whatsapp.net`, { text: m.text });
        } catch {
          this.logger.error('A WhatsApp message could not be sent.');
        }
        await new Promise((r) => setTimeout(r, MIN_GAP_MS + Math.random() * (MAX_GAP_MS - MIN_GAP_MS)));
      }
    } finally {
      this.draining = false;
    }
  }
}
