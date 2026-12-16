/**
 * Relance des commandes abandonnées (automation.followup.ts) — règles de
 * sélection (24 h, opt-out STOP, client revenu, annulation volontaire) et
 * envoi EXCLUSIVEMENT via messageSender (fenêtre 24 h / template approuvé).
 * Prisma, la fenêtre Meta et l'envoi sont mockés.
 */
const mockN8nConfig: { followUpTemplateName: string | undefined; followUpTemplateLanguage: string } = {
  followUpTemplateName: undefined,
  followUpTemplateLanguage: 'fr',
};

jest.mock('../src/config/env', () => {
  const actual = jest.requireActual('../src/config/env');
  return { ...actual, config: { ...actual.config, n8n: mockN8nConfig } };
});
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/config/database', () => ({
  prisma: {
    order: { findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    contactPreference: { findMany: jest.fn() },
  },
}));
jest.mock('../src/shared/meta.compliance', () => ({ checkWindowCompliance: jest.fn() }));
jest.mock('../src/shared/sender', () => ({
  messageSender: { trySendText: jest.fn(), sendTemplate: jest.fn() },
}));

import { prisma } from '../src/config/database';
import { checkMessageCompliance } from '../src/shared/meta.content';
import { checkWindowCompliance } from '../src/shared/meta.compliance';
import { messageSender } from '../src/shared/sender';
import {
  followUpOrder,
  followUpServiceText,
  listAbandonedOrders,
} from '../src/modules/automations/automation.followup';

const db = prisma as unknown as {
  order: { findMany: jest.Mock; findUnique: jest.Mock; updateMany: jest.Mock };
  contactPreference: { findMany: jest.Mock };
};
const windowStatus = checkWindowCompliance as jest.Mock;
const sender = messageSender as unknown as { trySendText: jest.Mock; sendTemplate: jest.Mock };

const NOW = new Date('2026-12-15T12:00:00Z');
const hoursAgo = (h: number): Date => new Date(NOW.getTime() - h * 3600_000);

interface Row {
  id: string;
  phoneNumber: string;
  total: number;
  status: string;
  paymentMethod: string;
  createdAt: Date;
  expiredAt: Date | null;
  followUpSentAt: Date | null;
  _count: { items: number };
}

function order(overrides: Partial<Row> = {}): Row {
  return {
    id: 'aaaaaaaa-1111-2222-3333-444444444444',
    phoneNumber: '22670000001',
    total: 12500,
    status: 'CANCELLED',
    paymentMethod: 'MOBILE_MONEY',
    createdAt: hoursAgo(30),
    expiredAt: hoursAgo(29),
    followUpSentAt: null,
    _count: { items: 2 },
    ...overrides,
  };
}

beforeEach(() => {
  mockN8nConfig.followUpTemplateName = undefined;
  db.order.findMany.mockReset().mockResolvedValue([]);
  db.order.findUnique.mockReset();
  db.order.updateMany.mockReset().mockResolvedValue({ count: 1 });
  db.contactPreference.findMany.mockReset().mockResolvedValue([]);
  windowStatus.mockReset().mockResolvedValue({ status: 'IN_WINDOW', remainingMs: 1000, lastInboundAt: hoursAgo(2) });
  sender.trySendText.mockReset().mockResolvedValue(true);
  sender.sendTemplate.mockReset().mockResolvedValue(true);
});

describe('listAbandonedOrders — sélection', () => {
  it('requête : Mobile Money jamais relancée, ≥ 24 h et ≤ 7 jours, PENDING ou CANCELLED PAR EXPIRATION', async () => {
    await listAbandonedOrders({ now: NOW });

    expect(db.order.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          paymentMethod: 'MOBILE_MONEY',
          followUpSentAt: null,
          createdAt: { lte: hoursAgo(24), gte: hoursAgo(7 * 24) },
          OR: [{ status: 'PENDING' }, { status: 'CANCELLED', expiredAt: { not: null } }],
        },
        orderBy: { createdAt: 'asc' },
      }),
    );
  });

  it('olderThanHours < 24 est relevé à 24 h (jamais de relance plus tôt)', async () => {
    await listAbandonedOrders({ now: NOW, olderThanHours: 1 });
    const where = db.order.findMany.mock.calls[0][0].where;
    expect(where.createdAt.lte).toEqual(hoursAgo(24));
  });

  it('exclut les clients désinscrits (STOP) et ceux qui ont recommandé depuis ; numéro masqué', async () => {
    const keep = order({ id: 'keep-0000', phoneNumber: '22670000001' });
    const stop = order({ id: 'stop-0000', phoneNumber: '+226 70 00 00 02' });
    const back = order({ id: 'back-0000', phoneNumber: '22670000003', createdAt: hoursAgo(40) });
    db.order.findMany
      .mockResolvedValueOnce([back, keep, stop]) // candidats
      .mockResolvedValueOnce([{ id: 'new-order', phoneNumber: '22670000003', createdAt: hoursAgo(5) }]); // commandes plus récentes
    db.contactPreference.findMany.mockResolvedValue([{ phone: '22670000002' }]);

    const result = await listAbandonedOrders({ now: NOW });

    expect(result).toEqual([
      {
        orderId: 'keep-0000',
        ref: 'keep-000',
        total: 12500,
        totalFormatted: '12 500 FCFA',
        status: 'CANCELLED',
        createdAt: hoursAgo(30).toISOString(),
        itemsCount: 2,
        customer: '2267****001',
      },
    ]);
    // Opt-out cherché sur les numéros NORMALISÉS
    expect(db.contactPreference.findMany).toHaveBeenCalledWith({
      where: { phone: { in: ['22670000003', '22670000001', '22670000002'] }, marketingOptOutAt: { not: null } },
      select: { phone: true },
    });
    expect(JSON.stringify(result)).not.toContain('22670000001');
  });

  it('deux commandes abandonnées du même client : seule la plus récente est relancée', async () => {
    const older = order({ id: 'old-00000', createdAt: hoursAgo(50) });
    const newer = order({ id: 'new-00000', createdAt: hoursAgo(30) });
    db.order.findMany
      .mockResolvedValueOnce([older, newer])
      .mockResolvedValueOnce([{ id: 'new-00000', phoneNumber: older.phoneNumber, createdAt: newer.createdAt }]);

    const result = await listAbandonedOrders({ now: NOW });
    expect(result.map((r) => r.orderId)).toEqual(['new-00000']);
  });

  it('respecte la limite demandée', async () => {
    db.order.findMany
      .mockResolvedValueOnce([
        order({ id: 'o1', phoneNumber: '1111111111' }),
        order({ id: 'o2', phoneNumber: '2222222222' }),
        order({ id: 'o3', phoneNumber: '3333333333' }),
      ])
      .mockResolvedValueOnce([]);
    expect(await listAbandonedOrders({ now: NOW, limit: 2 })).toHaveLength(2);
  });

  it('aucun candidat → aucune requête annexe', async () => {
    expect(await listAbandonedOrders({ now: NOW })).toEqual([]);
    expect(db.contactPreference.findMany).not.toHaveBeenCalled();
  });
});

describe('followUpOrder — éligibilité', () => {
  it('commande inconnue → null', async () => {
    db.order.findUnique.mockResolvedValue(null);
    expect(await followUpOrder('x', { now: NOW })).toBeNull();
  });

  it.each([
    ['annulée par le client (pas d’expiration)', { status: 'CANCELLED', expiredAt: null }, 'non_abandonnee'],
    ['paiement à la livraison', { paymentMethod: 'COD', status: 'PENDING', expiredAt: null }, 'non_abandonnee'],
    ['payée', { status: 'PAID', expiredAt: null }, 'non_abandonnee'],
    ['déjà relancée', { followUpSentAt: hoursAgo(1) }, 'deja_relancee'],
    ['moins de 24 h', { createdAt: hoursAgo(23), expiredAt: hoursAgo(22) }, 'trop_recente'],
    ['plus de 7 jours', { createdAt: hoursAgo(24 * 8) }, 'trop_ancienne'],
  ] as const)('%s → ignorée (%s), rien envoyé ni réservé', async (_label, overrides, reason) => {
    db.order.findUnique.mockResolvedValue(order(overrides as Partial<Row>));

    const result = await followUpOrder('o1', { now: NOW });

    expect(result).toEqual({ orderId: 'o1', sent: false, status: 'ignoree', reason });
    expect(db.order.updateMany).not.toHaveBeenCalled();
    expect(sender.trySendText).not.toHaveBeenCalled();
    expect(sender.sendTemplate).not.toHaveBeenCalled();
  });

  it('commande encore PENDING depuis 24 h (expiration désactivée/longue) → relançable', async () => {
    db.order.findUnique.mockResolvedValue(order({ status: 'PENDING', expiredAt: null }));
    expect(await followUpOrder('o1', { now: NOW })).toMatchObject({ sent: true, status: 'envoyee' });
  });

  it('client désinscrit (STOP) → ignorée', async () => {
    db.order.findUnique.mockResolvedValue(order());
    db.contactPreference.findMany.mockResolvedValue([{ phone: '22670000001' }]);
    expect(await followUpOrder('o1', { now: NOW })).toMatchObject({ status: 'ignoree', reason: 'desinscrit' });
    expect(sender.trySendText).not.toHaveBeenCalled();
  });

  it('client revenu commander depuis → ignorée', async () => {
    db.order.findUnique.mockResolvedValue(order());
    db.order.findMany.mockResolvedValue([{ id: 'autre', phoneNumber: '22670000001', createdAt: hoursAgo(3) }]);
    expect(await followUpOrder('o1', { now: NOW })).toMatchObject({ status: 'ignoree', reason: 'client_revenu' });
  });
});

describe('followUpOrder — envoi via les garde-fous Meta', () => {
  it('fenêtre 24 h ouverte → message de SERVICE via trySendText, réservé atomiquement AVANT l’envoi', async () => {
    db.order.findUnique.mockResolvedValue(order());
    const calls: string[] = [];
    db.order.updateMany.mockImplementation(async () => {
      calls.push('claim');
      return { count: 1 };
    });
    sender.trySendText.mockImplementation(async () => {
      calls.push('send');
      return true;
    });

    const result = await followUpOrder('aaaaaaaa-1111-2222-3333-444444444444', { now: NOW });

    expect(result).toEqual({
      orderId: 'aaaaaaaa-1111-2222-3333-444444444444',
      sent: true,
      status: 'envoyee',
      channel: 'service',
    });
    expect(calls).toEqual(['claim', 'send']);
    expect(db.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'aaaaaaaa-1111-2222-3333-444444444444', followUpSentAt: null },
      data: { followUpSentAt: NOW },
    });
    expect(sender.trySendText).toHaveBeenCalledWith('22670000001', followUpServiceText('aaaaaaaa', 12500));
    expect(sender.sendTemplate).not.toHaveBeenCalled();
    expect(windowStatus).toHaveBeenCalledWith('22670000001', NOW);
  });

  it('le texte de service passe le contrôle de contenu Meta (aucun terme promotionnel)', () => {
    const text = followUpServiceText('aaaaaaaa', 12500);
    expect(checkMessageCompliance(text, 'service')).toMatchObject({ valid: true });
    expect(text).toContain('12 500 FCFA');
    expect(text).toContain('STOP');
  });

  it('fenêtre fermée SANS template configuré → ignorée, jamais de texte libre, rien réservé', async () => {
    db.order.findUnique.mockResolvedValue(order());
    windowStatus.mockResolvedValue({ status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: hoursAgo(30) });

    expect(await followUpOrder('o1', { now: NOW })).toEqual({
      orderId: 'o1',
      sent: false,
      status: 'ignoree',
      reason: 'hors_fenetre_sans_template',
    });
    expect(db.order.updateMany).not.toHaveBeenCalled();
    expect(sender.trySendText).not.toHaveBeenCalled();
    expect(sender.sendTemplate).not.toHaveBeenCalled();
  });

  it('fenêtre fermée AVEC template → sendTemplate MARKETING (opt-in + STOP revérifiés par le sender)', async () => {
    mockN8nConfig.followUpTemplateName = 'relance_commande_afribot';
    db.order.findUnique.mockResolvedValue(order());
    windowStatus.mockResolvedValue({ status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: hoursAgo(30) });

    const result = await followUpOrder('aaaaaaaa-1111-2222-3333-444444444444', { now: NOW });

    expect(result).toMatchObject({ sent: true, status: 'envoyee', channel: 'template' });
    expect(sender.sendTemplate).toHaveBeenCalledWith('22670000001', {
      name: 'relance_commande_afribot',
      language: 'fr',
      category: 'MARKETING',
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: '#aaaaaaaa' },
            { type: 'text', text: '12500' },
          ],
        },
      ],
    });
    expect(sender.trySendText).not.toHaveBeenCalled();
  });

  it('réservation perdue (appel concurrent / rejoué) → deja_relancee, aucun envoi', async () => {
    db.order.findUnique.mockResolvedValue(order());
    db.order.updateMany.mockResolvedValue({ count: 0 });
    expect(await followUpOrder('o1', { now: NOW })).toMatchObject({ status: 'ignoree', reason: 'deja_relancee' });
    expect(sender.trySendText).not.toHaveBeenCalled();
  });

  it('envoi refusé par un garde-fou → bloquee (la réservation reste : pas de nouvelle tentative)', async () => {
    db.order.findUnique.mockResolvedValue(order());
    sender.trySendText.mockResolvedValue(false);
    expect(await followUpOrder('o1', { now: NOW })).toEqual({
      orderId: 'o1',
      sent: false,
      status: 'bloquee',
      channel: 'service',
    });
  });

  it('erreur réseau de l’envoi → remonte à l’appelant (route → 502)', async () => {
    db.order.findUnique.mockResolvedValue(order());
    sender.trySendText.mockRejectedValue(new Error('ECONNRESET'));
    await expect(followUpOrder('o1', { now: NOW })).rejects.toThrow('ECONNRESET');
  });
});
