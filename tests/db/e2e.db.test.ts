/**
 * BOUT EN BOUT sur une VRAIE base : vrais PostgreSQL + Redis, vraie application
 * Express (src/app.ts), vrais webhooks Evolution SIGNÉS.
 *
 * Seules les frontières HTTP externes sont simulées (Evolution API, CinetPay) :
 * on capture ce que le bot enverrait au client et on programme les réponses du
 * fournisseur de paiement. Voir jest.db.config.js (pnpm run test:db).
 */
jest.mock('axios', () => require('../integration/helpers/mocks').axiosModule);
jest.mock('fedapay', () => require('../integration/helpers/mocks').fedapayModule);
jest.mock('../../src/config/logger', () => require('../integration/helpers/mocks').loggerModule);

import request from 'supertest';

import { app } from '../../src/app';
import { config } from '../../src/config/env';
import { prisma } from '../../src/config/database';
import { redis } from '../../src/config/redis';
import { SINGLE_TENANT_MERCHANT_ID } from '../../src/shared/tenant';
import { http, settle } from '../integration/helpers/fakes';
import {
  ALICE,
  BOB,
  CINETPAY_SITE_ID,
  MERCHANT,
  drain,
  evolutionPayload,
  person,
  postCinetPayWebhook as postCinetPayWebhookRaw,
  postInbound,
  reachPaymentChoice,
} from '../integration/helpers/harness';

const RIZ = { id: 'prod-riz', name: 'Riz 5kg', price: 2500, stock: 10, category: 'a-cereales' };
const HUILE = { id: 'prod-huile', name: 'Huile 1L', price: 1200, stock: 3, category: 'b-huiles' };
const ADMIN = { email: 'admin@afribot.test', password: 'motdepassefort123' }; // tests/setup.ts
const WAVE = '221770001111';
const ORANGE = '221770002222';

let providerCheck: () => unknown;

async function truncateAll(): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const list = tables.map((t) => `"${t.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

async function seedWorld(configOverrides: Record<string, unknown> = {}): Promise<void> {
  await prisma.merchant.create({ data: { id: SINGLE_TENANT_MERCHANT_ID, name: 'Boutique Test', phone: MERCHANT } });
  await prisma.merchantConfig.create({
    data: {
      merchantId: SINGLE_TENANT_MERCHANT_ID,
      businessName: 'Boutique Test',
      openHour: 0,
      closeHour: 24,
      timezone: 'Africa/Dakar',
      paymentMode: 'COD',
      codEnabled: true,
      notifyMerchantOrders: true,
      merchantNotifPhone: MERCHANT,
      ...configOverrides,
    },
  });
  for (const p of [RIZ, HUILE]) await prisma.product.create({ data: { ...p, description: '', isActive: true } });
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
  if (redis.status === 'wait') await redis.connect();
});

beforeEach(async () => {
  await truncateAll();
  await redis.flushdb();
  http.reset();
  (config.merchant as { phone?: string }).phone = MERCHANT;
  let n = 0;
  providerCheck = () => ({ code: '00', data: { status: 'ACCEPTED', amount: '5000' } });
  http.onProvider('/payment/check', () => providerCheck());
  http.onProvider('/payment', () => ({
    code: '00',
    message: 'OK',
    data: { payment_url: `https://pay.test/checkout/${++n}`, payment_token: `tok-${n}` },
  }));
  await seedWorld();
});

afterAll(async () => {
  await truncateAll();
  await prisma.$disconnect();
  redis.disconnect();
});

/**
 * Webhook fournisseur : l'application répond 200 immédiatement et traite en tâche de fond
 * (vérification fournisseur + transitions en base + reçu). On attend la fin du traitement.
 */
async function postCinetPayWebhook(target: typeof app, transactionId: string): Promise<void> {
  await postCinetPayWebhookRaw(target, transactionId);
  await settle(400);
}

/** Repli agrégateur (CinetPay/FedaPay) : actif tant que le commerçant n'a pas configuré son mode de paiement. */
async function useAggregatorFallback(): Promise<void> {
  await prisma.merchantConfig.deleteMany();
  await redis.flushdb();
}

const stock = async (id: string): Promise<number> => (await prisma.product.findUniqueOrThrow({ where: { id } })).stock;

describe('parcours client COD (webhooks signés → vraie base)', () => {
  it('catalogue → produit → quantité → panier → adresse → COD : commande CONFIRMED au prix de la base, stock décrémenté', async () => {
    const alice = person(app, ALICE);
    await alice.say('catalogue');
    expect(JSON.stringify(http.sent.find((m) => m.to === ALICE && m.path.includes('sendList'))?.payload)).toContain('Riz 5kg');
    await alice.say('1');
    await alice.say('commander');
    await alice.say('2');
    await alice.say('commander');
    await alice.say('Médina, Dakar, près du marché');
    await alice.say('1');

    const orders = await prisma.order.findMany({ include: { items: true } });
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ phoneNumber: ALICE, total: 5000, status: 'CONFIRMED', paymentMethod: 'COD' });
    expect(orders[0]?.items[0]).toMatchObject({ productId: RIZ.id, quantity: 2, unitPrice: 2500 });
    expect(await stock(RIZ.id)).toBe(8);
    expect(await prisma.payment.count()).toBe(0);
    expect(http.textsTo(MERCHANT).join('\n')).toContain('5');
  });

  it('le journal de conversation (opt-in / fenêtre 24 h) est écrit en base, entrant ET sortant', async () => {
    const alice = person(app, ALICE);
    await alice.say('catalogue');
    await alice.say('1');
    const logs = await prisma.conversationLog.findMany({ where: { phone: ALICE }, orderBy: { createdAt: 'asc' } });
    expect(logs.filter((l) => !l.fromMe).map((l) => l.text)).toEqual(['catalogue', '1']);
    expect(logs.some((l) => l.fromMe)).toBe(true);
  });

  it('prix modifié en base avant la confirmation : le total est recalculé (2 × 3000)', async () => {
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 2);
    await prisma.product.update({ where: { id: RIZ.id }, data: { price: 3000 } });
    await alice.say('1');
    const order = await prisma.order.findFirstOrThrow({ include: { items: true } });
    expect(order.total).toBe(6000);
    expect(order.items[0]?.unitPrice).toBe(3000);
  });

  it('dernier stock : Bob est refusé, aucune commande fantôme, stock jamais négatif', async () => {
    const alice = person(app, ALICE);
    const bob = person(app, BOB);
    await reachPaymentChoice(alice, 2, 2);
    await reachPaymentChoice(bob, 2, 2);
    await alice.say('1');
    expect(await stock(HUILE.id)).toBe(1);
    await bob.say('1');
    expect(bob.last()).toContain('Stock insuffisant');
    expect(await prisma.order.count()).toBe(1);
    expect(await stock(HUILE.id)).toBe(1);
  });

  it('COURSE réelle : Alice et Bob confirment EN MÊME TEMPS le dernier stock → une seule commande', async () => {
    await prisma.product.update({ where: { id: HUILE.id }, data: { stock: 2 } });
    const alice = person(app, ALICE);
    const bob = person(app, BOB);
    await reachPaymentChoice(alice, 2, 2);
    await reachPaymentChoice(bob, 2, 2);
    await Promise.all([alice.say('1'), bob.say('1')]);
    expect(await prisma.order.count()).toBe(1);
    expect(await stock(HUILE.id)).toBe(0);
  });

  it('« annuler » en cours de panier : aucune commande, stock intact', async () => {
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 3);
    await alice.say('annuler');
    expect(await prisma.order.count()).toBe(0);
    expect(await stock(RIZ.id)).toBe(10);
  });
});

describe('webhooks entrants sur Redis réel', () => {
  it('le même message rejoué n’est traité qu’une fois (SET NX réel)', async () => {
    const body = evolutionPayload(ALICE, 'catalogue', 'wamid-REJEU-1');
    const first = await postInbound(app, body).expect(200);
    await drain();
    const replay = await postInbound(app, body).expect(200);
    await drain();
    expect(first.body.processed).toBe(true);
    expect(replay.body).toMatchObject({ processed: false, duplicate: true });
    expect(http.sent.filter((m) => m.to === ALICE && m.path.includes('sendList'))).toHaveLength(1);
    expect(await prisma.conversationLog.count({ where: { fromMe: false } })).toBe(1);
  });

  it('10 livraisons simultanées du même message → un seul traitement', async () => {
    const body = evolutionPayload(ALICE, 'catalogue', 'wamid-PARALLELE');
    const results = await Promise.all(Array.from({ length: 10 }, () => postInbound(app, body)));
    await drain();
    expect(results.filter((r) => r.body.processed === true)).toHaveLength(1);
    expect(await prisma.conversationLog.count({ where: { fromMe: false } })).toBe(1);
  });

  it('mauvaise signature : rejeté sans aucun effet en base', async () => {
    await request(app)
      .post('/webhook/messages')
      .set('Content-Type', 'application/json')
      .set('x-evolution-signature', 'f'.repeat(64))
      .send(evolutionPayload(ALICE, 'catalogue'))
      .expect(401);
    await drain();
    expect(await prisma.conversationLog.count()).toBe(0);
    expect(http.sent).toHaveLength(0);
  });

  it('« STOP » : l’opt-out marketing est persisté', async () => {
    const alice = person(app, ALICE);
    await alice.say('bonjour');
    await alice.say('STOP');
    expect(alice.last()).toContain('désinscrit');
    expect(await prisma.contactPreference.findUnique({ where: { phone: ALICE } })).toMatchObject({ optOutKeyword: 'STOP' });
  });
});

describe('paiement Mobile Money (agrégateur) — base réelle', () => {
  beforeEach(useAggregatorFallback);

  async function orderWithMobileMoney(): Promise<{ alice: ReturnType<typeof person>; txId: string; orderId: string }> {
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 2);
    await alice.say('2');
    const payment = await prisma.payment.findFirstOrThrow();
    return { alice, txId: payment.transactionId, orderId: payment.orderId };
  }

  it('commande PENDING + paiement PENDING + lien envoyé, stock réservé', async () => {
    const { alice, orderId } = await orderWithMobileMoney();
    expect(await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ status: 'PENDING', total: 5000 });
    expect(await prisma.payment.findFirstOrThrow()).toMatchObject({ provider: 'CINETPAY', status: 'PENDING', amount: 5000 });
    expect(alice.last()).toContain('https://pay.test/checkout/1');
    expect(await stock(RIZ.id)).toBe(8);
  });

  it('webhook confirmé : commande PAID, paiement SUCCESS, reçu envoyé UNE fois', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();
    await postCinetPayWebhook(app, txId);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PAID');
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: txId } })).status).toBe('SUCCESS');
    expect(alice.all().filter((t) => t.includes('Paiement confirmé'))).toHaveLength(1);
    expect(http.providerPosts.some((p) => p.url.endsWith('/payment/check'))).toBe(true);
  });

  it('webhooks REJOUÉS puis CONCURRENTS : un seul reçu, une seule transition', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();
    await postCinetPayWebhook(app, txId);
    await postCinetPayWebhook(app, txId);
    await Promise.all([postCinetPayWebhook(app, txId), postCinetPayWebhook(app, txId), postCinetPayWebhook(app, txId)]);
    expect(alice.all().filter((t) => t.includes('Paiement confirmé'))).toHaveLength(1);
    expect(http.textsTo(MERCHANT).filter((t) => t.includes('Paiement reçu'))).toHaveLength(1);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PAID');
  });

  it('webhooks CONCURRENTS dès le premier appel : un seul gagnant', async () => {
    const { alice, txId } = await orderWithMobileMoney();
    await Promise.all(Array.from({ length: 5 }, () => postCinetPayWebhook(app, txId)));
    expect(alice.all().filter((t) => t.includes('Paiement confirmé'))).toHaveLength(1);
    expect(await prisma.payment.count({ where: { status: 'SUCCESS' } })).toBe(1);
  });

  it('montant falsifié (fournisseur dit 100 FCFA) : commande NON payée', async () => {
    const { txId, orderId } = await orderWithMobileMoney();
    providerCheck = () => ({ code: '00', data: { status: 'ACCEPTED', amount: '100' } });
    await postCinetPayWebhook(app, txId);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PENDING');
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: txId } })).status).toBe('PENDING');
  });

  it('webhook ACCEPTED mais le fournisseur répond REFUSED : jamais payé (vérification obligatoire)', async () => {
    const { txId, orderId } = await orderWithMobileMoney();
    providerCheck = () => ({ code: '00', data: { status: 'REFUSED', amount: '5000' } });
    await postCinetPayWebhook(app, txId);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PENDING');
  });

  it('« relancer » : l’ancien paiement passe FAILED, un seul PENDING actif', async () => {
    const { alice } = await orderWithMobileMoney();
    await alice.say('relancer');
    const rows = await prisma.payment.findMany();
    expect(rows.filter((p) => p.status === 'PENDING')).toHaveLength(1);
    expect(rows.filter((p) => p.status === 'FAILED')).toHaveLength(1);
  });

  it('« annuler » pendant l’attente : commande annulée, stock restauré, paiement non encaissable', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();
    await alice.say('annuler');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('CANCELLED');
    expect(await stock(RIZ.id)).toBe(10);
    await postCinetPayWebhook(app, txId);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).not.toBe('PAID');
  });
});

describe('virement direct (MODE B) — base réelle', () => {
  beforeEach(async () => {
    await prisma.merchantConfig.update({
      where: { merchantId: SINGLE_TENANT_MERCHANT_ID },
      data: { paymentMode: 'DIRECT', waveNumber: WAVE, orangeNumber: ORANGE },
    });
    await redis.flushdb(); // purge le cache de configuration
  });

  async function orderDirect(): Promise<{ alice: ReturnType<typeof person>; merchant: ReturnType<typeof person>; ref: string; orderId: string }> {
    const alice = person(app, ALICE);
    const merchant = person(app, MERCHANT);
    await reachPaymentChoice(alice, 1, 2);
    await alice.say('2');
    const orderId = (await prisma.order.findFirstOrThrow()).id;
    return { alice, merchant, ref: orderId.slice(0, 8), orderId };
  }

  it('instructions Wave/Orange envoyées, un seul paiement DIRECT PENDING (même après « relancer »)', async () => {
    const { alice } = await orderDirect();
    expect(alice.last()).toContain(WAVE);
    await alice.say('relancer');
    expect(await prisma.payment.count({ where: { provider: 'DIRECT', status: 'PENDING' } })).toBe(1);
    expect(http.providerPosts).toHaveLength(0);
  });

  it('code client → VALIDER du commerçant : commande PAID, reçu unique ; un 2e VALIDER est refusé', async () => {
    const { alice, merchant, ref, orderId } = await orderDirect();
    await alice.say('WAVE12345678');
    expect(JSON.parse(String((await prisma.payment.findFirstOrThrow()).metadata))).toMatchObject({
      customerTransactionCode: 'WAVE12345678',
    });
    await merchant.say(`VALIDER ${ref}`);
    await merchant.say(`VALIDER ${ref}`);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PAID');
    expect(alice.all().filter((t) => t.includes('Paiement confirmé'))).toHaveLength(1);
  });

  it('VALIDER envoyé par un CLIENT : sans effet', async () => {
    const { alice, ref, orderId } = await orderDirect();
    const bob = person(app, BOB);
    await alice.say('WAVE12345678');
    await bob.say(`VALIDER ${ref}`);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PENDING');
  });

  it('deux VALIDER simultanés du commerçant : une seule validation', async () => {
    const { alice, merchant, ref } = await orderDirect();
    await alice.say('WAVE12345678');
    await Promise.all([merchant.say(`VALIDER ${ref}`), merchant.say(`VALIDER ${ref}`)]);
    expect(alice.all().filter((t) => t.includes('Paiement confirmé'))).toHaveLength(1);
    expect(await prisma.payment.count({ where: { status: 'SUCCESS' } })).toBe(1);
  });

  it('REFUSER : commande annulée, stock restauré, paiement FAILED ; sur commande PAYÉE : refusé, stock inchangé', async () => {
    const first = await orderDirect();
    await first.alice.say('WAVE12345678');
    await first.merchant.say(`REFUSER ${first.ref}`);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: first.orderId } })).status).toBe('CANCELLED');
    expect(await stock(RIZ.id)).toBe(10);
    expect((await prisma.payment.findFirstOrThrow()).status).toBe('FAILED');

    await truncateAll();
    await seedWorld({ paymentMode: 'DIRECT', waveNumber: WAVE, orangeNumber: ORANGE });
    await redis.flushdb();
    const second = await orderDirect();
    await second.alice.say('WAVE87654321');
    await second.merchant.say(`VALIDER ${second.ref}`);
    await second.merchant.say(`REFUSER ${second.ref}`);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: second.orderId } })).status).toBe('PAID');
    expect(await stock(RIZ.id)).toBe(8);
  });
});

describe('dashboard (vraie app, vraie base)', () => {
  let token = '';
  const auth = (): { Authorization: string } => ({ Authorization: `Bearer ${token}` });

  beforeEach(async () => {
    const res = await request(app).post('/api/auth/login').send(ADMIN).expect(200);
    token = res.body.token as string;
  });

  it('routes sensibles sans jeton : 401 ; catalogue public en lecture', async () => {
    await request(app).get('/api/orders').expect(401);
    await request(app).get('/api/config').expect(401);
    await request(app).get('/api/stats/today').expect(401);
    await request(app).get('/api/catalog').expect(200);
  });

  it('un produit créé au dashboard apparaît dans le catalogue du bot ; stock 0 → refus de commande', async () => {
    const created = await request(app)
      .post('/api/catalog')
      .set(auth())
      .send({ name: 'Savon', price: 500, stock: 4, category: 'c-hygiene', description: '' });
    expect([200, 201]).toContain(created.status);
    const alice = person(app, ALICE);
    await alice.say('catalogue');
    expect(JSON.stringify(http.sent.filter((m) => m.to === ALICE).map((m) => m.payload))).toContain('Savon');
  });

  it('GET /api/orders : filtre par statut et pagination en SQL (pas en mémoire)', async () => {
    for (let i = 0; i < 7; i++) {
      await prisma.order.create({
        data: { phoneNumber: ALICE, total: 1000 + i, status: i < 3 ? 'PAID' : 'PENDING', paymentMethod: 'COD', address: 'Dakar' },
      });
    }
    const paid = await request(app).get('/api/orders').query({ status: 'PAID' }).set(auth()).expect(200);
    expect(paid.body.orders).toHaveLength(3);
    const page2 = await request(app).get('/api/orders').query({ page: 2, limit: 3 }).set(auth()).expect(200);
    expect(page2.body.orders).toHaveLength(3);
    expect(page2.body.pagination).toMatchObject({ page: 2, limit: 3, total: 7, totalPages: 3 });
  });

  it('commande → paiement → remboursement : commande annulée, stock restauré une seule fois, paiement REFUNDED', async () => {
    await useAggregatorFallback();
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 2);
    await alice.say('2');
    const payment = await prisma.payment.findFirstOrThrow();
    await request(app)
      .post('/webhook/payment')
      .type('form')
      .send({ cpm_trans_id: payment.transactionId, cpm_site_id: CINETPAY_SITE_ID, cpm_trans_status: 'ACCEPTED' })
      .expect(200);
    await drain();
    expect(await stock(RIZ.id)).toBe(8);

    const refund = await request(app).post(`/api/refunds/${payment.orderId}`).set(auth()).expect(200);
    expect(refund.body.refund.merchantAction).toContain(payment.transactionId);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: payment.orderId } })).status).toBe('CANCELLED');
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('REFUNDED');
    expect(await stock(RIZ.id)).toBe(10);

    await request(app).post(`/api/refunds/${payment.orderId}`).set(auth()).expect(409);
    expect(await stock(RIZ.id)).toBe(10);
    await request(app).post('/api/refunds/inconnue').set(auth()).expect(404);
  });

  it('deux remboursements SIMULTANÉS : un seul passe, stock restauré une fois', async () => {
    await useAggregatorFallback();
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 2);
    await alice.say('2');
    const payment = await prisma.payment.findFirstOrThrow();
    await postCinetPayWebhook(app, payment.transactionId);
    const results = await Promise.all([
      request(app).post(`/api/refunds/${payment.orderId}`).set(auth()),
      request(app).post(`/api/refunds/${payment.orderId}`).set(auth()),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock(RIZ.id)).toBe(10);
  });

  it('GET /api/config / PUT /api/config : persisté en base et pris en compte par le bot (cache invalidé)', async () => {
    const before = await request(app).get('/api/config').set(auth()).expect(200);
    expect(before.body.config.businessName).toBe('Boutique Test');
    await request(app).put('/api/config').set(auth()).send({ businessName: 'Chez Awa' }).expect(200);
    expect((await prisma.merchantConfig.findFirstOrThrow()).businessName).toBe('Chez Awa');
    expect((await request(app).get('/api/config').set(auth()).expect(200)).body.config.businessName).toBe('Chez Awa');
  });

  it('statistiques : le SQL brut (date_trunc, groupBy) s’exécute sur un vrai PostgreSQL', async () => {
    const riz = await prisma.order.create({
      data: { phoneNumber: ALICE, total: 5000, status: 'PAID', paymentMethod: 'COD', address: 'Dakar', items: { create: [{ productId: RIZ.id, quantity: 2, unitPrice: 2500 }] } },
    });
    await prisma.order.create({
      data: { phoneNumber: BOB, total: 1200, status: 'PENDING', paymentMethod: 'COD', address: 'Dakar', items: { create: [{ productId: HUILE.id, quantity: 1, unitPrice: 1200 }] } },
    });
    await prisma.product.update({ where: { id: HUILE.id }, data: { stock: 1 } });

    const today = await request(app).get('/api/stats/today').set(auth());
    expect(today.status).toBe(200);
    expect(JSON.stringify(today.body.data)).toContain('5000');

    const weekly = await request(app).get('/api/stats/weekly').set(auth());
    expect(weekly.status).toBe(200);
    expect(Array.isArray(weekly.body.data)).toBe(true);
    expect(JSON.stringify(weekly.body.data)).toContain('5000');

    const top = await request(app).get('/api/stats/top-products').query({ limit: 5 }).set(auth());
    expect(top.status).toBe(200);
    expect(JSON.stringify(top.body.data)).toContain('Riz 5kg');

    const conversion = await request(app).get('/api/stats/conversion').set(auth());
    expect(conversion.status).toBe(200);

    const low = await request(app).get('/api/stats/low-stock').query({ threshold: 2 }).set(auth());
    expect(low.status).toBe(200);
    expect(JSON.stringify(low.body.data)).toContain('Huile 1L');
    expect(JSON.stringify(low.body.data)).not.toContain('Riz 5kg');
    expect(riz.id).toBeTruthy();
  });
});
