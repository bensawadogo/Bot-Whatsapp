/**
 * Tests — API REST remboursements (/api/refunds).
 *
 * Deux niveaux :
 *  1. routes isolées (service mocké) : 401, 400, 200, mapping des erreurs ;
 *  2. routes + VRAI refund.service sur un Prisma en mémoire (compare-and-set
 *     simulé) : preuve qu'un second remboursement ne rembourse ni ne restocke
 *     jamais une deuxième fois, et que les montants restent des entiers FCFA.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { config } from '../src/config/env';
import { prisma } from '../src/config/database';
import { PaymentProvider, PaymentStatus } from '../src/modules/payments/payment.types';
import * as refundService from '../src/modules/payments/refund.service';
import { refundsRouter } from '../src/routes/api/refunds.routes';

jest.mock('../src/config/database', () => ({
  prisma: {
    order: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}));

const { RefundError } = refundService;
const mockedPrisma = prisma as jest.Mocked<typeof prisma>;

const app = express();
app.use(express.json());
app.use('/api', refundsRouter);

const token = (secret = config.server.jwtSecret, expiresIn: jwt.SignOptions['expiresIn'] = '1h'): string =>
  jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, secret, { algorithm: 'HS256', expiresIn });
const AUTH = { Authorization: `Bearer ${token()}` };

/** Espionne les deux fonctions du service sans toucher à `RefundError`. */
let refundSpy: jest.SpyInstance;
let refundableSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  refundSpy = jest.spyOn(refundService, 'refundOrder');
  refundableSpy = jest.spyOn(refundService, 'isRefundable');
});

afterEach(() => {
  refundSpy.mockRestore();
  refundableSpy.mockRestore();
});

const ENDPOINTS: ReadonlyArray<readonly ['get' | 'post', string]> = [
  ['get', '/api/refunds/order-1/refundable'],
  ['post', '/api/refunds/order-1'],
];

describe('Sécurité — /api/refunds exige le JWT dashboard', () => {
  it.each(ENDPOINTS)('%s %s sans token → 401, aucun service appelé', async (method, url) => {
    await request(app)[method](url).expect(401);
    expect(refundSpy).not.toHaveBeenCalled();
    expect(refundableSpy).not.toHaveBeenCalled();
  });

  it.each(ENDPOINTS)('%s %s avec un token signé par une autre clé → 401', async (method, url) => {
    const forged = token('une-autre-cle-secrete-de-32-caracteres!!');
    await request(app)[method](url).set({ Authorization: `Bearer ${forged}` }).expect(401);
    expect(refundSpy).not.toHaveBeenCalled();
  });

  it.each(ENDPOINTS)('%s %s avec un token expiré → 401', async (method, url) => {
    await request(app)[method](url).set({ Authorization: `Bearer ${token(config.server.jwtSecret, -10)}` }).expect(401);
    expect(refundSpy).not.toHaveBeenCalled();
  });

  it.each(ENDPOINTS)('%s %s avec un token illisible → 401', async (method, url) => {
    await request(app)[method](url).set({ Authorization: 'Bearer abc.def.ghi' }).expect(401);
    expect(refundSpy).not.toHaveBeenCalled();
  });
});

describe('GET /api/refunds/:id/refundable', () => {
  it('retourne refundable=true', async () => {
    refundableSpy.mockResolvedValue(true);
    const res = await request(app).get('/api/refunds/order-1/refundable').set(AUTH).expect(200);
    expect(res.body).toEqual({ success: true, refundable: true });
    expect(refundableSpy).toHaveBeenCalledWith('order-1');
  });

  it('retourne refundable=false (commande annulée / sans paiement)', async () => {
    refundableSpy.mockResolvedValue(false);
    const res = await request(app).get('/api/refunds/order-1/refundable').set(AUTH).expect(200);
    expect(res.body).toEqual({ success: true, refundable: false });
  });

  it('500 générique si le service échoue (aucune fuite du message interne)', async () => {
    refundableSpy.mockRejectedValue(new Error('connexion postgres://user:secret@db refusée'));
    const res = await request(app).get('/api/refunds/order-1/refundable').set(AUTH).expect(500);
    expect(res.body).toEqual({ success: false, error: 'Erreur interne' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('POST /api/refunds/:id', () => {
  const result = {
    orderId: 'order-1',
    transactionId: 'tx-cp-9',
    provider: PaymentProvider.CINETPAY,
    amount: 3500,
    restocked: [{ productId: 'prod-1', quantity: 2 }],
  };

  it('rembourse : 200 + montant formaté + action marchand', async () => {
    refundSpy.mockResolvedValue(result);
    const res = await request(app).post('/api/refunds/order-1').set(AUTH).expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.refund.orderId).toBe('order-1');
    expect(res.body.refund.transactionId).toBe('tx-cp-9');
    expect(res.body.refund.amount).toBe(3500);
    expect(Number.isInteger(res.body.refund.amount)).toBe(true);
    // toLocaleString('fr-FR') insère une espace insécable : \s la couvre.
    expect(res.body.refund.amountFormatted).toMatch(/^3\s500 FCFA$/);
    expect(res.body.refund.merchantAction).toContain('tx-cp-9');
    expect(res.body.refund.merchantAction).toContain(PaymentProvider.CINETPAY);
    expect(refundSpy).toHaveBeenCalledTimes(1);
    expect(refundSpy).toHaveBeenCalledWith('order-1');
  });

  it('RefundNotFoundError → 404 (et non 409) avec le message métier', async () => {
    refundSpy.mockRejectedValue(new refundService.RefundNotFoundError('order-1'));
    const res = await request(app).post('/api/refunds/order-1').set(AUTH).expect(404);
    expect(res.body).toEqual({ success: false, error: 'Commande order-1 introuvable' });
  });

  it('RefundError (déjà annulée / pas de paiement) → 409 avec le message métier', async () => {
    refundSpy.mockRejectedValue(new RefundError('Commande déjà annulée — rien à rembourser'));
    const res = await request(app).post('/api/refunds/order-1').set(AUTH).expect(409);
    expect(res.body).toEqual({ success: false, error: 'Commande déjà annulée — rien à rembourser' });
  });

  it('erreur inattendue → 500 générique (aucune fuite)', async () => {
    refundSpy.mockRejectedValue(new Error('deadlock detected on table "Order"'));
    const res = await request(app).post('/api/refunds/order-1').set(AUTH).expect(500);
    expect(res.body).toEqual({ success: false, error: 'Erreur interne' });
    expect(JSON.stringify(res.body)).not.toContain('deadlock');
  });

  it('ne rembourse pas sur GET (verbe non exposé)', async () => {
    await request(app).get('/api/refunds/order-1').set(AUTH).expect(404);
    expect(refundSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Niveau 2 — routes + vrai service sur un Prisma en mémoire
// ---------------------------------------------------------------------------

interface FakeDb {
  order: { id: string; status: string };
  payment: { id: string; provider: string; transactionId: string; amount: number; status: string };
  stock: Record<string, number>;
  stockIncrements: number;
}

/**
 * Branche `prisma.$transaction` / `order.findUnique` sur un état en mémoire.
 * `updateMany` respecte la clause `where` (compare-and-set), comme PostgreSQL :
 * c'est ce qui rend le test significatif pour l'anti double remboursement.
 */
function installFakeDb(initial: Partial<FakeDb> = {}): FakeDb {
  const db: FakeDb = {
    order: { id: 'order-r1', status: 'PAID' },
    payment: {
      id: 'pay-1',
      provider: 'CINETPAY',
      transactionId: 'tx-cp-9',
      amount: 3500,
      status: PaymentStatus.SUCCESS,
    },
    stock: { 'prod-1': 10, 'prod-2': 5 },
    stockIncrements: 0,
    ...initial,
  };
  const items = [
    { productId: 'prod-1', quantity: 2 },
    { productId: 'prod-2', quantity: 1 },
  ];
  const findUnique = jest.fn(async ({ where }: { where: { id: string } }) =>
    where.id === db.order.id ? { ...db.order, items, payments: [{ ...db.payment }] } : null,
  );
  const tx = {
    order: {
      findUnique,
      updateMany: jest.fn(async ({ where, data }: { where: { id: string; status: { not: string } }; data: { status: string } }) => {
        if (db.order.id === where.id && db.order.status !== where.status.not) {
          db.order.status = data.status;
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
    payment: {
      updateMany: jest.fn(async ({ where, data }: { where: { id: string; status: string }; data: { status: string } }) => {
        if (db.payment.id === where.id && db.payment.status === where.status) {
          db.payment.status = data.status;
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
    product: {
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: { stock: { increment: number } } }) => {
        db.stock[where.id] = (db.stock[where.id] ?? 0) + data.stock.increment;
        db.stockIncrements += 1;
        return {};
      }),
    },
  };
  (mockedPrisma.order.findUnique as jest.Mock).mockImplementation(findUnique);
  (mockedPrisma.$transaction as jest.Mock).mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
  return db;
}

describe('Remboursement de bout en bout (routes + service, Prisma en mémoire)', () => {
  it('nominal : paiement REFUNDED, commande CANCELLED, stock remis, montant entier', async () => {
    const db = installFakeDb();

    const res = await request(app).post('/api/refunds/order-r1').set(AUTH).expect(200);

    expect(res.body.refund.amount).toBe(3500);
    expect(Number.isInteger(res.body.refund.amount)).toBe(true);
    expect(res.body.refund.restocked).toEqual([
      { productId: 'prod-1', quantity: 2 },
      { productId: 'prod-2', quantity: 1 },
    ]);
    expect(db.order.status).toBe('CANCELLED');
    expect(db.payment.status).toBe(PaymentStatus.REFUNDED);
    expect(db.stock).toEqual({ 'prod-1': 12, 'prod-2': 6 });
  });

  it('JAMAIS de double remboursement : le 2e appel → 409 et le stock n\'est pas incrémenté 2 fois', async () => {
    const db = installFakeDb();

    await request(app).post('/api/refunds/order-r1').set(AUTH).expect(200);
    const second = await request(app).post('/api/refunds/order-r1').set(AUTH).expect(409);

    expect(second.body.success).toBe(false);
    expect(second.body.refund).toBeUndefined();
    expect(db.stock).toEqual({ 'prod-1': 12, 'prod-2': 6 });
    expect(db.stockIncrements).toBe(2); // 2 lignes, une seule fois
  });

  it('deux remboursements simultanés : un seul aboutit, un seul restock', async () => {
    const db = installFakeDb();

    const [a, b] = await Promise.all([
      request(app).post('/api/refunds/order-r1').set(AUTH),
      request(app).post('/api/refunds/order-r1').set(AUTH),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(db.stock).toEqual({ 'prod-1': 12, 'prod-2': 6 });
    expect(db.stockIncrements).toBe(2);
  });

  it('commande déjà CANCELLED → 409 sans toucher au stock ni au paiement', async () => {
    const db = installFakeDb({ order: { id: 'order-r1', status: 'CANCELLED' } });
    await request(app).post('/api/refunds/order-r1').set(AUTH).expect(409);
    expect(db.payment.status).toBe(PaymentStatus.SUCCESS);
    expect(db.stockIncrements).toBe(0);
  });

  it('paiement non SUCCESS (PENDING / COD) → 409, rien n\'est modifié', async () => {
    const db = installFakeDb({
      payment: { id: 'pay-1', provider: 'CINETPAY', transactionId: 'tx', amount: 3500, status: PaymentStatus.PENDING },
    });
    const res = await request(app).post('/api/refunds/order-r1').set(AUTH).expect(409);
    expect(res.body.error).toMatch(/Aucun paiement SUCCESS/);
    expect(db.order.status).toBe('PAID');
    expect(db.stockIncrements).toBe(0);
  });

  it('commande inconnue → 404 (RefundNotFoundError), aucun effet de bord', async () => {
    const db = installFakeDb();
    const res = await request(app).post('/api/refunds/inconnue').set(AUTH).expect(404);
    expect(res.body.error).toMatch(/introuvable/);
    expect(db.stockIncrements).toBe(0);
    expect(db.order.status).toBe('PAID');
  });

  it('GET refundable reflète l\'état : true avant, false après remboursement', async () => {
    installFakeDb();
    const before = await request(app).get('/api/refunds/order-r1/refundable').set(AUTH).expect(200);
    expect(before.body.refundable).toBe(true);

    await request(app).post('/api/refunds/order-r1').set(AUTH).expect(200);

    const after = await request(app).get('/api/refunds/order-r1/refundable').set(AUTH).expect(200);
    expect(after.body.refundable).toBe(false);
  });

  it('GET refundable : commande inconnue → false (pas de 404 qui révélerait l\'existence)', async () => {
    installFakeDb();
    const res = await request(app).get('/api/refunds/inconnue/refundable').set(AUTH).expect(200);
    expect(res.body.refundable).toBe(false);
  });
});
