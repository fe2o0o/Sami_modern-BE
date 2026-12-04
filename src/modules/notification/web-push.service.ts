import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { In, Repository } from 'typeorm';
import { createCipheriv, createECDH, createHash, createHmac, createPrivateKey, ECDH, generateKeyPairSync, KeyObject, randomBytes, sign } from 'crypto';
import { PushSubscription } from './entities/push-subscription.entity';
import { SystemSetting } from './entities/system-setting.entity';

/** Who a device belongs to: an ERP user or a portal employee. */
export type PushOwner = { userId: string; employeeId?: never } | { employeeId: string; userId?: never };

export interface PushMessage {
  /** Notification id (tag + click target). */
  id: string;
  type: string;
  title: string;
  body?: string | null;
  params?: Record<string, string | number> | null;
  link?: string | null;
  severity?: string;
}

export interface SubscribeInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string | null;
}

const b64u = (buf: Buffer): string => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s: string): Buffer => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** HKDF-Expand, one block (all our outputs are ≤ 32 bytes). */
function hkdfExpand(prk: Buffer, info: Buffer, length: number): Buffer {
  return createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, length);
}
const hmac = (key: Buffer, data: Buffer): Buffer => createHmac('sha256', key).update(data).digest();

/** "{name} طلب" + {name:"سارة"} → "سارة طلب" (Arabic source text; clients translate in-app). */
function fill(text: string | null | undefined, params: Record<string, string | number> | null | undefined): string {
  if (!text) return '';
  return text.replace(/\{(\w+)\}/g, (_, k: string) => (params && params[k] != null ? String(params[k]) : ''));
}

/**
 * Web Push (RFC 8030 / 8291 / 8292) without third-party packages:
 * VAPID-signed requests with an aes128gcm-encrypted payload, sent straight to
 * the browser's push service (FCM, Mozilla, Apple). Lets a notification reach
 * a closed ERP tab / portal app.
 *
 * Keys: env `VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` (base64url, raw P-256),
 * otherwise generated once and kept in `system_settings`. `VAPID_SUBJECT`
 * (mailto: or https:) identifies the sender to the push services.
 */
@Injectable()
export class WebPushService {
  private readonly logger = new Logger(WebPushService.name);
  private keys: { publicKey: string; privateKey: KeyObject } | null = null;
  private jwtCache = new Map<string, { token: string; exp: number }>();

  constructor(
    @InjectRepository(PushSubscription) private readonly subs: Repository<PushSubscription>,
    @InjectRepository(SystemSetting) private readonly settings: Repository<SystemSetting>,
    private readonly config: ConfigService,
  ) {}

  // ── keys ─────────────────────────────────────────────

  private async vapid(): Promise<{ publicKey: string; privateKey: KeyObject }> {
    if (this.keys) return this.keys;
    let pub = this.config.get<string>('VAPID_PUBLIC_KEY') ?? '';
    let priv = this.config.get<string>('VAPID_PRIVATE_KEY') ?? '';
    if (!pub || !priv) {
      const [p, k] = await Promise.all([this.settings.findOne({ where: { key: 'vapid.public' } }), this.settings.findOne({ where: { key: 'vapid.private' } })]);
      if (p && k) {
        pub = p.value;
        priv = k.value;
      } else {
        const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const jwk = publicKey.export({ format: 'jwk' });
        pub = b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x!), fromB64u(jwk.y!)]));
        priv = (privateKey.export({ format: 'jwk' }) as { d: string }).d;
        await this.settings.save([
          { key: 'vapid.public', value: pub },
          { key: 'vapid.private', value: priv },
        ]);
        this.logger.log('Generated Web Push (VAPID) keys');
      }
    }
    const raw = fromB64u(pub);
    const privateKey = createPrivateKey({
      key: { kty: 'EC', crv: 'P-256', d: priv, x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33, 65)) },
      format: 'jwk',
    });
    this.keys = { publicKey: pub, privateKey };
    return this.keys;
  }

  async publicKey(): Promise<string> {
    return (await this.vapid()).publicKey;
  }

  private async authHeader(endpoint: string): Promise<string> {
    const { publicKey, privateKey } = await this.vapid();
    const aud = new URL(endpoint).origin;
    const now = Math.floor(Date.now() / 1000);
    const cached = this.jwtCache.get(aud);
    if (cached && cached.exp - now > 3600) return `vapid t=${cached.token}, k=${publicKey}`;
    const exp = now + 12 * 3600;
    const sub = this.config.get<string>('VAPID_SUBJECT') || 'mailto:no-reply@famrix.local';
    const head = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const body = b64u(Buffer.from(JSON.stringify({ aud, exp, sub })));
    const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    const token = `${head}.${body}.${b64u(sig)}`;
    this.jwtCache.set(aud, { token, exp });
    return `vapid t=${token}, k=${publicKey}`;
  }

  // ── encryption (RFC 8291, aes128gcm) ────────────────

  /** `salt` / `server` (a keyed ECDH) only to reproduce the RFC 8291 test vector. */
  encrypt(payload: Buffer, p256dh: string, auth: string, salt = randomBytes(16), server?: ECDH): Buffer {
    const uaPublic = fromB64u(p256dh);
    const authSecret = fromB64u(auth);
    if (!server) {
      server = createECDH('prime256v1');
      server.generateKeys();
    }
    const asPublic = server.getPublicKey();
    const ecdhSecret = server.computeSecret(uaPublic);
    const prkKey = hmac(authSecret, ecdhSecret);
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
    const ikm = hkdfExpand(prkKey, keyInfo, 32);
    const prk = hmac(salt, ikm);
    const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);
    const cipher = createCipheriv('aes-128-gcm', cek, nonce);
    const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
    const rs = Buffer.alloc(4);
    rs.writeUInt32BE(4096);
    return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
  }

  // ── devices ─────────────────────────────────────────

  async subscribe(owner: PushOwner, input: SubscribeInput): Promise<{ ok: true }> {
    let url: URL;
    try {
      url = new URL(input.endpoint);
    } catch {
      throw new BadRequestException('اشتراك التنبيهات غير صالح');
    }
    if (url.protocol !== 'https:') throw new BadRequestException('اشتراك التنبيهات غير صالح');
    if (fromB64u(input.keys.p256dh).length !== 65 || fromB64u(input.keys.auth).length < 16) {
      throw new BadRequestException('اشتراك التنبيهات غير صالح');
    }
    const endpointHash = createHash('sha256').update(input.endpoint).digest('hex');
    const row = (await this.subs.findOne({ where: { endpointHash } })) ?? this.subs.create({ endpoint: input.endpoint, endpointHash });
    row.userId = owner.userId ?? null;
    row.employeeId = owner.employeeId ?? null;
    row.p256dh = input.keys.p256dh;
    row.auth = input.keys.auth;
    row.userAgent = input.userAgent?.slice(0, 200) ?? null;
    row.failures = 0;
    await this.subs.save(row);
    return { ok: true };
  }

  async unsubscribe(owner: PushOwner, endpoint: string): Promise<{ ok: true }> {
    const endpointHash = createHash('sha256').update(endpoint).digest('hex');
    await this.subs.delete(owner.userId ? { endpointHash, userId: owner.userId } : { endpointHash, employeeId: owner.employeeId });
    return { ok: true };
  }

  /** «لا تزعجني» on this device (null = unmute). */
  async mute(owner: PushOwner, endpoint: string, until: Date | null): Promise<{ ok: true }> {
    const endpointHash = createHash('sha256').update(endpoint).digest('hex');
    await this.subs.update(owner.userId ? { endpointHash, userId: owner.userId } : { endpointHash, employeeId: owner.employeeId }, { mutedUntil: until });
    return { ok: true };
  }

  // ── delivery ────────────────────────────────────────

  /** Push to every device of these users / employees. Fire-and-forget; never throws. */
  deliver(target: { userIds?: string[]; employeeIds?: string[] }, message: (owner: { userId?: string; employeeId?: string }) => PushMessage | null): void {
    void this.deliverNow(target, message).catch((err: Error) => this.logger.error(`push failed: ${err.message}`));
  }

  private async deliverNow(target: { userIds?: string[]; employeeIds?: string[] }, message: (owner: { userId?: string; employeeId?: string }) => PushMessage | null) {
    const where = [
      ...(target.userIds?.length ? [{ userId: In(target.userIds) }] : []),
      ...(target.employeeIds?.length ? [{ employeeId: In(target.employeeIds) }] : []),
    ];
    if (!where.length) return;
    const devices = await this.subs.find({ where });
    const now = Date.now();
    await Promise.all(
      devices
        .filter((d) => !d.mutedUntil || d.mutedUntil.getTime() <= now)
        .map(async (d) => {
          const m = message(d.userId ? { userId: d.userId } : { employeeId: d.employeeId! });
          if (m) await this.sendOne(d, m);
        }),
    );
  }

  private async sendOne(d: PushSubscription, m: PushMessage): Promise<void> {
    const payload = Buffer.from(
      JSON.stringify({
        id: m.id,
        type: m.type,
        title: fill(m.title, m.params),
        body: fill(m.body, m.params),
        link: m.link ?? null,
        severity: m.severity ?? 'info',
      }),
    );
    try {
      const res = await fetch(d.endpoint, {
        method: 'POST',
        headers: {
          Authorization: await this.authHeader(d.endpoint),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(24 * 3600),
          Urgency: m.severity === 'danger' || m.severity === 'warning' ? 'high' : 'normal',
          Topic: m.id.replace(/-/g, '').slice(0, 32),
        },
        body: new Uint8Array(this.encrypt(payload, d.p256dh, d.auth)),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404 || res.status === 410) {
        await this.subs.delete({ id: d.id });
        return;
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 200);
        this.logger.warn(`push ${res.status} (${new URL(d.endpoint).host}): ${text}`);
        await this.subs.update({ id: d.id }, { failures: d.failures + 1 });
        if (d.failures + 1 >= 20) await this.subs.delete({ id: d.id });
        return;
      }
      await this.subs.update({ id: d.id }, { failures: 0, lastSuccessAt: new Date() });
    } catch (err) {
      this.logger.warn(`push error (${new URL(d.endpoint).host}): ${(err as Error).message}`);
    }
  }
}
