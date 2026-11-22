/**
 * Campagnes : prise en charge atomique, envoi par lots, garde-fous Meta
 * (plafond horaire, STOP, blockRate, pause manuelle) et cycle de vie.
 *
 * Prisma est remplacé par un mini-magasin en mémoire (campaign + campaignContact)
 * pour tester le comportement réel (compare-and-set, statuts) plutôt que
 * l'ordre exact des appels.
 */
type Row = Record<string, unknown>;

const mockCampaigns = new Map<string, Row>();
let mockContacts: Row[] = [];
let mockTargets: string[] = [];
const mockQuality = jest.fn();
const mockSendTemplate = jest.fn();
const mockTrySendText = jest.fn();
const mockOptedOut = jest.fn();

function mockStatusMatches(actual: unknown, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (typeof cond === 'object' && cond !== null && 'in' in cond) {
    return (cond as { in: unknown[] }).in.includes(actual);
  }
  return actual === cond;
}

function mockContactMatches(c: Row, where: Row): boolean {
  if (where.campaignId !== undefined && c.campaignId !== where.campaignId) return false;
  if (where.phoneNumber !== undefined && c.phoneNumber !== where.phoneNumber) return false;
  if (!mockStatusMatches(c.status, where.status)) return false;
  const sentAt = where.sentAt as { gte?: Date; not?: null } | undefined;
  if (sentAt?.gte && !(c.sentAt instanceof Date && c.sentAt >= sentAt.gte)) return false;
  if (sentAt && 'not' in sentAt && (c.sentAt === null || c.sentAt === undefined)) return false;
  return true;
}

function mockApply(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'object' && v !== null && 'increment' in v) {
      row[k] = (row[k] as number) + (v as { increment: number }).increment;
    } else {
      row[k] = v;
    }
  }
}

jest.mock('../src/config/database', () => ({
  prisma: {
    campaign: {
      findUnique: async ({ where }: { where: { id: string } }): Promise<Row | null> =>
        mockCampaigns.get(where.id) ?? null,
      updateMany: async ({ where, data }: { where: Row; data: Row }): Promise<{ count: number }> => {
        const row = mockCampaigns.get(where.id as string);
        if (!row || !mockStatusMatches(row.status, where.status)) return { count: 0 };
        mockApply(row, data);
        return { count: 1 };
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }): Promise<Row> => {
        const row = mockCampaigns.get(where.id) as Row;
        mockApply(row, data);
        return row;
      },
      create: async ({ data }: { data: Row }): Promise<Row> => {
        const row = { ...mockBaseRow(), ...data, id: 'created-1' };
        mockCampaigns.set('created-1', row);
        return row;
      },
    },
    campaignContact: {
      createMany: async ({ data }: { data: Row[] }): Promise<{ count: number }> => {
        for (const d of data) {
          const exists = mockContacts.some(
            (c) => c.campaignId === d.campaignId && c.phoneNumber === d.phoneNumber,
          );
          if (!exists) mockContacts.push({ status: 'PENDING', sentAt: null, ...d });
        }
        return { count: data.length };
      },
      findMany: async ({ where, take }: { where: Row; take: number }): Promise<Row[]> =>
        mockContacts
          .filter((c) => mockContactMatches(c, where))
          .sort((a, b) => String(a.phoneNumber).localeCompare(String(b.phoneNumber)))
          .slice(0, take)
          .map((c) => ({ phoneNumber: c.phoneNumber })),
      updateMany: async ({ where, data }: { where: Row; data: Row }): Promise<{ count: number }> => {
        const hits = mockContacts.filter((c) => mockContactMatches(c, where));
        hits.forEach((c) => mockApply(c, data));
        return { count: hits.length };
      },
      update: async ({
        where,
        data,
      }: {
        where: { campaignId_phoneNumber: { campaignId: string; phoneNumber: string } };
        data: Row;
      }): Promise<void> => {
        const key = where.campaignId_phoneNumber;
        const c = mockContacts.find(
          (x) => x.campaignId === key.campaignId && x.phoneNumber === key.phoneNumber,
        ) as Row;
        mockApply(c, data);
      },
      count: async ({ where }: { where: Row }): Promise<number> =>
        mockContacts.filter((c) => mockContactMatches(c, where)).length,
      groupBy: async (): Promise<unknown[]> => [],
    },
  },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/shared/meta.compliance', () => ({
  isMarketingOptedOut: (p: string): Promise<boolean> => mockOptedOut(p) as Promise<boolean>,
}));
// Le dispatch utilise les variantes « tracked » (SendOutcome). Les mocks historiques
// renvoient un booléen (parti / bloqué) : converti ici ; un test peut aussi
// résoudre { delivered, messageId } pour simuler l'identifiant renvoyé par l'API.
const mockToOutcome = (r: unknown): { delivered: boolean; messageId?: string } =>
  typeof r === 'boolean' ? { delivered: r } : (r as { delivered: boolean; messageId?: string });
jest.mock('../src/shared/sender', () => ({
  messageSender: {
    sendTemplateTracked: async (...a: unknown[]): Promise<unknown> => mockToOutcome(await mockSendTemplate(...a)),
    trySendTextTracked: async (...a: unknown[]): Promise<unknown> => mockToOutcome(await mockTrySendText(...a)),
  },
}));
jest.mock('../src/shared/templates', () => ({
  TEMPLATES: { promo: {} },
  renderTemplate: (): string => 'CORPS-PROMO',
}));
jest.mock('../src/shared/tenant', () => ({ SINGLE_TENANT_MERCHANT_ID: 'm1' }));
jest.mock('../src/modules/campaigns/campaign.quality', () => ({
  checkQualityBeforeSend: (...a: unknown[]): unknown => mockQuality(...a),
}));
jest.mock('../src/modules/campaigns/campaign.targeting', () => ({
  ELIGIBLE_PAGE_SIZE: 3,
  segmentRequiresTemplate: (s: string): boolean => s === 'DORMANT',
  countEligibleContacts: async (): Promise<number> => mockTargets.length,
  getEligibleContacts: async (
    _merchantId: string,
    _segment: string,
    opts: { take: number; afterPhone?: string },
  ): Promise<string[]> =>
    mockTargets.filter((p) => !opts.afterPhone || p > opts.afterPhone).slice(0, opts.take),
}));

import {
  claimCampaignForSending,
  runCampaignBatch,
  sendCampaign,
  setSendPauseForTests,
} from '../src/modules/campaigns/campaign.dispatch';
import {
  createCampaign,
  getCampaignStats,
  isWindowOnly,
  pauseCampaign,
  toCampaign,
} from '../src/modules/campaigns/campaign.lifecycle';

function mockBaseRow(): Row {
  return {
    id: 'c1',
    merchantId: 'm1',
    name: 'Promo',
    type: 'BROADCAST',
    status: 'DRAFT',
    templateKey: 'promo',
    templateParams: '["10%"]',
    metaTemplateName: 'promo_approved',
    metaTemplateLanguage: 'fr',
    targetSegment: 'ALL',
    scheduledAt: null,
    sentAt: null,
    totalTargeted: 0,
    totalSent: 0,
    totalDelivered: 0,
    totalRead: 0,
    totalReplied: 0,
    totalOrders: 0,
    revenueGenerated: 0,
    qualityScore: 'GREEN',
    blockRate: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function seedCampaign(over: Row = {}): Row {
  const row = { ...mockBaseRow(), ...over };
  mockCampaigns.set(row.id as string, row);
  return row;
}

function seedContacts(n: number, campaignId = 'c1'): string[] {
  const phones = Array.from({ length: n }, (_, i) => `22507${String(i + 1).padStart(6, '0')}`);
  phones.forEach((phoneNumber) =>
    mockContacts.push({ campaignId, phoneNumber, status: 'PENDING', sentAt: null }),
  );
  return phones;
}

const statusOf = (phone: string): unknown =>
  mockContacts.find((c) => c.phoneNumber === phone)?.status;
const countStatus = (s: string): number => mockContacts.filter((c) => c.status === s).length;

beforeEach(() => {
  mockCampaigns.clear();
  mockContacts = [];
  mockTargets = [];
  mockQuality.mockReset().mockResolvedValue({
    rating: 'GREEN',
    allowed: true,
    reason: null,
    tier: 'TIER_1',
    dailyLimit: 1000,
    hourlyLimit: 40,
  });
  mockSendTemplate.mockReset().mockResolvedValue(true);
  mockTrySendText.mockReset().mockResolvedValue(true);
  mockOptedOut.mockReset().mockResolvedValue(false);
  setSendPauseForTests(() => Promise.resolve());
});

describe('claimCampaignForSending', () => {
  it('404 quand la campagne n’existe pas', async () => {
    await expect(claimCampaignForSending('nope')).resolves.toEqual({
      ok: false,
      status: 404,
      error: 'Campagne introuvable',
    });
  });

  it.each(['ACTIVE', 'COMPLETED'])('409 quand la campagne est %s', async (status) => {
    seedCampaign({ status });
    const r = await claimCampaignForSending('c1');
    expect(r).toMatchObject({ ok: false, status: 409 });
  });

  it('DRAFT → ACTIVE : fige les destinataires page par page et compte le total', async () => {
    seedCampaign();
    mockTargets = Array.from({ length: 7 }, (_, i) => `22507${String(i + 1).padStart(6, '0')}`);

    const r = await claimCampaignForSending('c1');

    expect(r.ok).toBe(true);
    expect(mockCampaigns.get('c1')).toMatchObject({ status: 'ACTIVE', totalTargeted: 7 });
    expect(mockCampaigns.get('c1')?.sentAt).toBeInstanceOf(Date);
    expect(mockContacts).toHaveLength(7);
    expect(countStatus('PENDING')).toBe(7);
  });

  it('deux envois simultanés : un seul est accepté (compare-and-set)', async () => {
    seedCampaign();
    mockTargets = ['22507000001'];

    const [a, b] = await Promise.all([claimCampaignForSending('c1'), claimCampaignForSending('c1')]);

    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const loser = a.ok ? b : a;
    expect(loser).toMatchObject({ ok: false, status: 409 });
    expect(mockContacts).toHaveLength(1);
  });

  it('PAUSED → ACTIVE (reprise) sans re-matérialiser ni écraser sentAt', async () => {
    const firstSent = new Date('2026-01-01');
    seedCampaign({ status: 'PAUSED', sentAt: firstSent, totalTargeted: 5 });
    mockTargets = ['22507000001'];

    const r = await claimCampaignForSending('c1');

    expect(r.ok).toBe(true);
    expect(mockContacts).toHaveLength(0);
    expect(mockCampaigns.get('c1')).toMatchObject({ status: 'ACTIVE', sentAt: firstSent });
  });
});

describe('runCampaignBatch', () => {
  const run = async (): Promise<ReturnType<typeof runCampaignBatch>> => {
    const campaign = toCampaign({ ...(mockCampaigns.get('c1') as Row) } as never);
    return runCampaignBatch(campaign);
  };

  it('qualité insuffisante : campagne pausée, aucun envoi', async () => {
    seedCampaign({ status: 'ACTIVE' });
    seedContacts(3);
    mockQuality.mockResolvedValue({ rating: 'RED', allowed: false, reason: 'score RED', tier: 'TIER_0', dailyLimit: 0, hourlyLimit: 0 });

    const r = await run();

    expect(r).toMatchObject({ sent: 0, paused: true, reason: 'score RED' });
    expect(mockCampaigns.get('c1')?.status).toBe('PAUSED');
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  it('envoie via le template approuvé, marque SENT et termine la campagne', async () => {
    seedCampaign({ status: 'ACTIVE' });
    const phones = seedContacts(3);

    const r = await run();

    expect(r).toMatchObject({ sent: 3, blocked: 0, skipped: 0, completed: true, paused: false });
    expect(mockSendTemplate).toHaveBeenCalledTimes(3);
    const msg = mockSendTemplate.mock.calls[0][1] as { name: string; category: string; language: string };
    expect(msg).toMatchObject({ name: 'promo_approved', category: 'MARKETING', language: 'fr' });
    phones.forEach((p) => expect(statusOf(p)).toBe('SENT'));
    expect(mockCampaigns.get('c1')).toMatchObject({ status: 'COMPLETED', totalSent: 3 });
  });

  it('campagne sans template Meta : texte libre, uniquement via trySendText', async () => {
    seedCampaign({ status: 'ACTIVE', metaTemplateName: null });
    seedContacts(2);

    const r = await run();

    expect(r.sent).toBe(2);
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockTrySendText).toHaveBeenCalledWith(expect.any(String), 'CORPS-PROMO');
  });

  it('plafond horaire : s’arrête, repasse PAUSED et indique les restants', async () => {
    seedCampaign({ status: 'ACTIVE' });
    seedContacts(12);
    mockQuality.mockResolvedValue({ rating: 'GREEN', allowed: true, reason: null, tier: 'TIER_1', dailyLimit: 1000, hourlyLimit: 5 });

    const r = await run();

    expect(r.sent).toBe(5);
    expect(r.paused).toBe(true);
    expect(r.completed).toBe(false);
    expect(r.reason).toContain('5/h');
    expect(r.reason).toContain('7 contact');
    expect(mockCampaigns.get('c1')?.status).toBe('PAUSED');
    expect(countStatus('PENDING')).toBe(7);
  });

  it('les envois de la dernière heure comptent dans le plafond (reprise immédiate)', async () => {
    seedCampaign({ status: 'ACTIVE' });
    seedContacts(3);
    // 5 envois déjà faits il y a 10 min pour cette campagne
    for (let i = 0; i < 5; i++) {
      mockContacts.push({ campaignId: 'c1', phoneNumber: `2250799000${i}`, status: 'SENT', sentAt: new Date(Date.now() - 600_000) });
    }
    mockQuality.mockResolvedValue({ rating: 'GREEN', allowed: true, reason: null, tier: 'TIER_1', dailyLimit: 1000, hourlyLimit: 5 });

    const r = await run();

    expect(r.sent).toBe(0);
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockCampaigns.get('c1')?.status).toBe('PAUSED');
  });

  it('un contact désinscrit (STOP) entre ciblage et envoi n’est jamais contacté', async () => {
    seedCampaign({ status: 'ACTIVE' });
    const [a, b] = seedContacts(2);
    mockOptedOut.mockImplementation((p: string) => Promise.resolve(p === a));

    const r = await run();

    expect(r).toMatchObject({ sent: 1, skipped: 1 });
    expect(statusOf(a as string)).toBe('OPTED_OUT');
    expect(statusOf(b as string)).toBe('SENT');
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    expect(mockSendTemplate.mock.calls[0][0]).toBe(b);
  });

  it('stocke le wamid renvoyé par l’API avec le statut SENT (template et texte libre)', async () => {
    seedCampaign({ status: 'ACTIVE' });
    const [a, b] = seedContacts(2);
    mockSendTemplate
      .mockResolvedValueOnce({ delivered: true, messageId: 'wamid.AAA' })
      .mockResolvedValueOnce({ delivered: true }); // réponse sans identifiant : jamais bloquant

    const r = await run();

    expect(r).toMatchObject({ sent: 2, completed: true });
    const rowA = mockContacts.find((c) => c.phoneNumber === a);
    const rowB = mockContacts.find((c) => c.phoneNumber === b);
    expect(rowA).toMatchObject({ status: 'SENT', wamid: 'wamid.AAA' });
    expect(rowA?.sentAt).toBeInstanceOf(Date);
    expect(rowB).toMatchObject({ status: 'SENT' });
    expect(rowB?.wamid).toBeUndefined();
  });

  it('texte libre (fenêtre 24 h) : le wamid est aussi stocké', async () => {
    seedCampaign({ status: 'ACTIVE', metaTemplateName: null });
    const [a] = seedContacts(1);
    mockTrySendText.mockResolvedValue({ delivered: true, messageId: 'wamid.TXT' });

    await run();

    expect(mockContacts.find((c) => c.phoneNumber === a)).toMatchObject({ status: 'SENT', wamid: 'wamid.TXT' });
  });

  it('refus d’un garde-fou Meta (retour false) : SKIPPED, pas compté comme blocage', async () => {
    seedCampaign({ status: 'ACTIVE' });
    const [a] = seedContacts(1);
    mockSendTemplate.mockResolvedValue(false);

    const r = await run();

    expect(r).toMatchObject({ sent: 0, blocked: 0, skipped: 1 });
    expect(statusOf(a as string)).toBe('SKIPPED');
  });

  it('blockRate > seuil : pause automatique et arrêt immédiat', async () => {
    seedCampaign({ status: 'ACTIVE' });
    seedContacts(15);
    mockSendTemplate.mockRejectedValue(new Error('blocked by user'));

    const r = await run();

    expect(r.paused).toBe(true);
    expect(r.reason).toMatch(/^BlockRate/);
    expect(r.blocked).toBe(10); // s'arrête dès les 10 premières tentatives
    expect(mockCampaigns.get('c1')?.status).toBe('PAUSED');
    expect(countStatus('PENDING')).toBe(5);
    expect(mockCampaigns.get('c1')?.blockRate).toBe(100);
  });

  it('pause manuelle pendant l’envoi : prise en compte au paquet suivant', async () => {
    seedCampaign({ status: 'ACTIVE' });
    seedContacts(25);
    let sends = 0;
    setSendPauseForTests(() => {
      sends += 1;
      if (sends === 10) (mockCampaigns.get('c1') as Row).status = 'PAUSED';
      return Promise.resolve();
    });

    const r = await run();

    expect(r).toMatchObject({ sent: 10, paused: true });
    expect(r.reason).toContain('pause');
    expect(countStatus('PENDING')).toBe(15);
  });
});

describe('sendCampaign', () => {
  it('retourne null si la campagne est inconnue', async () => {
    await expect(sendCampaign('nope')).resolves.toBeNull();
  });

  it('retourne la raison du refus (409) sans lever d’exception', async () => {
    seedCampaign({ status: 'COMPLETED' });
    const r = await sendCampaign('c1');
    expect(r).toMatchObject({ sent: 0, paused: false, completed: false });
    expect(r?.reason).toContain('COMPLETED');
  });

  it('DRAFT : cible, envoie et complète en un appel', async () => {
    seedCampaign();
    mockTargets = ['22507000001', '22507000002'];

    const r = await sendCampaign('c1');

    expect(r).toMatchObject({ sent: 2, completed: true });
    expect(mockCampaigns.get('c1')?.status).toBe('COMPLETED');
  });
});

describe('cycle de vie', () => {
  it('createCampaign refuse un template inconnu', async () => {
    const r = await createCampaign('m1', { name: 'x', type: 'BROADCAST', templateKey: 'inconnu', targetSegment: 'ALL' });
    expect(r).toMatchObject({ ok: false });
  });

  it('createCampaign refuse DORMANT sans template Meta approuvé (hors fenêtre 24 h)', async () => {
    const r = await createCampaign('m1', { name: 'x', type: 'REACTIVATION', templateKey: 'promo', targetSegment: 'DORMANT' });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('DORMANT');
  });

  it('createCampaign crée un DRAFT avec le volume ciblé', async () => {
    mockTargets = ['22507000001', '22507000002', '22507000003'];
    const r = await createCampaign('m1', {
      name: 'Promo',
      type: 'BROADCAST',
      templateKey: 'promo',
      metaTemplateName: '  promo_approved ',
      targetSegment: 'ALL',
    });
    expect(r.ok).toBe(true);
    expect((r as { campaign: { status: string; totalTargeted: number; metaTemplateName: string } }).campaign).toMatchObject({
      status: 'DRAFT',
      totalTargeted: 3,
      metaTemplateName: 'promo_approved',
    });
  });

  it('pauseCampaign : ACTIVE → PAUSED, mais jamais une campagne COMPLETED', async () => {
    seedCampaign({ id: 'a', status: 'ACTIVE' });
    seedCampaign({ id: 'b', status: 'COMPLETED' });
    await expect(pauseCampaign('a', 'test')).resolves.toMatchObject({ status: 'PAUSED' });
    await expect(pauseCampaign('b', 'test')).resolves.toMatchObject({ status: 'COMPLETED' });
    await expect(pauseCampaign('zzz', 'test')).resolves.toBeNull();
  });

  it('isWindowOnly : sans template Meta → fenêtre 24 h uniquement', () => {
    expect(isWindowOnly({ metaTemplateName: null })).toBe(true);
    expect(isWindowOnly({ metaTemplateName: 'promo_approved' })).toBe(false);
  });

  it('getCampaignStats : null si inconnue, sinon campagne + répartition', async () => {
    await expect(getCampaignStats('nope')).resolves.toBeNull();
    seedCampaign();
    await expect(getCampaignStats('c1')).resolves.toMatchObject({ campaign: { id: 'c1' }, contacts: [] });
  });
});
