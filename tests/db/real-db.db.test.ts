/**
 * Tests contre un VRAI PostgreSQL et un VRAI Redis (aucun faux, aucun mock).
 * Ce que les faux en mémoire ne peuvent pas prouver : verrous de ligne,
 * transactions réelles, contraintes SQL, atomicité des compare-and-set,
 * SET NX Redis. Voir jest.db.config.js.
 */
import { prisma } from '../../src/config/database';
import { redis } from '../../src/config/redis';
import { PaymentMethod, OrderStatus } from '../../src/modules/orders/order.types';
import type { Order } from '../../src/modules/orders/order.types';
import * as orderService from '../../src/modules/orders/order.service';
import { expireStalePendingOrders } from '../../src/modules/orders/order.expiry';
import * as payments from '../../src/modules/payments/payment.repository';
import { PaymentProvider, PaymentStatus } from '../../src/modules/payments/payment.types';
import { claimIncomingMessage, releaseIncomingMessage } from '../../src/shared/webhook.dedupe';

const PHONE = '221771111111';

async function cleanDb(): Promise<void> {
  await prisma.payment.deleteMany();
  await prisma.delivery.deleteMany();
  await prisma.orderItem.deleteMany();
  await prisma.order.deleteMany();
  await prisma.product.deleteMany();
}

async function product(stock: number, price = 1500): Promise<string> {
  const p = await prisma.product.create({ data: { name: `Produit-${Math.random()}`, price, stock } });
  return p.id;
}

async function pendingOrder(productId: string, quantity = 1, method: PaymentMethod = PaymentMethod.MOBILE_MONEY): Promise<Order> {
  return orderService.createOrder({
    phoneNumber: PHONE,
    items: [{ productId, quantity, unitPrice: 1 }],
    paymentMethod: method,
    address: 'Dakar, Plateau',
  });
}

async function stockOf(id: string): Promise<number> {
  return (await prisma.product.findUniqueOrThrow({ where: { id } })).stock;
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
  if (redis.status === 'wait') await redis.connect();
  expect(await redis.ping()).toBe('PONG');
});

beforeEach(async () => {
  await cleanDb();
  await redis.flushdb();
});

afterAll(async () => {
  await cleanDb();
  await prisma.$disconnect();
  redis.disconnect();
});

describe('createOrder — transaction réelle', () => {
  it('recalcule le prix depuis la base (le unitPrice client est ignoré) et décrémente le stock', async () => {
    const id = await product(10, 2500);
    const order = await pendingOrder(id, 3);
    expect(order.total).toBe(7500);
    expect(await stockOf(id)).toBe(7);
    expect((await prisma.orderItem.findMany({ where: { orderId: order.id } }))[0]?.unitPrice).toBe(2500);
  });

  it('stock insuffisant : ROLLBACK complet (ni commande, ni lignes, stock intact)', async () => {
    const id = await product(2);
    await expect(pendingOrder(id, 5)).rejects.toBeInstanceOf(orderService.InsufficientStockError);
    expect(await prisma.order.count()).toBe(0);
    expect(await prisma.orderItem.count()).toBe(0);
    expect(await stockOf(id)).toBe(2);
  });

  it('panier multi-lignes dont la 2e est en rupture : la 1re ligne est AUSSI annulée', async () => {
    const ok = await product(10);
    const ko = await product(1);
    await expect(
      orderService.createOrder({
        phoneNumber: PHONE,
        items: [
          { productId: ok, quantity: 2, unitPrice: 1 },
          { productId: ko, quantity: 4, unitPrice: 1 },
        ],
        paymentMethod: PaymentMethod.COD,
        address: 'Dakar',
      }),
    ).rejects.toBeInstanceOf(orderService.InsufficientStockError);
    expect(await stockOf(ok)).toBe(10);
    expect(await prisma.order.count()).toBe(0);
  });

  it('COURSE : 10 clients simultanés, 3 unités en stock → exactement 3 commandes, stock à 0, jamais négatif', async () => {
    const id = await product(3);
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => pendingOrder(id, 1)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(7);
    expect(await stockOf(id)).toBe(0);
    expect(await prisma.order.count()).toBe(3);
  });
});

describe('annulation / expiration — stock restauré une seule fois', () => {
  it('cancelOrderAndRestock concurrent : un seul gagnant, stock restauré UNE fois', async () => {
    const id = await product(5);
    const order = await pendingOrder(id, 2);
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => orderService.cancelOrderAndRestock(order.id)));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await stockOf(id)).toBe(5);
  });

  it('une commande PAID n’est jamais annulée par cancelOrderAndRestock', async () => {
    const id = await product(5);
    const order = await pendingOrder(id, 1);
    await orderService.updateOrderStatus(order.id, OrderStatus.PAID);
    expect(await orderService.cancelOrderAndRestock(order.id)).toBe(false);
    expect(await stockOf(id)).toBe(4);
  });

  it('expireStalePendingOrders : annule les vieilles Mobile Money PENDING, épargne les récentes et les COD', async () => {
    const id = await product(10);
    const old = await pendingOrder(id, 1);
    const fresh = await pendingOrder(id, 1);
    const cod = await pendingOrder(id, 1, PaymentMethod.COD);
    const longAgo = new Date(Date.now() - 3 * 3600_000);
    await prisma.order.updateMany({ where: { id: { in: [old.id, cod.id] } }, data: { createdAt: longAgo } });

    expect(await expireStalePendingOrders(60)).toBe(1);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('CANCELLED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe('PENDING');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: cod.id } })).status).toBe('PENDING');
    expect(await stockOf(id)).toBe(8); // 10 - 3 + 1
  });
});

describe('machine d’états des commandes (compare-and-set SQL)', () => {
  it('transitions concurrentes PENDING → PAID : une seule réussit', async () => {
    const order = await pendingOrder(await product(5));
    const wins = await Promise.all(
      Array.from({ length: 8 }, () => orderService.transitionOrderStatus(order.id, OrderStatus.PAID)),
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
  });

  it('CANCELLED → PAID refusé en base (pas de résurrection)', async () => {
    const order = await pendingOrder(await product(5));
    await orderService.cancelOrderAndRestock(order.id);
    expect(await orderService.transitionOrderStatus(order.id, OrderStatus.PAID)).toBe(false);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('CANCELLED');
  });

  it('findOrderByIdPrefix : préfixe < 8 refusé, préfixe de 8 caractères résolu', async () => {
    const order = await pendingOrder(await product(5));
    expect(await orderService.findOrderByIdPrefix(order.id.slice(0, 4))).toBeNull();
    expect((await orderService.findOrderByIdPrefix(order.id.slice(0, 8)))?.id).toBe(order.id);
  });
});

describe('paiements — contraintes et CAS réels', () => {
  async function pay(orderId: string, transactionId: string, amount = 1500): Promise<void> {
    await payments.createPaymentRecord({
      orderId,
      provider: PaymentProvider.CINETPAY,
      transactionId,
      amount,
      currency: 'XOF',
      status: PaymentStatus.PENDING,
    });
  }

  it('transactionId UNIQUE : un doublon est rejeté par PostgreSQL', async () => {
    const order = await pendingOrder(await product(5));
    await pay(order.id, 'TX-1');
    await expect(pay(order.id, 'TX-1')).rejects.toThrow();
    expect(await prisma.payment.count()).toBe(1);
  });

  it('markSuccessIfPending : 12 webhooks simultanés → UN SEUL traitement (pas de double reçu)', async () => {
    const order = await pendingOrder(await product(5));
    await pay(order.id, 'TX-2');
    const wins = await Promise.all(Array.from({ length: 12 }, () => payments.markSuccessIfPending('TX-2')));
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await payments.hasSuccessfulPayment(order.id)).toBe(true);
  });

  it('SUCCESS vs FAILED en course : un seul état final, jamais les deux', async () => {
    const order = await pendingOrder(await product(5));
    await pay(order.id, 'TX-3');
    const [a, b] = await Promise.all([payments.markSuccessIfPending('TX-3'), payments.markFailedIfPending('TX-3')]);
    expect(Number(a) + Number(b)).toBe(1);
  });

  it('failPendingForOrder ne touche que les PENDING de la commande ciblée', async () => {
    const o1 = await pendingOrder(await product(5));
    const o2 = await pendingOrder(await product(5));
    await pay(o1.id, 'TX-4');
    await pay(o2.id, 'TX-5');
    expect(await payments.failPendingForOrder(o1.id)).toBe(1);
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: 'TX-5' } })).status).toBe('PENDING');
  });

  it('ensureDirectPayment : appels concurrents, combien de paiements DIRECT PENDING sont créés ?', async () => {
    const order = await pendingOrder(await product(5));
    await Promise.all(Array.from({ length: 5 }, () => payments.ensureDirectPayment(order)));
    const rows = await prisma.payment.findMany({ where: { orderId: order.id, provider: 'DIRECT' } });
    expect(rows).toHaveLength(1);
  });

  it('settleCODPayment : rejouer la confirmation de livraison ne crée pas de second paiement', async () => {
    const order = await pendingOrder(await product(5));
    await payments.settleCODPayment('LIV-1', order.id, 1500);
    await payments.settleCODPayment('LIV-1', order.id, 1500);
    expect(await prisma.payment.count({ where: { transactionId: 'COD-LIV-1' } })).toBe(1);
  });

  it('un montant décimal est arrondi à l’entier FCFA (colonne INTEGER)', async () => {
    const order = await pendingOrder(await product(5));
    await payments.settleCODPayment('LIV-2', order.id, 1999.6);
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: 'COD-LIV-2' } })).amount).toBe(2000);
  });
});

describe('Redis réel — dédoublonnage des webhooks', () => {
  it('SET NX EX : 20 livraisons simultanées du même message → UN SEUL traitement', async () => {
    const wins = await Promise.all(Array.from({ length: 20 }, () => claimIncomingMessage('wamid.ABC')));
    expect(wins.filter(Boolean)).toHaveLength(1);
  });

  it('la clé expire bien (TTL ≤ 24 h) et porte le préfixe applicatif', async () => {
    await claimIncomingMessage('wamid.TTL');
    const keys = await redis.keys('*webhook:msg:wamid.TTL');
    expect(keys).toHaveLength(1);
    const ttl = await redis.ttl(keys[0] as string);
    expect(ttl).toBeGreaterThan(86_000);
    expect(ttl).toBeLessThanOrEqual(86_400);
  });

  it('releaseIncomingMessage autorise le rejeu (échec de traitement → Evolution réessaie)', async () => {
    expect(await claimIncomingMessage('wamid.RETRY')).toBe(true);
    expect(await claimIncomingMessage('wamid.RETRY')).toBe(false);
    await releaseIncomingMessage('wamid.RETRY');
    expect(await claimIncomingMessage('wamid.RETRY')).toBe(true);
  });
});
