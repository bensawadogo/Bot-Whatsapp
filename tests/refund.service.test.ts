/**
 * Tests — service remboursements (Phase 2).
 * Prisma est mocké (pas de PostgreSQL requis), pattern identique aux
 * autres tests du projet (tests/setup.ts fournit les env vars).
 */
import { prisma } from '../src/config/database';
import { RefundError, RefundNotFoundError, refundOrder, isRefundable } from '../src/modules/payments/refund.service';
import { PaymentStatus } from '../src/modules/payments/payment.types';

jest.mock('../src/config/database', () => ({
  prisma: {
    order: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}));

const mockedPrisma = prisma as jest.Mocked<typeof prisma>;

function makeOrder(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'order-r1',
    status: 'PAID',
    items: [
      { productId: 'prod-1', quantity: 2, unitPrice: 1500 },
      { productId: 'prod-2', quantity: 1, unitPrice: 500 },
    ],
    payments: [
      {
        id: 'pay-1',
        provider: 'CINETPAY',
        transactionId: 'tx-cp-9',
        amount: 3500,
        status: PaymentStatus.SUCCESS,
      },
    ],
    ...overrides,
  };
}

/** Transaction interactive simulée : `fn` reçoit un client `tx` mocké. */
function makeTx(order: unknown, counts: { order?: number; payment?: number } = {}) {
  const tx = {
    order: {
      findUnique: jest.fn().mockResolvedValue(order),
      updateMany: jest.fn().mockResolvedValue({ count: counts.order ?? 1 }),
    },
    payment: { updateMany: jest.fn().mockResolvedValue({ count: counts.payment ?? 1 }) },
    product: { update: jest.fn().mockResolvedValue({}) },
  };
  (mockedPrisma.$transaction as jest.Mock).mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
  return tx;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('refundOrder', () => {
  it('marque REFUNDED, annule la commande et remet les produits en stock', async () => {
    const tx = makeTx(makeOrder());

    const result = await refundOrder('order-r1');

    expect(result.orderId).toBe('order-r1');
    expect(result.transactionId).toBe('tx-cp-9');
    expect(result.provider).toBe('CINETPAY');
    expect(result.amount).toBe(3500);
    expect(result.restocked).toEqual([
      { productId: 'prod-1', quantity: 2 },
      { productId: 'prod-2', quantity: 1 },
    ]);

    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'order-r1', status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED' },
    });
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay-1', status: PaymentStatus.SUCCESS },
      data: { status: PaymentStatus.REFUNDED },
    });
    expect(tx.product.update).toHaveBeenCalledTimes(2);
    expect(tx.product.update).toHaveBeenCalledWith({ where: { id: 'prod-1' }, data: { stock: { increment: 2 } } });
    expect(tx.product.update).toHaveBeenCalledWith({ where: { id: 'prod-2' }, data: { stock: { increment: 1 } } });
  });

  it('rejette une commande introuvable (RefundError)', async () => {
    const tx = makeTx(null);
    await expect(refundOrder('nope')).rejects.toThrow(RefundNotFoundError);
    await expect(refundOrder('nope')).rejects.toThrow(RefundError); // sous-classe : compatible
    expect(tx.order.updateMany).not.toHaveBeenCalled();
  });

  it('est idempotent : refuse une commande déjà annulée (sans restock)', async () => {
    const tx = makeTx(makeOrder({ status: 'CANCELLED' }));
    await expect(refundOrder('order-r1')).rejects.toThrow('déjà annulée');
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it('rejette une commande sans paiement SUCCESS (COD)', async () => {
    const tx = makeTx(
      makeOrder({
        payments: [{ id: 'pay-2', provider: 'CINETPAY', transactionId: 'tx-2', amount: 3500, status: PaymentStatus.PENDING }],
      }),
    );
    await expect(refundOrder('order-r1')).rejects.toThrow('Aucun paiement SUCCESS');
    expect(tx.order.updateMany).not.toHaveBeenCalled();
  });

  it('double remboursement concurrent : le perdant du compare-and-set ne restocke pas', async () => {
    const tx = makeTx(makeOrder(), { order: 0 });
    await expect(refundOrder('order-r1')).rejects.toThrow('déjà annulée');
    expect(tx.payment.updateMany).not.toHaveBeenCalled();
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it('paiement déjà remboursé par une autre requête : échec (rollback de la transaction)', async () => {
    const tx = makeTx(makeOrder(), { payment: 0 });
    await expect(refundOrder('order-r1')).rejects.toThrow('Paiement déjà remboursé');
    expect(tx.product.update).not.toHaveBeenCalled();
  });
});

describe('isRefundable', () => {
  it('retourne true pour une commande payée avec paiement SUCCESS', async () => {
    (mockedPrisma.order.findUnique as jest.Mock).mockResolvedValue(makeOrder());
    await expect(isRefundable('order-r1')).resolves.toBe(true);
  });

  it('retourne false si la commande est introuvable ou annulée', async () => {
    (mockedPrisma.order.findUnique as jest.Mock).mockResolvedValue(null);
    await expect(isRefundable('nope')).resolves.toBe(false);
    (mockedPrisma.order.findUnique as jest.Mock).mockResolvedValue(makeOrder({ status: 'CANCELLED' }));
    await expect(isRefundable('order-r1')).resolves.toBe(false);
  });

  it('retourne false sans paiement SUCCESS', async () => {
    (mockedPrisma.order.findUnique as jest.Mock).mockResolvedValue(makeOrder({ payments: [] }));
    await expect(isRefundable('order-r1')).resolves.toBe(false);
  });
});