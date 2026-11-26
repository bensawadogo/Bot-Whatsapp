/**
 * Envoi de campagnes sur une VRAIE base : prise en charge atomique (un seul
 * envoi), figement des destinataires, opt-out STOP entre le ciblage et
 * l'envoi, aucun double envoi par numéro. Seul HTTP (Evolution) est simulé.
 * Voir jest.db.config.js.
 */
jest.mock('axios', () => require('../integration/helpers/mocks').axiosModule);
jest.mock('fedapay', () => require('../integration/helpers/mocks').fedapayModule);
jest.mock('../../src/config/logger', () => require('../integration/helpers/mocks').loggerModule);

import { prisma } from '../../src/config/database';
import { redis } from '../../src/config/redis';
import {
  claimCampaignForSending,
  runCampaignBatch,
  sendCampaign,
  setSendPauseForTests,
} from '../../src/modules/campaigns/campaign.dispatch';
import { http } from '../integration/helpers/fakes';

const IN_WINDOW = ['221770000011', '221770000012', '221770000013'];
const OUT_OF_WINDOW = '221770000014'; // dernier message il y a 3 jours
const STOPPED = '221770000015'; //        dans la fenêtre mais désinscrit
const hoursAgo = (h: number): Date => new Date(Date.now() - h * 3600_000);

async function seedContacts(): Promise<void> {
  for (const phone of IN_WINDOW) {
    await prisma.conversationLog.create({ data: { phone, fromMe: false, text: 'bonjour', createdAt: hoursAgo(2) } });
  }
  await prisma.conversationLog.create({ data: { phone: OUT_OF_WINDOW, fromMe: false, text: 'salut', createdAt: hoursAgo(72) } });
  await prisma.conversationLog.create({ data: { phone: STOPPED, fromMe: false, text: 'bonjour', createdAt: hoursAgo(1) } });
  await prisma.contactPreference.create({ data: { phone: STOPPED, marketingOptOutAt: new Date(), optOutKeyword: 'STOP' } });
}

async function newCampaign(overrides: Record<string, unknown> = {}): Promise<string> {
  const c = await prisma.campaign.create({
    data: {
      merchantId: 'admin',
      name: 'Promo test',
      type: 'PROMO',
      templateKey: 'ORDER_CONFIRMATION',
      templateParams: JSON.stringify(['Awa', 'ABC12345', '5000 FCFA']),
      targetSegment: 'ALL',
      ...overrides,
    },
  });
  return c.id;
}

const sentTo = (): string[] => http.sent.map((m) => m.to);

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
  if (redis.status === 'wait') await redis.connect();
  setSendPauseForTests(async () => undefined); // pas de pause de 2 s entre messages
});

beforeEach(async () => {
  await prisma.campaignContact.deleteMany();
  await prisma.campaign.deleteMany();
  await prisma.conversationLog.deleteMany();
  await prisma.contactPreference.deleteMany();
  await redis.flushdb();
  http.reset();
  await seedContacts();
});

afterAll(async () => {
  await prisma.campaignContact.deleteMany();
  await prisma.campaign.deleteMany();
  await prisma.conversationLog.deleteMany();
  await prisma.contactPreference.deleteMany();
  await prisma.$disconnect();
  redis.disconnect();
});

describe('envoi d’une campagne (sans template approuvé : fenêtre 24 h uniquement)', () => {
  it('seuls les contacts dans la fenêtre ET non désinscrits reçoivent le message, une seule fois', async () => {
    const id = await newCampaign();
    const result = await sendCampaign(id);

    expect(result).toMatchObject({ sent: 3, blocked: 0, completed: true });
    expect(sentTo().sort()).toEqual([...IN_WINDOW].sort());
    expect(sentTo()).not.toContain(OUT_OF_WINDOW);
    expect(sentTo()).not.toContain(STOPPED);

    const campaign = await prisma.campaign.findUniqueOrThrow({ where: { id } });
    expect(campaign).toMatchObject({ status: 'COMPLETED', totalTargeted: 3, totalSent: 3 });
    expect(campaign.sentAt).not.toBeNull();
  });

  it('chaque contact est suivi : SENT + sentAt + identifiant du message (accusés de réception)', async () => {
    const id = await newCampaign();
    await sendCampaign(id);
    const contacts = await prisma.campaignContact.findMany({ where: { campaignId: id } });
    expect(contacts).toHaveLength(3);
    for (const c of contacts) {
      expect(c.status).toBe('SENT');
      expect(c.sentAt).not.toBeNull();
      expect(c.wamid).toMatch(/^wamid-/);
    }
  });

  it('5 lancements SIMULTANÉS (double clic, deux onglets) : un seul envoi, aucun doublon', async () => {
    const id = await newCampaign();
    const results = await Promise.all(Array.from({ length: 5 }, () => sendCampaign(id)));

    expect(results.filter((r) => r?.sent === 3)).toHaveLength(1);
    expect(sentTo()).toHaveLength(3);
    expect(new Set(sentTo()).size).toBe(3);
    expect(await prisma.campaignContact.count({ where: { campaignId: id } })).toBe(3);
  });

  it('claimCampaignForSending : un seul gagnant, les autres reçoivent 409', async () => {
    const id = await newCampaign();
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimCampaignForSending(id)));
    expect(claims.filter((c) => c.ok)).toHaveLength(1);
    expect(claims.filter((c) => !c.ok && c.status === 409)).toHaveLength(5);
  });

  it('relancer une campagne terminée est refusé (409) et n’envoie rien', async () => {
    const id = await newCampaign();
    await sendCampaign(id);
    http.reset();
    const again = await sendCampaign(id);
    expect(again?.reason).toContain('non envoyable');
    expect(sentTo()).toHaveLength(0);
  });

  it('campagne inconnue : null', async () => {
    expect(await sendCampaign('00000000-0000-0000-0000-000000000000')).toBeNull();
  });
});

describe('opt-out entre le ciblage et l’envoi', () => {
  it('un contact qui répond STOP APRÈS la prise en charge ne reçoit rien (OPTED_OUT)', async () => {
    const id = await newCampaign();
    const claim = await claimCampaignForSending(id); // fige les 3 destinataires
    if (!claim.ok) throw new Error('prise en charge refusée');

    // Entre le ciblage et l'envoi, un destinataire se désinscrit
    const victim = IN_WINDOW[1] as string;
    await prisma.contactPreference.create({ data: { phone: victim, marketingOptOutAt: new Date(), optOutKeyword: 'STOP' } });

    const result = await runCampaignBatch(claim.campaign);

    expect(sentTo()).not.toContain(victim);
    expect(sentTo()).toHaveLength(2);
    expect(result.skipped).toBe(1);
    const row = await prisma.campaignContact.findUniqueOrThrow({
      where: { campaignId_phoneNumber: { campaignId: id, phoneNumber: victim } },
    });
    expect(row.status).toBe('OPTED_OUT');
  });
});

describe('reprise après pause', () => {
  it('campagne PAUSED : la reprise n’envoie qu’aux contacts restants (jamais deux fois au même numéro)', async () => {
    const id = await newCampaign();
    const claim = await claimCampaignForSending(id);
    if (!claim.ok) throw new Error('prise en charge refusée');
    // Un contact a déjà reçu le message avant la pause
    const done = IN_WINDOW[0] as string;
    await prisma.campaignContact.update({
      where: { campaignId_phoneNumber: { campaignId: id, phoneNumber: done } },
      data: { status: 'SENT', sentAt: new Date() },
    });
    await prisma.campaign.update({ where: { id }, data: { status: 'PAUSED' } });

    const result = await sendCampaign(id);

    expect(result?.sent).toBe(2);
    expect(sentTo()).not.toContain(done);
    expect(sentTo()).toHaveLength(2);
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id } })).status).toBe('COMPLETED');
  });

  it('pause manuelle pendant l’envoi : le lot s’arrête, le reste attend en PENDING', async () => {
    const id = await newCampaign();
    await prisma.campaign.update({ where: { id }, data: { status: 'DRAFT' } });
    const claim = await claimCampaignForSending(id);
    if (!claim.ok) throw new Error('prise en charge refusée');
    await prisma.campaign.update({ where: { id }, data: { status: 'PAUSED' } }); // le commerçant clique « pause »

    const result = await runCampaignBatch(claim.campaign);

    expect(result.paused).toBe(true);
    expect(sentTo()).toHaveLength(0);
    expect(await prisma.campaignContact.count({ where: { campaignId: id, status: 'PENDING' } })).toBe(3);
  });
});

describe('unicité en base', () => {
  it('(campagne, numéro) est UNIQUE : impossible d’avoir deux lignes pour le même contact', async () => {
    const id = await newCampaign();
    await prisma.campaignContact.create({ data: { campaignId: id, phoneNumber: IN_WINDOW[0] as string } });
    await expect(
      prisma.campaignContact.create({ data: { campaignId: id, phoneNumber: IN_WINDOW[0] as string } }),
    ).rejects.toThrow();
  });
});
