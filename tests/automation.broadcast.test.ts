/**
 * Broadcast planifié (automation.broadcast.ts) — n8n ne lance que des
 * campagnes DRAFT planifiées et échues ; jamais de reprise d'une campagne en
 * pause (garde-fou anti-ban) ; l'audience exclut les STOP (ciblage SQL).
 */
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/config/database', () => ({ prisma: { campaign: { findMany: jest.fn() } } }));
jest.mock('../src/modules/campaigns/campaign.service', () => ({
  claimCampaignForSending: jest.fn(),
  defaultMerchantId: jest.fn(() => 'admin'),
  getCampaignById: jest.fn(),
  runCampaignBatch: jest.fn(),
}));
jest.mock('../src/modules/campaigns/campaign.targeting', () => ({ countEligibleContacts: jest.fn() }));

import { prisma } from '../src/config/database';
import * as campaignService from '../src/modules/campaigns/campaign.service';
import { countEligibleContacts } from '../src/modules/campaigns/campaign.targeting';
import {
  getBroadcastAudience,
  launchDueCampaign,
  listDueCampaigns,
} from '../src/modules/automations/automation.broadcast';

const findMany = prisma.campaign.findMany as jest.Mock;
const getById = campaignService.getCampaignById as jest.Mock;
const claim = campaignService.claimCampaignForSending as jest.Mock;
const runBatch = campaignService.runCampaignBatch as jest.Mock;
const countEligible = countEligibleContacts as jest.Mock;

const NOW = new Date('2026-12-15T12:00:00Z');

function campaign(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'cmp-1',
    merchantId: 'admin',
    name: 'Fêtes',
    type: 'BROADCAST',
    status: 'DRAFT',
    scheduledAt: new Date('2026-12-15T11:00:00Z'),
    metaTemplateName: 'promo_fetes',
    ...overrides,
  };
}

beforeEach(() => {
  findMany.mockReset();
  getById.mockReset();
  claim.mockReset();
  runBatch.mockReset().mockResolvedValue({ sent: 0 });
  countEligible.mockReset();
});

describe('getBroadcastAudience', () => {
  it('délègue au ciblage SQL opt-in (STOP exclus) et ne renvoie qu’un COMPTE', async () => {
    countEligible.mockResolvedValue(42);
    expect(await getBroadcastAudience('ACTIVE_30', true)).toEqual({ segment: 'ACTIVE_30', windowOnly: true, count: 42 });
    expect(countEligible).toHaveBeenCalledWith('admin', 'ACTIVE_30', { inWindowOnly: true });
  });
});

describe('listDueCampaigns', () => {
  it('DRAFT, BROADCAST/REACTIVATION, planifiées et échues, du commerçant courant', async () => {
    findMany.mockResolvedValue([
      {
        ...campaign(),
        targetSegment: 'ALL',
        totalTargeted: 12,
      },
    ]);

    const due = await listDueCampaigns(NOW);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        merchantId: 'admin',
        status: 'DRAFT',
        type: { in: ['BROADCAST', 'REACTIVATION'] },
        scheduledAt: { not: null, lte: NOW },
      },
      orderBy: { scheduledAt: 'asc' },
      take: 20,
    });
    expect(due).toEqual([
      {
        id: 'cmp-1',
        name: 'Fêtes',
        type: 'BROADCAST',
        targetSegment: 'ALL',
        scheduledAt: '2026-12-15T11:00:00.000Z',
        totalTargeted: 12,
        usesApprovedTemplate: true,
      },
    ]);
  });
});

describe('launchDueCampaign', () => {
  it('campagne planifiée échue → prise en charge atomique puis lot en arrière-plan', async () => {
    getById.mockResolvedValue(campaign());
    claim.mockResolvedValue({ ok: true, campaign: { id: 'cmp-1' } });
    jest.useFakeTimers({ doNotFake: ['nextTick'] });
    try {
      expect(await launchDueCampaign('cmp-1', NOW)).toEqual({ ok: true, campaignId: 'cmp-1' });
      expect(claim).toHaveBeenCalledWith('cmp-1');
      expect(runBatch).not.toHaveBeenCalled(); // la réponse n'attend pas l'envoi
      jest.runAllTimers();
      expect(runBatch).toHaveBeenCalledWith({ id: 'cmp-1' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('introuvable ou d’un autre commerçant → 404', async () => {
    getById.mockResolvedValueOnce(null).mockResolvedValueOnce(campaign({ merchantId: 'autre' }));
    expect(await launchDueCampaign('x', NOW)).toMatchObject({ ok: false, status: 404 });
    expect(await launchDueCampaign('x', NOW)).toMatchObject({ ok: false, status: 404 });
    expect(claim).not.toHaveBeenCalled();
  });

  it.each([
    ['en pause (manuelle, blockRate, qualité ou fin de lot)', { status: 'PAUSED' }],
    ['déjà en cours', { status: 'ACTIVE' }],
    ['terminée', { status: 'COMPLETED' }],
    ['CTWA (pilotée par les pubs)', { type: 'CTWA' }],
    ['non planifiée', { scheduledAt: null }],
    ['planifiée dans le futur', { scheduledAt: new Date('2026-12-15T13:00:00Z') }],
  ])('%s → 409, jamais lancée', async (_label, overrides) => {
    getById.mockResolvedValue(campaign(overrides));
    expect(await launchDueCampaign('cmp-1', NOW)).toMatchObject({ ok: false, status: 409 });
    expect(claim).not.toHaveBeenCalled();
    expect(runBatch).not.toHaveBeenCalled();
  });

  it('prise en charge refusée (double exécution n8n) → 409, un seul envoi', async () => {
    getById.mockResolvedValue(campaign());
    claim.mockResolvedValue({ ok: false, status: 409, error: 'Envoi déjà en cours pour cette campagne' });
    expect(await launchDueCampaign('cmp-1', NOW)).toEqual({
      ok: false,
      status: 409,
      error: 'Envoi déjà en cours pour cette campagne',
    });
    expect(runBatch).not.toHaveBeenCalled();
  });
});
