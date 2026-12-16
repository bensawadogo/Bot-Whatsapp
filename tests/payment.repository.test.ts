/**
 * Repository des paiements (payment.repository.ts) — prisma mocké.
 * Accent sur les compare-and-set : un webhook rejoué ne doit jamais passer deux fois.
 */
const mockPayment = {
  create: jest.fn(),
  updateMany: jest.fn(),
  update: jest.fn(),
  findUnique: jest.fn(),
  findFirst: jest.fn(),
  count: jest.fn(),
};
const mockOrderUpdate = jest.fn();
const mockOrderUpdateMany = jest.fn();

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/config/database', () => ({
  prisma: {
    payment: {
      create: (...a: unknown[]): unknown => mockPayment.create(...a),
      updateMany: (...a: unknown[]): unknown => mockPayment.updateMany(...a),
      update: (...a: unknown[]): unknown => mockPayment.update(...a),
      findUnique: (...a: unknown[]): unknown => mockPayment.findUnique(...a),
      findFirst: (...a: unknown[]): unknown => mockPayment.findFirst(...a),
      count: (...a: unknown[]): unknown => mockPayment.count(...a),
    },
    order: {
      update: (...a: unknown[]): unknown => mockOrderUpdate(...a),
      updateMany: (...a: unknown[]): unknown => mockOrderUpdateMany(...a),
    },
    // Transaction interactive : le client transactionnel expose les mêmes délégués.
    $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> =>
      fn({
        payment: { findFirst: (...a: unknown[]): unknown => mockPayment.findFirst(...a), create: (...a: unknown[]): unknown => mockPayment.create(...a) },
        order: { updateMany: (...a: unknown[]): unknown => mockOrderUpdateMany(...a) },
      }),
  },
}));

import {
  createPaymentRecord,
  ensureDirectPayment,
  failPendingForOrder,
  findPaymentByTransactionId,
  findPendingByOrder,
  findSuccessfulPaymentForOrder,
  hasSuccessfulPayment,
  markFailedIfPending,
  markSuccessIfPending,
  redactId,
  setPaymentMetadata,
  settleCODPayment,
  updatePaymentStatus,
} from '../src/modules/payments/payment.repository';
import { PaymentProvider, PaymentStatus } from '../src/modules/payments/payment.types';
import { OrderStatus, PaymentMethod, type Order } from '../src/modules/orders/order.types';

const ROW = {
  id: 'pay-1',
  orderId: 'order-1',
  provider: 'CINETPAY',
  transactionId: 'TX-1',
  amount: 5000,
  currency: 'XOF',
  status: 'PENDING',
};

const ORDER: Order = {
  id: 'order-abcdef-1234',
  phoneNumber: '221771234567',
  items: [],
  total: 7500,
  status: OrderStatus.PENDING,
  paymentMethod: PaymentMethod.MOBILE_MONEY,
  address: 'Dakar',
  createdAt: new Date(),
};

beforeEach(() => {
  for (const fn of Object.values(mockPayment)) fn.mockReset();
  mockOrderUpdate.mockReset();
  mockOrderUpdateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe('redactId', () => {
  it.each([
    ['court', 'abc', 'abc'],
    ['6 caractères', 'abcdef', 'abcdef'],
    ['long', 'TX-ABCDEFGH-12', 'TX-A...12'],
  ])('%s', (_label, input, expected) => {
    expect(redactId(input)).toBe(expected);
  });
});

describe('lectures', () => {
  it('createPaymentRecord persiste et renvoie un PaymentRecord typé', async () => {
    mockPayment.create.mockResolvedValue(ROW);
    const record = await createPaymentRecord({
      orderId: 'order-1',
      provider: PaymentProvider.CINETPAY,
      transactionId: 'TX-1',
      amount: 5000,
      currency: 'XOF',
      status: PaymentStatus.PENDING,
    });
    expect(mockPayment.create).toHaveBeenCalledWith({
      data: { orderId: 'order-1', provider: 'CINETPAY', transactionId: 'TX-1', amount: 5000, currency: 'XOF', status: 'PENDING' },
    });
    expect(record).toEqual(ROW);
  });

  it('findPaymentByTransactionId : null si inconnu', async () => {
    mockPayment.findUnique.mockResolvedValue(null);
    await expect(findPaymentByTransactionId('nope')).resolves.toBeNull();
    mockPayment.findUnique.mockResolvedValue(ROW);
    await expect(findPaymentByTransactionId('TX-1')).resolves.toMatchObject({ transactionId: 'TX-1' });
  });

  it('findPendingByOrder : filtre sur PENDING, fournisseur optionnel, le plus récent d’abord', async () => {
    mockPayment.findFirst.mockResolvedValue(ROW);
    await findPendingByOrder('order-1');
    await findPendingByOrder('order-1', PaymentProvider.DIRECT);

    expect(mockPayment.findFirst).toHaveBeenNthCalledWith(1, {
      where: { orderId: 'order-1', status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });
    expect(mockPayment.findFirst).toHaveBeenNthCalledWith(2, {
      where: { orderId: 'order-1', status: 'PENDING', provider: 'DIRECT' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('findPendingByOrder : null si aucun PENDING', async () => {
    mockPayment.findFirst.mockResolvedValue(null);
    await expect(findPendingByOrder('order-1')).resolves.toBeNull();
  });

  it('hasSuccessfulPayment : vrai dès qu’un SUCCESS existe', async () => {
    mockPayment.count.mockResolvedValue(1);
    await expect(hasSuccessfulPayment('order-1')).resolves.toBe(true);
    mockPayment.count.mockResolvedValue(0);
    await expect(hasSuccessfulPayment('order-1')).resolves.toBe(false);
    expect(mockPayment.count).toHaveBeenCalledWith({ where: { orderId: 'order-1', status: 'SUCCESS' } });
  });
});

describe('compare-and-set (anti-rejeu de webhook)', () => {
  it('markSuccessIfPending : n’agit que sur un paiement PENDING', async () => {
    mockPayment.updateMany.mockResolvedValue({ count: 1 });
    await expect(markSuccessIfPending('TX-1')).resolves.toBe(true);
    expect(mockPayment.updateMany).toHaveBeenCalledWith({
      where: { transactionId: 'TX-1', status: 'PENDING' },
      data: { status: 'SUCCESS' },
    });
  });

  it('markSuccessIfPending : false si déjà traité (rejeu) — l’appelant ne doit RIEN faire', async () => {
    mockPayment.updateMany.mockResolvedValue({ count: 0 });
    await expect(markSuccessIfPending('TX-1')).resolves.toBe(false);
  });

  it('markFailedIfPending : même contrat vers FAILED', async () => {
    mockPayment.updateMany.mockResolvedValue({ count: 1 });
    await expect(markFailedIfPending('TX-1')).resolves.toBe(true);
    mockPayment.updateMany.mockResolvedValue({ count: 0 });
    await expect(markFailedIfPending('TX-1')).resolves.toBe(false);
    expect(mockPayment.updateMany).toHaveBeenLastCalledWith({
      where: { transactionId: 'TX-1', status: 'PENDING' },
      data: { status: 'FAILED' },
    });
  });

  it('updatePaymentStatus : met à jour par transaction', async () => {
    mockPayment.updateMany.mockResolvedValue({ count: 1 });
    await updatePaymentStatus('TX-1', PaymentStatus.REFUNDED);
    expect(mockPayment.updateMany).toHaveBeenCalledWith({ where: { transactionId: 'TX-1' }, data: { status: 'REFUNDED' } });
  });

  it('failPendingForOrder : épargne le fournisseur à conserver et renvoie le nombre', async () => {
    mockPayment.updateMany.mockResolvedValue({ count: 2 });

    await expect(failPendingForOrder('order-1')).resolves.toBe(2);
    await failPendingForOrder('order-1', PaymentProvider.DIRECT);

    expect(mockPayment.updateMany).toHaveBeenNthCalledWith(1, {
      where: { orderId: 'order-1', status: 'PENDING' },
      data: { status: 'FAILED' },
    });
    expect(mockPayment.updateMany).toHaveBeenNthCalledWith(2, {
      where: { orderId: 'order-1', status: 'PENDING', provider: { not: 'DIRECT' } },
      data: { status: 'FAILED' },
    });
  });

  it('setPaymentMetadata : sérialise en JSON', async () => {
    mockPayment.update.mockResolvedValue(ROW);
    await setPaymentMetadata('pay-1', { customerTransactionCode: 'ABC12345' });
    expect(mockPayment.update).toHaveBeenCalledWith({
      where: { id: 'pay-1' },
      data: { metadata: JSON.stringify({ customerTransactionCode: 'ABC12345' }) },
    });
  });
});

describe('ensureDirectPayment (MODE B)', () => {
  it('réutilise le PENDING DIRECT existant (idempotent)', async () => {
    mockPayment.findFirst.mockResolvedValue({ ...ROW, provider: 'DIRECT' });

    const record = await ensureDirectPayment(ORDER);

    expect(record.provider).toBe('DIRECT');
    expect(mockPayment.create).not.toHaveBeenCalled();
  });

  it('verrouille la ligne de la commande AVANT de lire (sérialise les envois simultanés du client)', async () => {
    const order: string[] = [];
    mockOrderUpdateMany.mockImplementation(async () => { order.push('lock'); return { count: 1 }; });
    mockPayment.findFirst.mockImplementation(async () => { order.push('read'); return null; });
    mockPayment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => { order.push('create'); return { id: 'p', ...data }; });

    await ensureDirectPayment(ORDER);

    expect(order).toEqual(['lock', 'read', 'create']);
    expect(mockOrderUpdateMany).toHaveBeenCalledWith({ where: { id: ORDER.id }, data: { updatedAt: expect.any(Date) } });
  });

  it('en crée un sinon, au montant de la commande', async () => {
    mockPayment.findFirst.mockResolvedValue(null);
    mockPayment.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'p', ...data }));

    const record = await ensureDirectPayment(ORDER);

    expect(record).toMatchObject({ provider: 'DIRECT', status: 'PENDING', amount: 7500, currency: 'XOF', orderId: ORDER.id });
    expect(String(record.transactionId)).toContain(`DIRECT-${ORDER.id}-`);
  });
});

describe('settleCODPayment', () => {
  it('enregistre un paiement SUCCESS arrondi puis passe la commande PAID', async () => {
    mockPayment.create.mockResolvedValue(ROW);
    mockOrderUpdate.mockResolvedValue({});

    await settleCODPayment('deliv-1', 'order-1', 2499.6);

    expect(mockPayment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ transactionId: 'COD-deliv-1', amount: 2500, status: 'SUCCESS', provider: 'DIRECT' }),
    });
    expect(mockOrderUpdate).toHaveBeenCalledWith({ where: { id: 'order-1' }, data: { status: 'PAID' } });
  });

  it('rejeu du message « LIVRÉ » (doublon) : resynchronise le statut sans planter ni dupliquer', async () => {
    mockPayment.create.mockRejectedValue(new Error('Unique constraint failed on transactionId'));
    mockPayment.updateMany.mockResolvedValue({ count: 1 });
    mockOrderUpdate.mockResolvedValue({});

    await expect(settleCODPayment('deliv-1', 'order-1', 2500)).resolves.toBeUndefined();

    expect(mockPayment.updateMany).toHaveBeenCalledWith({ where: { transactionId: 'COD-deliv-1' }, data: { status: 'SUCCESS' } });
    expect(mockOrderUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('findSuccessfulPaymentForOrder (reçu PDF dashboard)', () => {
  it('dernier paiement SUCCESS de la commande, daté de sa dernière mise à jour', async () => {
    const paidAt = new Date('2026-12-15T14:32:00Z');
    mockPayment.findFirst.mockResolvedValue({ ...ROW, status: 'SUCCESS', updatedAt: paidAt });
    const found = await findSuccessfulPaymentForOrder('order-1');
    expect(mockPayment.findFirst).toHaveBeenCalledWith({
      where: { orderId: 'order-1', status: PaymentStatus.SUCCESS },
      orderBy: { updatedAt: 'desc' },
    });
    expect(found).toMatchObject({ transactionId: 'TX-1', status: PaymentStatus.SUCCESS, paidAt });
  });

  it('aucun paiement encaissé → null', async () => {
    mockPayment.findFirst.mockResolvedValue(null);
    await expect(findSuccessfulPaymentForOrder('order-1')).resolves.toBeNull();
  });
});
