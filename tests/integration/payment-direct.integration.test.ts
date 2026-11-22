/**
 * INTÉGRATION (mocks aux frontières) — MODE B : virement direct Wave / Orange
 * Money, validé À LA MAIN par le commerçant (« VALIDER xxxxxxxx » / « REFUSER xxxxxxxx »).
 *
 * Tout passe par de vrais webhooks Evolution signés : le client ET le commerçant
 * écrivent au même numéro AfriBot ; le routeur distingue le commerçant par son
 * numéro. Garde-fou central : seul ce numéro peut valider un paiement.
 */
jest.mock('../../src/config/redis', () => require('./helpers/mocks').redisModule);
jest.mock('../../src/config/database', () => require('./helpers/mocks').databaseModule);
jest.mock('../../src/config/logger', () => require('./helpers/mocks').loggerModule);
jest.mock('axios', () => require('./helpers/mocks').axiosModule);
jest.mock('fedapay', () => require('./helpers/mocks').fedapayModule);

import { fakeDb, http } from './helpers/fakes';
import {
  ALICE,
  BOB,
  MERCHANT,
  RIZ,
  createApp,
  person,
  reachPaymentChoice,
  resetWorld,
  seedMerchantConfig,
} from './helpers/harness';

const app = createApp();
const WAVE = '221770001111';
const ORANGE = '221770002222';

beforeEach(() => {
  resetWorld();
  seedMerchantConfig({ paymentMode: 'DIRECT', waveNumber: WAVE, orangeNumber: ORANGE });
});

/** Alice commande 2 × Riz et choisit le paiement direct ; renvoie la référence courte. */
async function orderDirect(): Promise<{ alice: ReturnType<typeof person>; merchant: ReturnType<typeof person>; ref: string; orderId: string }> {
  const alice = person(app, ALICE);
  const merchant = person(app, MERCHANT);
  await reachPaymentChoice(alice, 1, 2);
  await alice.say('2'); // Mobile Money → instructions de virement direct
  const orderId = String(fakeDb.tables.order[0]?.id);
  return { alice, merchant, ref: orderId.slice(0, 8), orderId };
}

describe('instructions de virement', () => {
  it('le client reçoit les numéros Wave et Orange ; un paiement DIRECT PENDING est créé', async () => {
    const { alice } = await orderDirect();

    const instructions = alice.last();
    expect(instructions).toContain(WAVE);
    expect(instructions).toContain(ORANGE);
    expect(instructions).toContain('code de transaction');
    expect(fakeDb.tables.payment).toHaveLength(1);
    expect(fakeDb.tables.payment[0]).toMatchObject({ provider: 'DIRECT', status: 'PENDING', amount: 5000 });
    expect(http.textsTo(MERCHANT).join('\n')).toContain('Attente du virement');
    // Aucun appel à un agrégateur en mode direct
    expect(http.providerPosts).toHaveLength(0);
  });

  it('un nouvel appel « relancer » ne crée pas de second paiement DIRECT (idempotent)', async () => {
    const { alice } = await orderDirect();
    await alice.say('relancer');

    expect(fakeDb.tables.payment.filter((p) => p.provider === 'DIRECT' && p.status === 'PENDING')).toHaveLength(1);
  });
});

describe('code de transaction → VALIDER', () => {
  it('le client envoie son code, le commerçant tape VALIDER → commande PAID, client prévenu', async () => {
    const { alice, merchant, ref, orderId } = await orderDirect();

    await alice.say('WAVE12345678');
    expect(alice.last()).toContain('code a été transmis');
    expect(JSON.parse(String(fakeDb.tables.payment[0]?.metadata))).toMatchObject({
      customerTransactionCode: 'WAVE12345678',
    });
    // Le commerçant reçoit le code ET la commande à taper (même si ses notifications sont coupées : `force`)
    const alert = http.textsTo(MERCHANT).find((t) => t.includes('WAVE12345678')) ?? '';
    expect(alert).toContain(`VALIDER ${ref}`);

    await merchant.say(`VALIDER ${ref}`);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PAID');
    expect(fakeDb.tables.payment[0]?.status).toBe('SUCCESS');
    expect(merchant.last()).toContain('Paiement confirmé');
    expect(alice.last()).toContain('Paiement confirmé');
  });

  it('VALIDER répété : le 2e est refusé (« déjà traité »), un seul reçu client', async () => {
    const { alice, merchant, ref } = await orderDirect();
    await alice.say('WAVE12345678');

    await merchant.say(`VALIDER ${ref}`);
    await merchant.say(`VALIDER ${ref}`);

    expect(merchant.last()).toContain('Aucun paiement en attente'); // plus de PENDING à valider
    expect(alice.all().filter((t) => t.includes('Paiement confirmé'))).toHaveLength(1);
  });

  it('VALIDER envoyé par un CLIENT (pas le commerçant) : sans effet, la commande reste PENDING', async () => {
    const { alice, ref, orderId } = await orderDirect();
    const bob = person(app, BOB);
    await alice.say('WAVE12345678');

    await bob.say(`VALIDER ${ref}`);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PENDING');
    expect(fakeDb.tables.payment[0]?.status).toBe('PENDING');
    expect(bob.all().some((t) => t.includes('Paiement confirmé'))).toBe(false);
  });

  it('référence inconnue : le commerçant est prévenu, rien ne change', async () => {
    const { merchant, orderId } = await orderDirect();

    await merchant.say('VALIDER deadbeef');

    expect(merchant.last()).toContain('introuvable');
    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PENDING');
  });

  it('un message « VALIDER » du commerçant ne passe pas la commande PAID si elle a été annulée entre-temps', async () => {
    const { alice, merchant, ref, orderId } = await orderDirect();
    await alice.say('WAVE12345678');
    await alice.say('annuler');
    expect(fakeDb.find('order', { id: orderId })?.status).toBe('CANCELLED');

    await merchant.say(`VALIDER ${ref}`);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('CANCELLED');
    expect(alice.all().some((t) => t.includes('Paiement confirmé'))).toBe(false);
  });
});

describe('REFUSER', () => {
  it('annule la commande, restaure le stock, marque le paiement FAILED, prévient le client', async () => {
    const { alice, merchant, ref, orderId } = await orderDirect();
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(8);
    await alice.say('WAVE12345678');

    await merchant.say(`REFUSER ${ref}`);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('CANCELLED');
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(10);
    expect(fakeDb.tables.payment[0]?.status).toBe('FAILED');
    expect(merchant.last()).toContain('annulée');
    expect(alice.last()).toContain('annulée');
  });

  it('REFUSER répété ou sur une commande déjà payée ne restocke jamais deux fois', async () => {
    const { alice, merchant, ref, orderId } = await orderDirect();
    await alice.say('WAVE12345678');
    await merchant.say(`VALIDER ${ref}`);

    await merchant.say(`REFUSER ${ref}`); // commande déjà PAID

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('PAID');
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(8);
    expect(merchant.last()).toContain('Impossible de refuser');
  });
});

describe('cas limites du client', () => {
  it('un message trop court n’est pas pris pour un code de transaction', async () => {
    const { alice } = await orderDirect();

    await alice.say('ok');

    expect(fakeDb.tables.payment[0]?.metadata ?? null).toBeNull();
    expect(alice.last()).toContain('Votre paiement est en cours');
  });
});
