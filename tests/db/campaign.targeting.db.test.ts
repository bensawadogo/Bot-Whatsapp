/**
 * Ciblage des campagnes : SQL BRUT (GROUP BY / HAVING / NOT EXISTS / curseur)
 * exécuté sur un VRAI PostgreSQL. C'est ce SQL qui décide à qui on envoie du
 * marketing : un contact désinscrit (STOP), hors fenêtre 24 h sans template ou
 * jamais opt-in ne doit JAMAIS sortir. Voir jest.db.config.js.
 */
import { prisma } from '../../src/config/database';
import {
  ELIGIBLE_PAGE_SIZE,
  countEligibleContacts,
  getEligibleContacts,
} from '../../src/modules/campaigns/campaign.targeting';

const NOW = new Date('2026-11-26T12:00:00Z');
const hoursAgo = (h: number): Date => new Date(NOW.getTime() - h * 3600_000);
const daysAgo = (d: number): Date => hoursAgo(d * 24);

const P = {
  recent: '221770000001', // écrit il y a 2 h  → dans la fenêtre 24 h
  week: '221770000002', //   écrit il y a 5 jours
  month2: '221770000003', // écrit il y a 60 jours
  dormant: '221770000004', // écrit il y a 200 jours
  optedOut: '221770000005', // récent MAIS a répondu STOP
  buyer: '221770000006', //  récent, a déjà commandé
  botOnly: '221770000007', // seulement des messages du bot (jamais écrit : pas d'opt-in)
  short: '1234567', //       numéro invalide (< 8 caractères)
  multi: '221770000009', //  anciens messages + un récent (dernier message = récent)
};

async function inbound(phone: string, at: Date, fromMe = false): Promise<void> {
  await prisma.conversationLog.create({ data: { phone, fromMe, text: 'x', createdAt: at } });
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
});

beforeEach(async () => {
  await prisma.conversationLog.deleteMany();
  await prisma.contactPreference.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.orderItem.deleteMany();
  await prisma.order.deleteMany();

  await inbound(P.recent, hoursAgo(2));
  await inbound(P.week, daysAgo(5));
  await inbound(P.month2, daysAgo(60));
  await inbound(P.dormant, daysAgo(200));
  await inbound(P.optedOut, hoursAgo(1));
  await inbound(P.buyer, hoursAgo(3));
  await inbound(P.botOnly, hoursAgo(1), true);
  await inbound(P.short, hoursAgo(1));
  await inbound(P.multi, daysAgo(300));
  await inbound(P.multi, daysAgo(100));
  await inbound(P.multi, hoursAgo(10));

  await prisma.contactPreference.create({
    data: { phone: P.optedOut, marketingOptOutAt: hoursAgo(0.5), optOutKeyword: 'STOP' },
  });
  await prisma.order.create({
    data: { phoneNumber: P.buyer, total: 1000, status: 'PAID', paymentMethod: 'COD', address: 'Dakar' },
  });
});

afterAll(async () => {
  await prisma.conversationLog.deleteMany();
  await prisma.contactPreference.deleteMany();
  await prisma.order.deleteMany();
  await prisma.$disconnect();
});

const eligible = (segment: string, opts: Parameters<typeof getEligibleContacts>[2] = {}): Promise<string[]> =>
  getEligibleContacts('admin', segment, { now: NOW, ...opts });

describe('garde-fous légaux (valables pour TOUS les segments)', () => {
  it.each(['ALL', 'ACTIVE_30', 'ACTIVE_90', 'DORMANT', 'NEW'])(
    '%s : jamais un contact désinscrit (STOP), jamais un numéro invalide, jamais un contact sans message entrant',
    async (segment) => {
      const phones = await eligible(segment);
      expect(phones).not.toContain(P.optedOut);
      expect(phones).not.toContain(P.short);
      expect(phones).not.toContain(P.botOnly);
    },
  );

  it('désinscrit APRÈS le ciblage : une nouvelle requête l’exclut aussitôt', async () => {
    expect(await eligible('ALL')).toContain(P.recent);
    await prisma.contactPreference.create({ data: { phone: P.recent, marketingOptOutAt: NOW, optOutKeyword: 'ARRET' } });
    expect(await eligible('ALL')).not.toContain(P.recent);
  });

  it('un opt-out RETIRÉ (marketingOptOutAt = null) redevient éligible', async () => {
    await prisma.contactPreference.update({ where: { phone: P.optedOut }, data: { marketingOptOutAt: null } });
    expect(await eligible('ALL')).toContain(P.optedOut);
  });
});

describe('segments (date du DERNIER message entrant)', () => {
  it('ALL : tous les contacts opt-in valides', async () => {
    expect((await eligible('ALL')).sort()).toEqual(
      [P.recent, P.week, P.month2, P.dormant, P.buyer, P.multi].sort(),
    );
  });

  it('ACTIVE_30 : dernier message ≤ 30 jours', async () => {
    expect((await eligible('ACTIVE_30')).sort()).toEqual([P.recent, P.week, P.buyer, P.multi].sort());
  });

  it('ACTIVE_90 : dernier message ≤ 90 jours', async () => {
    expect((await eligible('ACTIVE_90')).sort()).toEqual([P.recent, P.week, P.month2, P.buyer, P.multi].sort());
  });

  it('DORMANT : dernier message > 90 jours (le contact qui a un message RÉCENT n’est pas dormant)', async () => {
    const phones = await eligible('DORMANT');
    expect(phones).toEqual([P.dormant]);
    expect(phones).not.toContain(P.multi); // vieux messages mais le dernier est récent
  });

  it('NEW : jamais commandé', async () => {
    const phones = await eligible('NEW');
    expect(phones).not.toContain(P.buyer);
    expect(phones).toContain(P.recent);
  });
});

describe('fenêtre de service 24 h (inWindowOnly)', () => {
  it('ne renvoie que les contacts dont le dernier message entrant a < 24 h', async () => {
    expect((await eligible('ALL', { inWindowOnly: true })).sort()).toEqual([P.recent, P.buyer, P.multi].sort());
  });

  it('un message du BOT (fromMe) n’ouvre jamais la fenêtre 24 h', async () => {
    await inbound(P.week, hoursAgo(1), true);
    expect(await eligible('ALL', { inWindowOnly: true })).not.toContain(P.week);
  });

  it('combinaison segment + fenêtre', async () => {
    expect((await eligible('ACTIVE_30', { inWindowOnly: true })).sort()).toEqual([P.recent, P.buyer, P.multi].sort());
  });
});

describe('pagination par curseur et comptage', () => {
  it('tri croissant, limite respectée, curseur strict (aucun doublon ni trou)', async () => {
    const all = await eligible('ALL');
    expect(all).toEqual([...all].sort());

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await eligible('ALL', { take: 2, afterPhone: cursor });
      if (page.length === 0) break;
      expect(page.length).toBeLessThanOrEqual(2);
      seen.push(...page);
      cursor = page[page.length - 1];
    }
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('countEligibleContacts = longueur de la liste, pour chaque segment', async () => {
    for (const segment of ['ALL', 'ACTIVE_30', 'ACTIVE_90', 'DORMANT', 'NEW']) {
      const list = await eligible(segment);
      expect(await countEligibleContacts('admin', segment, { now: NOW })).toBe(list.length);
    }
    expect(await countEligibleContacts('admin', 'ALL', { now: NOW, inWindowOnly: true })).toBe(3);
  });

  it('take est borné (1 … 5000) et vaut 500 par défaut', async () => {
    expect(ELIGIBLE_PAGE_SIZE).toBe(500);
    expect(await eligible('ALL', { take: 0 })).toHaveLength(1);
    expect((await eligible('ALL', { take: 999_999 })).length).toBe(6);
  });

  it('volume : 3 000 contacts, pagination complète sans doublon (performance du GROUP BY)', async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      phone: `22178${String(i).padStart(7, '0')}`,
      fromMe: false,
      text: 'x',
      createdAt: hoursAgo(1),
    }));
    await prisma.conversationLog.createMany({ data: rows });

    const started = Date.now();
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await eligible('ACTIVE_30', { take: 500, afterPhone: cursor });
      if (page.length === 0) break;
      page.forEach((p) => seen.add(p));
      cursor = page[page.length - 1];
    }
    expect(seen.size).toBe(3000 + 4); // + recent, week, buyer, multi
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
