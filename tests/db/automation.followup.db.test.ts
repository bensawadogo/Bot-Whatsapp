/**
 * Relance des commandes abandonnées sur un VRAI PostgreSQL + Redis :
 * filtres Prisma (Mobile Money, expiration vs annulation volontaire, 24 h,
 * 7 jours, STOP, client revenu, déjà relancée), fenêtre 24 h réelle
 * (conversation_logs) et réservation atomique (deux appels simultanés → un
 * seul envoi). Seul l'envoi WhatsApp (messageSender) est simulé.
 */
jest.mock('../../src/shared/sender', () => ({
  messageSender: { trySendText: jest.fn(async () => true), sendTemplate: jest.fn(async () => true) },
}));

import { prisma } from '../../src/config/database';
import { redis } from '../../src/config/redis';
import { messageSender } from '../../src/shared/sender';
import { followUpOrder, listAbandonedOrders } from '../../src/modules/automations/automation.followup';
import { expireStalePendingOrders } from '../../src/modules/orders/order.expiry';
import { cancelOrderAndRestock } from '../../src/modules/orders/order.service';
import { OrderStatus } from '../../src/modules/orders/order.types';

const trySendText = messageSender.trySendText as jest.Mock;

const NOW = new Date();
const hoursAgo = (h: number): Date => new Date(NOW.getTime() - h * 3600_000);

const PHONES = {
  ok: '22670100001',
  voluntary: '22670100002',
  recent: '22670100003',
  stop: '22670100004',
  back: '22670100005',
  cod: '22670100006',
  done: '22670100007',
  old: '22670100008',
  silent: '22670100009',
};

async function mmOrder(
  id: string,
  phone: string,
  createdAt: Date,
  extra: { status?: 'PENDING' | 'CANCELLED' | 'PAID' | 'CONFIRMED'; expiredAt?: Date | null; followUpSentAt?: Date | null; paymentMethod?: 'COD' | 'MOBILE_MONEY' } = {},
): Promise<void> {
  await prisma.order.create({
    data: {
      id,
      phoneNumber: phone,
      total: 7500,
      address: 'Ouaga 2000',
      paymentMethod: extra.paymentMethod ?? 'MOBILE_MONEY',
      status: extra.status ?? 'CANCELLED',
      expiredAt: extra.expiredAt === undefined ? new Date(createdAt.getTime() + 3600_000) : extra.expiredAt,
      followUpSentAt: extra.followUpSentAt ?? null,
      createdAt,
    },
  });
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
  if (redis.status === 'wait') await redis.connect();
});

afterAll(async () => {
  await prisma.$disconnect();
  redis.disconnect();
});

beforeEach(async () => {
  trySendText.mockClear();
  await redis.flushdb();
  await prisma.conversationLog.deleteMany();
  await prisma.contactPreference.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.orderItem.deleteMany();
  await prisma.order.deleteMany();

  await mmOrder('11111111-0000-0000-0000-000000000001', PHONES.ok, hoursAgo(30));
  await mmOrder('11111111-0000-0000-0000-000000000002', PHONES.voluntary, hoursAgo(30), { expiredAt: null });
  await mmOrder('11111111-0000-0000-0000-000000000003', PHONES.recent, hoursAgo(10));
  await mmOrder('11111111-0000-0000-0000-000000000004', PHONES.stop, hoursAgo(30));
  await mmOrder('11111111-0000-0000-0000-000000000005', PHONES.back, hoursAgo(40));
  await mmOrder('11111111-0000-0000-0000-000000000015', PHONES.back, hoursAgo(20), { status: 'PAID', expiredAt: null });
  await mmOrder('11111111-0000-0000-0000-000000000006', PHONES.cod, hoursAgo(30), {
    paymentMethod: 'COD',
    status: 'CONFIRMED',
    expiredAt: null,
  });
  await mmOrder('11111111-0000-0000-0000-000000000007', PHONES.done, hoursAgo(30), { followUpSentAt: hoursAgo(2) });
  await mmOrder('11111111-0000-0000-0000-000000000008', PHONES.old, hoursAgo(24 * 9));
  await mmOrder('11111111-0000-0000-0000-000000000009', PHONES.silent, hoursAgo(28), {
    status: 'PENDING',
    expiredAt: null,
  });

  await prisma.contactPreference.create({
    data: { phone: PHONES.stop, marketingOptOutAt: hoursAgo(5), optOutKeyword: 'STOP' },
  });
  // PHONES.ok a écrit il y a 2 h → fenêtre 24 h ouverte ; PHONES.silent : il y a 27 h → fermée
  await prisma.conversationLog.create({ data: { phone: PHONES.ok, fromMe: false, text: 'x', type: 'text', createdAt: hoursAgo(2) } });
  await prisma.conversationLog.create({ data: { phone: PHONES.silent, fromMe: false, text: 'x', type: 'text', createdAt: hoursAgo(27) } });
});

it('ne sélectionne que les commandes Mobile Money abandonnées et relançables', async () => {
  const list = await listAbandonedOrders({ now: NOW });
  expect(list.map((o) => o.orderId).sort()).toEqual([
    '11111111-0000-0000-0000-000000000001',
    '11111111-0000-0000-0000-000000000009',
  ]);
  expect(list.every((o) => !o.customer.includes('2267010000'))).toBe(true);
});

it('fenêtre 24 h ouverte (conversation_logs réel) → message de service, puis plus jamais relancée', async () => {
  const id = '11111111-0000-0000-0000-000000000001';
  const result = await followUpOrder(id, { now: NOW });

  expect(result).toEqual({ orderId: id, sent: true, status: 'envoyee', channel: 'service' });
  expect(trySendText).toHaveBeenCalledWith(PHONES.ok, expect.stringContaining('#11111111'));
  const row = await prisma.order.findUnique({ where: { id }, select: { followUpSentAt: true } });
  expect(row?.followUpSentAt).not.toBeNull();
  expect((await listAbandonedOrders({ now: NOW })).map((o) => o.orderId)).not.toContain(id);
  expect(await followUpOrder(id, { now: NOW })).toMatchObject({ status: 'ignoree', reason: 'deja_relancee' });
});

it('deux appels simultanés (n8n rejoué) → UN seul envoi', async () => {
  const id = '11111111-0000-0000-0000-000000000001';
  const results = await Promise.all([followUpOrder(id, { now: NOW }), followUpOrder(id, { now: NOW })]);
  expect(results.filter((r) => r?.sent === true)).toHaveLength(1);
  expect(trySendText).toHaveBeenCalledTimes(1);
});

it('fenêtre fermée sans template configuré → ignorée, non réservée', async () => {
  const id = '11111111-0000-0000-0000-000000000009';
  expect(await followUpOrder(id, { now: NOW })).toMatchObject({
    status: 'ignoree',
    reason: 'hors_fenetre_sans_template',
  });
  const row = await prisma.order.findUnique({ where: { id }, select: { followUpSentAt: true } });
  expect(row?.followUpSentAt).toBeNull();
  expect(trySendText).not.toHaveBeenCalled();
});

it.each([
  ['11111111-0000-0000-0000-000000000002', 'non_abandonnee'],
  ['11111111-0000-0000-0000-000000000003', 'trop_recente'],
  ['11111111-0000-0000-0000-000000000004', 'desinscrit'],
  ['11111111-0000-0000-0000-000000000005', 'client_revenu'],
  ['11111111-0000-0000-0000-000000000006', 'non_abandonnee'],
  ['11111111-0000-0000-0000-000000000007', 'deja_relancee'],
  ['11111111-0000-0000-0000-000000000008', 'trop_ancienne'],
])('commande %s → ignorée (%s)', async (id, reason) => {
  expect(await followUpOrder(id, { now: NOW })).toMatchObject({ status: 'ignoree', reason });
  expect(trySendText).not.toHaveBeenCalled();
});

it('le job d’expiration marque expiredAt ; une annulation volontaire ne le fait pas', async () => {
  await mmOrder('22222222-0000-0000-0000-000000000001', '22670200001', hoursAgo(2), { status: 'PENDING', expiredAt: null });
  await mmOrder('22222222-0000-0000-0000-000000000002', '22670200002', hoursAgo(2), { status: 'PENDING', expiredAt: null });

  await cancelOrderAndRestock('22222222-0000-0000-0000-000000000002', [OrderStatus.PENDING]);
  const expired = await expireStalePendingOrders(60);

  expect(expired).toBeGreaterThanOrEqual(1);
  const [auto, voluntary] = await Promise.all([
    prisma.order.findUnique({ where: { id: '22222222-0000-0000-0000-000000000001' } }),
    prisma.order.findUnique({ where: { id: '22222222-0000-0000-0000-000000000002' } }),
  ]);
  expect(auto).toMatchObject({ status: 'CANCELLED' });
  expect(auto?.expiredAt).not.toBeNull();
  expect(voluntary).toMatchObject({ status: 'CANCELLED', expiredAt: null });
});
