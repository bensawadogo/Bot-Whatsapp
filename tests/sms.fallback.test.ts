/**
 * Relais SMS des messages WhatsApp transactionnels non lus :
 *  - enregistrement (désactivé par défaut, wamid obligatoire, remplacement
 *    des suivis de livraison, jamais d'exception) ;
 *  - accusé « lu » / réponse du client → plus de SMS ;
 *  - job : ne prend QUE les messages non lus plus vieux que le délai,
 *    au plus une fois (réservation atomique), échec fournisseur reporté ou
 *    abandonné selon qu'il est sûr ou ambigu, réservation interrompue jamais
 *    renvoyée, expiration, purge, timer.
 *
 * Prisma est remplacé par un mini-magasin en mémoire : le compare-and-set
 * (updateMany conditionné au statut) est réellement exercé.
 */
type Row = Record<string, unknown>;

const mockRows: Row[] = [];
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
const mockFallback = { enabled: true, delayMinutes: 240, intervalMinutes: 5, batchSize: 50, maxAgeHours: 24 };
let mockFailNextWrite = false;

function mockFieldMatches(value: unknown, cond: unknown): boolean {
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
  if (cond !== null && typeof cond === 'object') {
    const c = cond as { lt?: Date; lte?: Date; in?: unknown[] };
    if (c.in !== undefined && !c.in.includes(value)) return false;
    if (c.lt !== undefined && !(value instanceof Date && value < c.lt)) return false;
    if (c.lte !== undefined && !(value instanceof Date && value <= c.lte)) return false;
    return true;
  }
  return value === cond;
}

function mockMatches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) =>
    key === 'OR'
      ? (cond as Row[]).some((alt) => mockMatches(row, alt))
      : mockFieldMatches(row[key] ?? null, cond),
  );
}

function mockApply(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    row[k] = typeof v === 'object' && v !== null && 'increment' in v ? (row[k] as number) + (v as { increment: number }).increment : v;
  }
  row.updatedAt = new Date();
}

function mockMaybeFail(): void {
  if (mockFailNextWrite) {
    mockFailNextWrite = false;
    throw new Error('base indisponible');
  }
}

let mockSeq = 0;
jest.mock('../src/config/database', () => ({
  prisma: {
    smsFallback: {
      upsert: async ({ where, create }: { where: { wamid: string }; create: Row }): Promise<Row> => {
        mockMaybeFail();
        const existing = mockRows.find((r) => r.wamid === where.wamid);
        if (existing) return existing;
        const row: Row = {
          id: `sms-${++mockSeq}`,
          attempts: 0,
          nextAttemptAt: null,
          readAt: null,
          claimedAt: null,
          smsSentAt: null,
          smsProviderId: null,
          lastError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...create,
        };
        mockRows.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }): Promise<{ count: number }> => {
        mockMaybeFail();
        const hits = mockRows.filter((r) => mockMatches(r, where));
        hits.forEach((r) => mockApply(r, data));
        return { count: hits.length };
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }): Promise<Row> => {
        mockMaybeFail();
        const row = mockRows.find((r) => r.id === where.id);
        if (!row) throw new Error('introuvable');
        mockApply(row, data);
        return row;
      },
      findMany: async ({ where, take }: { where: Row; take: number }): Promise<Row[]> =>
        mockRows
          .filter((r) => mockMatches(r, where))
          .sort((a, b) => (a.sentAt as Date).getTime() - (b.sentAt as Date).getTime())
          .slice(0, take)
          .map((r) => ({ id: r.id, phone: r.phone, smsText: r.smsText, attempts: r.attempts })),
      deleteMany: async ({ where }: { where: Row }): Promise<{ count: number }> => {
        const keep = mockRows.filter((r) => !mockMatches(r, where));
        const removed = mockRows.length - keep.length;
        mockRows.splice(0, mockRows.length, ...keep);
        return { count: removed };
      },
    },
  },
}));
jest.mock('../src/config/logger', () => ({ logger: mockLogger }));
jest.mock('../src/config/env', () => ({
  config: { sms: { fallback: mockFallback }, merchant: { name: 'Boutique Awa' } },
}));

import {
  MAX_SMS_ATTEMPTS,
  SMS_FALLBACK_RETENTION_DAYS,
  SMS_RETRY_BACKOFF_MS,
  SMS_STALE_CLAIM_MS,
  cancelSmsFallbacks,
  markSmsFallbackRead,
  processDueSmsFallbacks,
  registerSmsFallback,
  startSmsFallbackJob,
} from '../src/shared/sms/sms.fallback';
import { SmsProviderError, type SmsProvider } from '../src/shared/sms/sms.provider';

const PHONE = '221771234567';
const MIN = 60_000;
const SETTINGS = { delayMinutes: 240, batchSize: 50, maxAgeHours: 24 };

function makeProvider(impl?: (to: string, text: string) => Promise<{ id: string }>): SmsProvider & { send: jest.Mock } {
  return { name: 'test', send: jest.fn(impl ?? (async () => ({ id: 'prov-1' }))) };
}

async function seed(wamid: string, minutesAgo: number, over: Row = {}): Promise<Row> {
  await registerSmsFallback({ phone: PHONE, wamid, text: `Message ${wamid}`, kind: 'ORDER_CONFIRMATION' });
  const row = mockRows.find((r) => r.wamid === wamid) as Row;
  row.sentAt = new Date(Date.now() - minutesAgo * MIN);
  Object.assign(row, over);
  return row;
}

const byWamid = (wamid: string): Row => mockRows.find((r) => r.wamid === wamid) as Row;

beforeEach(() => {
  mockRows.length = 0;
  mockFallback.enabled = true;
  mockFailNextWrite = false;
});

describe('registerSmsFallback', () => {
  it('enregistre le message transactionnel PENDING avec un texte SMS raccourci et préfixé', async () => {
    const ok = await registerSmsFallback({
      phone: '+221 77 123 45 67',
      wamid: ' wamid.A ',
      text: '✅ *Commande confirmée* !\n\nRéférence : AB12\nTotal à payer à la livraison : 5 000 FCFA',
      kind: 'ORDER_CONFIRMATION',
    });

    expect(ok).toBe(true);
    expect(mockRows).toHaveLength(1);
    expect(mockRows[0]).toMatchObject({
      phone: PHONE,
      wamid: 'wamid.A',
      kind: 'ORDER_CONFIRMATION',
      status: 'PENDING',
      smsText: 'Boutique Awa: Commande confirmée! Référence: AB12 Total à payer à la livraison: 5 000 FCFA',
    });
  });

  it('désactivé (SMS_FALLBACK_ENABLED=false) → aucune écriture', async () => {
    mockFallback.enabled = false;
    expect(await registerSmsFallback({ phone: PHONE, wamid: 'w', text: 't', kind: 'ORDER_CONFIRMATION' })).toBe(false);
    expect(mockRows).toHaveLength(0);
  });

  it('sans wamid (réponse API sans identifiant) → non suivi, sans erreur', async () => {
    expect(await registerSmsFallback({ phone: PHONE, wamid: undefined, text: 't', kind: 'PAYMENT_CONFIRMATION' })).toBe(false);
    expect(await registerSmsFallback({ phone: PHONE, wamid: '  ', text: 't', kind: 'PAYMENT_CONFIRMATION' })).toBe(false);
    expect(mockRows).toHaveLength(0);
  });

  it('même wamid rejoué → une seule ligne', async () => {
    await registerSmsFallback({ phone: PHONE, wamid: 'w1', text: 'a', kind: 'PAYMENT_CONFIRMATION' });
    await registerSmsFallback({ phone: PHONE, wamid: 'w1', text: 'a', kind: 'PAYMENT_CONFIRMATION' });
    expect(mockRows).toHaveLength(1);
  });

  it('un nouveau suivi de livraison remplace le précédent encore en attente (pas les autres types)', async () => {
    await registerSmsFallback({ phone: PHONE, wamid: 'order', text: 'a', kind: 'ORDER_CONFIRMATION' });
    await registerSmsFallback({ phone: PHONE, wamid: 'route-1', text: 'b', kind: 'DELIVERY_UPDATE' });
    await registerSmsFallback({ phone: PHONE, wamid: 'route-2', text: 'c', kind: 'DELIVERY_UPDATE' });

    expect(byWamid('route-1').status).toBe('CANCELLED');
    expect(byWamid('route-2').status).toBe('PENDING');
    expect(byWamid('order').status).toBe('PENDING');
  });

  it("erreur base → false et journalisée, jamais d'exception", async () => {
    mockFailNextWrite = true;
    await expect(
      registerSmsFallback({ phone: PHONE, wamid: 'w', text: 't', kind: 'ORDER_CONFIRMATION' }),
    ).resolves.toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Relais SMS non enregistré'));
  });
});

describe('markSmsFallbackRead / cancelSmsFallbacks', () => {
  it('READ sur le wamid → statut READ, idempotent', async () => {
    await seed('w1', 10);
    expect(await markSmsFallbackRead('w1')).toBe(true);
    expect(byWamid('w1')).toMatchObject({ status: 'READ' });
    expect(byWamid('w1').readAt).toBeInstanceOf(Date);
    expect(await markSmsFallbackRead('w1')).toBe(false);
  });

  it('wamid inconnu ou vide → rien', async () => {
    await seed('w1', 10);
    expect(await markSmsFallbackRead('autre')).toBe(false);
    expect(await markSmsFallbackRead('')).toBe(false);
    expect(byWamid('w1').status).toBe('PENDING');
  });

  it('un message déjà relayé par SMS ne repasse pas en READ', async () => {
    await seed('w1', 300, { status: 'SMS_SENT' });
    expect(await markSmsFallbackRead('w1')).toBe(false);
    expect(byWamid('w1').status).toBe('SMS_SENT');
  });

  it('désactivé → aucune écriture', async () => {
    await seed('w1', 10);
    mockFallback.enabled = false;
    expect(await markSmsFallbackRead('w1')).toBe(false);
    expect(await cancelSmsFallbacks(PHONE, 'x')).toBe(0);
    expect(byWamid('w1').status).toBe('PENDING');
  });

  it('le client répond → seuls ses messages envoyés AVANT sont annulés', async () => {
    const before = new Date();
    await seed('old', 30);
    await seed('later', 0, { sentAt: new Date(before.getTime() + 1_000) });

    expect(await cancelSmsFallbacks('+221 77 123 45 67', 'le client a répondu', { before })).toBe(1);
    expect(byWamid('old')).toMatchObject({ status: 'CANCELLED', lastError: 'le client a répondu' });
    expect(byWamid('later').status).toBe('PENDING');
  });

  it('filtre par type (livraison terminée → seuls les suivis de livraison)', async () => {
    await seed('order', 30);
    await registerSmsFallback({ phone: PHONE, wamid: 'route', text: 'x', kind: 'DELIVERY_UPDATE' });

    expect(await cancelSmsFallbacks(PHONE, 'commande livrée', { kinds: ['DELIVERY_UPDATE'] })).toBe(1);
    expect(byWamid('route').status).toBe('CANCELLED');
    expect(byWamid('order').status).toBe('PENDING');
  });
});

describe('processDueSmsFallbacks', () => {
  it('ne relaie QUE les messages non lus plus vieux que le délai', async () => {
    await seed('stale', 241);
    await seed('fresh', 10);
    await seed('read', 300, { status: 'READ' });
    await seed('cancelled', 300, { status: 'CANCELLED' });
    const provider = makeProvider();

    const summary = await processDueSmsFallbacks(provider, SETTINGS);

    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(provider.send).toHaveBeenCalledWith(PHONE, 'Boutique Awa: Message stale');
    expect(summary).toMatchObject({ sent: 1, failed: 0, retried: 0, skipped: 0 });
    expect(byWamid('stale')).toMatchObject({ status: 'SMS_SENT', smsProviderId: 'prov-1', attempts: 1 });
    expect(byWamid('stale').smsSentAt).toBeInstanceOf(Date);
    expect(byWamid('fresh').status).toBe('PENDING');
    expect(byWamid('read').status).toBe('READ');
  });

  it('au plus une fois : un second passage ne renvoie rien', async () => {
    await seed('stale', 241);
    const provider = makeProvider();

    await processDueSmsFallbacks(provider, SETTINGS);
    const second = await processDueSmsFallbacks(provider, SETTINGS);

    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(second.sent).toBe(0);
  });

  it('au plus une fois : deux passages concurrents → un seul SMS (réservation atomique)', async () => {
    await seed('stale', 241);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = makeProvider(async () => {
      await gate;
      return { id: 'prov-x' };
    });

    const first = processDueSmsFallbacks(provider, SETTINGS);
    const second = processDueSmsFallbacks(provider, SETTINGS);
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(a.sent + b.sent).toBe(1);
  });

  it('respecte la taille de lot, plus anciens en premier', async () => {
    await seed('b', 250);
    await seed('a', 260);
    await seed('c', 245);
    const provider = makeProvider();

    await processDueSmsFallbacks(provider, { ...SETTINGS, batchSize: 2 });

    expect(provider.send.mock.calls.map((c) => c[1])).toEqual(['Boutique Awa: Message a', 'Boutique Awa: Message b']);
    expect(byWamid('c').status).toBe('PENDING');
  });

  it('échec SÛR du fournisseur (SMS non parti) → reporté avec délai, journalisé, renvoyé plus tard', async () => {
    await seed('stale', 241);
    const provider = makeProvider(async () => {
      throw new SmsProviderError('africastalking : HTTP 503', true);
    });

    const summary = await processDueSmsFallbacks(provider, SETTINGS);

    expect(summary).toMatchObject({ sent: 0, retried: 1, failed: 0 });
    const row = byWamid('stale');
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, lastError: 'africastalking : HTTP 503' });
    expect((row.nextAttemptAt as Date).getTime()).toBeGreaterThan(Date.now() + SMS_RETRY_BACKOFF_MS - 5_000);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Relais SMS reporté'));

    // Avant l'échéance : pas de nouvel essai
    await processDueSmsFallbacks(provider, SETTINGS);
    expect(provider.send).toHaveBeenCalledTimes(1);

    // Après l'échéance : nouvel essai, réussi
    provider.send.mockResolvedValueOnce({ id: 'prov-2' });
    await processDueSmsFallbacks(provider, SETTINGS, new Date(Date.now() + SMS_RETRY_BACKOFF_MS + MIN));
    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(byWamid('stale')).toMatchObject({ status: 'SMS_SENT', attempts: 2, smsProviderId: 'prov-2', lastError: null });
  });

  it(`échecs sûrs répétés → FAILED après ${MAX_SMS_ATTEMPTS} tentatives`, async () => {
    await seed('stale', 241);
    const provider = makeProvider(async () => {
      throw new SmsProviderError('twilio : HTTP 429', true);
    });

    let now = Date.now();
    for (let i = 0; i < MAX_SMS_ATTEMPTS + 2; i++) {
      await processDueSmsFallbacks(provider, SETTINGS, new Date(now));
      now += SMS_RETRY_BACKOFF_MS * MAX_SMS_ATTEMPTS + MIN;
    }

    expect(provider.send).toHaveBeenCalledTimes(MAX_SMS_ATTEMPTS);
    expect(byWamid('stale')).toMatchObject({ status: 'FAILED', attempts: MAX_SMS_ATTEMPTS });
  });

  it('échec AMBIGU ou définitif (timeout, numéro invalide…) → FAILED tout de suite, jamais renvoyé', async () => {
    await seed('timeout', 241);
    await seed('generic', 242);
    const provider = makeProvider(async (_to, text) => {
      if (text.endsWith('timeout')) throw new SmsProviderError('twilio : erreur réseau ECONNABORTED', false);
      throw new Error('boom');
    });

    const summary = await processDueSmsFallbacks(provider, SETTINGS);
    await processDueSmsFallbacks(provider, SETTINGS, new Date(Date.now() + 2 * 86_400_000));

    expect(summary.failed).toBe(2);
    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(byWamid('timeout')).toMatchObject({ status: 'FAILED', lastError: 'twilio : erreur réseau ECONNABORTED' });
    expect(byWamid('generic')).toMatchObject({ status: 'FAILED', lastError: 'boom' });
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Relais SMS abandonné'));
  });

  it('réservation SENDING interrompue (crash) → FAILED, jamais renvoyée', async () => {
    await seed('crash', 300, { status: 'SENDING', claimedAt: new Date(Date.now() - SMS_STALE_CLAIM_MS - MIN) });
    await seed('inflight', 300, { status: 'SENDING', claimedAt: new Date(Date.now() - MIN) });
    const provider = makeProvider();

    const summary = await processDueSmsFallbacks(provider, SETTINGS);

    expect(summary.interrupted).toBe(1);
    expect(provider.send).not.toHaveBeenCalled();
    expect(byWamid('crash')).toMatchObject({ status: 'FAILED' });
    expect(byWamid('inflight').status).toBe('SENDING');
  });

  it("SMS parti mais écriture SMS_SENT en échec → reste SENDING, jamais renvoyé", async () => {
    await seed('stale', 241);
    const provider = makeProvider(async () => {
      mockFailNextWrite = true; // l'écriture qui suit l'envoi échoue
      return { id: 'prov-1' };
    });

    await processDueSmsFallbacks(provider, SETTINGS);
    await processDueSmsFallbacks(provider, SETTINGS);
    expect(byWamid('stale').status).toBe('SENDING');
    expect(mockLogger.error).toHaveBeenCalled();

    await processDueSmsFallbacks(provider, SETTINGS, new Date(Date.now() + SMS_STALE_CLAIM_MS + MIN));
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(byWamid('stale').status).toBe('FAILED');
  });

  it('message trop ancien (> SMS_FALLBACK_MAX_AGE_HOURS) → EXPIRED, pas de SMS', async () => {
    await seed('old', 25 * 60);
    const provider = makeProvider();

    const summary = await processDueSmsFallbacks(provider, SETTINGS);

    expect(summary.expired).toBe(1);
    expect(provider.send).not.toHaveBeenCalled();
    expect(byWamid('old').status).toBe('EXPIRED');
  });

  it(`purge les lignes terminées de plus de ${SMS_FALLBACK_RETENTION_DAYS} jours, garde les autres`, async () => {
    const old = new Date(Date.now() - (SMS_FALLBACK_RETENTION_DAYS + 1) * 86_400_000);
    await seed('done-old', 10);
    await seed('done-new', 10);
    await seed('pending', 10);
    Object.assign(byWamid('done-old'), { status: 'SMS_SENT' });
    Object.assign(byWamid('done-new'), { status: 'READ' });
    byWamid('done-old').updatedAt = old;
    byWamid('pending').updatedAt = old;

    const summary = await processDueSmsFallbacks(makeProvider(), SETTINGS);

    expect(summary.purged).toBe(1);
    expect(mockRows.map((r) => r.wamid).sort()).toEqual(['done-new', 'pending']);
  });
});

describe('startSmsFallbackJob', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('passe toutes les intervalMinutes, ne chevauche jamais deux passages, et s’arrête', async () => {
    jest.useFakeTimers();
    await seed('stale', 241);
    let release: () => void = () => undefined;
    const provider = makeProvider(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ id: 'prov-1' });
        }),
    );

    const stop = startSmsFallbackJob(provider, { ...mockFallback, intervalMinutes: 5 });
    expect(provider.send).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(5 * MIN);
    expect(provider.send).toHaveBeenCalledTimes(1);

    // Le passage précédent tourne encore : le suivant est sauté
    await jest.advanceTimersByTimeAsync(5 * MIN);
    expect(provider.send).toHaveBeenCalledTimes(1);

    release();
    await jest.advanceTimersByTimeAsync(0);
    expect(byWamid('stale').status).toBe('SMS_SENT');

    stop();
    await seed('stale-2', 241);
    await jest.advanceTimersByTimeAsync(30 * MIN);
    expect(provider.send).toHaveBeenCalledTimes(1);
  });

  it("un passage en échec est journalisé sans arrêter le job", async () => {
    jest.useFakeTimers();
    mockFailNextWrite = true; // le 1er updateMany (réservations interrompues) échoue
    const stop = startSmsFallbackJob(makeProvider(), { ...mockFallback, intervalMinutes: 1 });

    await jest.advanceTimersByTimeAsync(MIN);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('Job de relais SMS en échec'));
    stop();
  });
});
