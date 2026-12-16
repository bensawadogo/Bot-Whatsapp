/**
 * INTÉGRATION (mocks aux frontières) — paiement Mobile Money par lien CinetPay.
 *
 * Client (webhook Evolution signé) → commande → lien de paiement → callback du
 * fournisseur → RE-VÉRIFICATION auprès du fournisseur (statut ET montant) →
 * commande PAID. C'est le chemin de l'argent : « jamais confiance au webhook seul ».
 */
jest.mock('../../src/config/redis', () => require('./helpers/mocks').redisModule);
jest.mock('../../src/config/database', () => require('./helpers/mocks').databaseModule);
jest.mock('../../src/config/logger', () => require('./helpers/mocks').loggerModule);
jest.mock('axios', () => require('./helpers/mocks').axiosModule);
jest.mock('fedapay', () => require('./helpers/mocks').fedapayModule);

import { config } from '../../src/config/env';
import { fakeDb, fakeRedis, http } from './helpers/fakes';
import {
  ALICE,
  MERCHANT,
  RIZ,
  createApp,
  drain,
  person,
  postCinetPayWebhook,
  reachPaymentChoice,
  resetWorld,
} from './helpers/harness';

const app = createApp();

/** Réponse programmable de l'API de vérification CinetPay (/payment/check). */
let providerCheck: () => unknown;

beforeEach(() => {
  resetWorld();
  let n = 0;
  providerCheck = () => ({ code: '00', data: { status: 'ACCEPTED', amount: '5000' } });
  // L'URL la plus précise d'abord : « /payment/check » avant « /payment »
  http.onProvider('/payment/check', () => providerCheck());
  http.onProvider('/payment', () => ({
    code: '00',
    message: 'OK',
    data: { payment_url: `https://pay.test/checkout/${++n}`, payment_token: `tok-${n}` },
  }));
});

const sessionOf = (phone: string): Record<string, unknown> =>
  JSON.parse(fakeRedis.store.get(`${config.redis.prefix}session:${phone}`) ?? '{}') as Record<string, unknown>;

/** Alice commande 2 × Riz (5000 FCFA) et choisit Mobile Money → lien généré. */
async function orderWithMobileMoney(): Promise<{ alice: ReturnType<typeof person>; txId: string; orderId: string }> {
  const alice = person(app, ALICE);
  await reachPaymentChoice(alice, 1, 2);
  await alice.say('2'); // Mobile Money
  const payment = fakeDb.tables.payment[0];
  return { alice, txId: String(payment?.transactionId), orderId: String(payment?.orderId) };
}

describe('création du paiement', () => {
  it('commande PENDING + paiement PENDING + lien envoyé au client + commerçant prévenu', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();

    expect(fakeDb.find('order', { id: orderId })).toMatchObject({ status: 'PENDING', total: 5000, paymentMethod: 'MOBILE_MONEY' });
    expect(fakeDb.tables.payment).toHaveLength(1);
    expect(fakeDb.tables.payment[0]).toMatchObject({ provider: 'CINETPAY', status: 'PENDING', amount: 5000, currency: 'XOF' });
    expect(txId.startsWith(orderId.slice(0, 8))).toBe(true);

    expect(alice.last()).toContain('https://pay.test/checkout/1');
    expect(alice.last()).toContain('5');
    expect(http.textsTo(MERCHANT).join('\n')).toContain('Paiement en attente');
    // Le stock est réservé dès la commande
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(8);
    // Le montant envoyé au fournisseur est celui de la base
    const created = http.providerPosts.find((p) => p.url.endsWith('/payment'));
    expect((created?.body as { amount: number }).amount).toBe(5000);
    expect(sessionOf(ALICE).state).toBe('AWAITING_PAYMENT');
  });
});

describe('callback du fournisseur', () => {
  it('confirmé + montant exact → commande PAID, paiement SUCCESS, reçu envoyé UNE fois', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();

    await postCinetPayWebhook(app, txId);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PAID');
    expect(fakeDb.find('payment', { transactionId: txId })?.status).toBe('SUCCESS');
    // Reçu TEXTE (lisible en 2G) puis, en dernier, le reçu PDF en document.
    const [receipt, pdfCaption] = alice.all().slice(-2);
    expect(receipt).toContain('Paiement confirmé');
    expect(receipt).toContain('PAYÉE');
    expect(pdfCaption).toContain(`Reçu PDF — Commande #${orderId.slice(0, 8)}`);
    const pdfDoc = http.sent.filter((m) => m.to === ALICE).at(-1)?.payload ?? {};
    expect(pdfDoc).toMatchObject({ mediatype: 'document', mimetype: 'application/pdf' });
    const pdf = Buffer.from(String(pdfDoc.media), 'base64').toString('latin1');
    expect(pdf.startsWith('%PDF-')).toBe(true);
    expect(pdf).toContain('5 000 FCFA');
    expect(http.textsTo(MERCHANT).join('\n')).toContain('Paiement reçu');
    expect(sessionOf(ALICE).state).toBe('COMPLETED');
    // Le fournisseur a bien été re-interrogé (jamais confiance au webhook seul)
    expect(http.providerPosts.some((p) => p.url.endsWith('/payment/check'))).toBe(true);
  });

  it('webhook REJOUÉ : aucun second reçu, aucun double traitement', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();

    await postCinetPayWebhook(app, txId);
    await postCinetPayWebhook(app, txId);
    await postCinetPayWebhook(app, txId);

    expect(alice.all().filter((t) => t.includes('Paiement confirmé'))).toHaveLength(1);
    expect(http.textsTo(MERCHANT).filter((t) => t.includes('Paiement reçu'))).toHaveLength(1);
    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PAID');
  });

  it('webhooks CONCURRENTS : un seul gagne (compare-and-set), un seul reçu', async () => {
    const { alice, txId } = await orderWithMobileMoney();

    await Promise.all([postCinetPayWebhook(app, txId), postCinetPayWebhook(app, txId)]);

    expect(alice.all().filter((t) => t.includes('Paiement confirmé'))).toHaveLength(1);
    expect(fakeDb.tables.payment.filter((p) => p.status === 'SUCCESS')).toHaveLength(1);
  });

  it('montant différent chez le fournisseur → refusé (fraude au montant), commande reste PENDING', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();
    providerCheck = () => ({ code: '00', data: { status: 'ACCEPTED', amount: '100' } });

    await postCinetPayWebhook(app, txId);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PENDING');
    expect(fakeDb.find('payment', { transactionId: txId })?.status).toBe('PENDING');
    expect(alice.all().some((t) => t.includes('Paiement confirmé'))).toBe(false);
  });

  it('le webhook dit ACCEPTED mais le fournisseur dit REFUSED → webhook falsifié ignoré', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();
    providerCheck = () => ({ code: '00', data: { status: 'REFUSED', amount: '5000' } });

    await postCinetPayWebhook(app, txId); // le corps du webhook affirme « ACCEPTED »

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PENDING');
    expect(alice.all().some((t) => t.includes('Paiement confirmé'))).toBe(false);
  });

  it('API du fournisseur indisponible → rien n’est validé, le serveur répond quand même 200', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();
    providerCheck = () => {
      throw new Error('ETIMEDOUT');
    };

    await postCinetPayWebhook(app, txId);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PENDING');
    expect(alice.all().some((t) => t.includes('Paiement confirmé'))).toBe(false);
  });

  it('transaction inconnue → ignorée sans effet de bord', async () => {
    await orderWithMobileMoney();
    const before = JSON.stringify(fakeDb.tables.payment);

    await postCinetPayWebhook(app, 'TX-INCONNUE-123');

    expect(JSON.stringify(fakeDb.tables.payment)).toBe(before);
    expect(fakeDb.tables.order.every((o) => o.status === 'PENDING')).toBe(true);
  });
});

describe('relance et annulation', () => {
  it('« relancer » : nouveau lien, ancien paiement FAILED — un seul paiement actif', async () => {
    const { alice, txId: oldTx } = await orderWithMobileMoney();

    await alice.say('relancer');

    expect(alice.last()).toContain('https://pay.test/checkout/2');
    const payments = fakeDb.tables.payment;
    expect(payments).toHaveLength(2);
    expect(payments.filter((p) => p.status === 'PENDING')).toHaveLength(1);
    expect(fakeDb.find('payment', { transactionId: oldTx })?.status).toBe('FAILED');
  });

  it('encaissement tardif sur l’ANCIEN lien : commande non marquée PAID + alerte commerçant', async () => {
    const { alice, txId: oldTx, orderId } = await orderWithMobileMoney();
    await alice.say('relancer');

    await postCinetPayWebhook(app, oldTx); // le client a quand même payé via l'ancien lien

    expect(fakeDb.find('payment', { transactionId: oldTx })?.status).toBe('FAILED');
    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PENDING');
    expect(http.textsTo(MERCHANT).join('\n')).toContain('encaissé');
    expect(alice.all().some((t) => t.includes('Paiement confirmé'))).toBe(false);
  });

  it('« annuler » avant paiement : commande annulée, stock restauré, paiement FAILED', async () => {
    const { alice, orderId } = await orderWithMobileMoney();
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(8);

    await alice.say('annuler');

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('CANCELLED');
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(10);
    expect(fakeDb.tables.payment.every((p) => p.status === 'FAILED')).toBe(true);
  });

  it('paiement confirmé APRÈS annulation : la commande reste annulée, le commerçant est alerté (remboursement manuel)', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();
    await alice.say('annuler');

    await postCinetPayWebhook(app, txId);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('CANCELLED');
    expect(http.textsTo(MERCHANT).join('\n')).toContain('encaissé');
    await drain();
  });

  it('commande déjà payée : « annuler » refusé, le client est orienté vers le commerçant', async () => {
    const { alice, txId, orderId } = await orderWithMobileMoney();
    await postCinetPayWebhook(app, txId);

    await alice.say('annuler');

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PAID');
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(8); // pas de restock d'une commande payée
  });
});
