/**
 * INTÉGRATION (mocks aux frontières) — parcours client de bout en bout.
 *
 * Un client écrit via de vrais webhooks Evolution SIGNÉS ; traversent les VRAIS
 * modules : contrôleur webhook → dédoublonnage → journal de conformité Meta →
 * routeur → catalogue → panier → commande → sender (opt-in, fenêtre 24 h,
 * contenu) → appel HTTP Evolution. Seuls PostgreSQL, Redis et HTTP sont simulés
 * (voir helpers/fakes.ts).
 */
jest.mock('../../src/config/redis', () => require('./helpers/mocks').redisModule);
jest.mock('../../src/config/database', () => require('./helpers/mocks').databaseModule);
jest.mock('../../src/config/logger', () => require('./helpers/mocks').loggerModule);
jest.mock('axios', () => require('./helpers/mocks').axiosModule);
jest.mock('fedapay', () => require('./helpers/mocks').fedapayModule);

import { fakeDb, fakeRedis, http } from './helpers/fakes';
import {
  ALICE,
  BOB,
  HUILE,
  MERCHANT,
  RIZ,
  createApp,
  drain,
  evolutionPayload,
  person,
  postInbound,
  reachPaymentChoice,
  resetWorld,
} from './helpers/harness';

const app = createApp();

beforeEach(() => {
  resetWorld();
});

describe('parcours COD complet', () => {
  it('catalogue → produit → quantité → panier → adresse → paiement à la livraison', async () => {
    const alice = person(app, ALICE);

    await alice.say('catalogue');
    const list = http.sent.find((m) => m.to === ALICE && m.path.includes('sendList'));
    expect(list).toBeDefined();
    expect(JSON.stringify(list?.payload)).toContain('Riz 5kg');
    expect(JSON.stringify(list?.payload)).toContain('Huile 1L');

    await alice.say('1'); // détail du Riz
    expect(alice.all().join('\n')).toContain('En stock : 10');

    await alice.say('commander');
    await alice.say('2');
    expect(alice.last()).toContain('Riz 5kg x2');

    await alice.say('commander'); // valide le panier
    await alice.say('Médina, Dakar, près du marché');
    await alice.say('1'); // paiement à la livraison

    // La commande existe, confirmée, au prix de la BASE, stock décrémenté
    const orders = fakeDb.tables.order;
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      phoneNumber: ALICE,
      total: 5000,
      status: 'CONFIRMED',
      paymentMethod: 'COD',
      address: 'Médina, Dakar, près du marché',
    });
    expect(fakeDb.tables.orderItem).toHaveLength(1);
    expect(fakeDb.tables.orderItem[0]).toMatchObject({ productId: RIZ.id, quantity: 2, unitPrice: 2500 });
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(8);

    // Le client est informé, le commerçant aussi (numéro interne, sans fenêtre 24 h)
    expect(alice.last().toLowerCase()).toContain('commande');
    expect(http.textsTo(MERCHANT).join('\n')).toContain('5');
    // Aucun paiement en ligne n'a été créé pour du COD
    expect(fakeDb.tables.payment).toHaveLength(0);
  });

  it('chaque message client est journalisé (preuve d’opt-in et fenêtre 24 h)', async () => {
    const alice = person(app, ALICE);
    await alice.say('catalogue');
    await alice.say('1');

    const inbound = fakeDb.tables.conversationLog.filter((l) => l.fromMe === false && l.phone === ALICE);
    expect(inbound.map((l) => l.text)).toEqual(['catalogue', '1']);
    // Les réponses du bot sont journalisées côté sortant
    expect(fakeDb.tables.conversationLog.some((l) => l.fromMe === true && l.phone === ALICE)).toBe(true);
  });
});

describe('sécurité des prix et du stock', () => {
  it('le total est TOUJOURS recalculé depuis la base, pas depuis le panier de la session', async () => {
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 2); // panier affiché à 2 × 2500

    // Le commerçant change le prix avant que le client ne confirme
    const riz = fakeDb.find('product', { id: RIZ.id });
    if (riz) riz.price = 3000;

    await alice.say('1');

    expect(fakeDb.tables.order[0]).toMatchObject({ total: 6000 }); // 2 × 3000
    expect(fakeDb.tables.orderItem[0]).toMatchObject({ unitPrice: 3000 });
  });

  it('dernier stock : le second client est refusé, aucune commande fantôme ni stock négatif', async () => {
    const alice = person(app, ALICE);
    const bob = person(app, BOB);

    // Huile : stock 3. Les deux ajoutent 2 au panier (le stock suffit à ce moment-là).
    await reachPaymentChoice(alice, 2, 2);
    await reachPaymentChoice(bob, 2, 2);

    await alice.say('1');
    expect(fakeDb.find('product', { id: HUILE.id })?.stock).toBe(1);

    await bob.say('1'); // il ne reste qu'1 unité
    expect(bob.last()).toContain('Stock insuffisant');

    expect(fakeDb.tables.order).toHaveLength(1); // rollback : pas de commande de Bob
    expect(fakeDb.tables.order[0]?.phoneNumber).toBe(ALICE);
    expect(fakeDb.find('product', { id: HUILE.id })?.stock).toBe(1); // jamais négatif
  });

  it('« annuler » en cours de panier : aucune commande créée, stock intact', async () => {
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 3);
    await alice.say('annuler');

    expect(fakeDb.tables.order).toHaveLength(0);
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(10);
  });
});

describe('webhooks rejoués et pannes', () => {
  it('le même message rejoué par Evolution n’est traité qu’une seule fois', async () => {
    const body = evolutionPayload(ALICE, 'catalogue', 'wamid-REJEU-1');

    const first = await postInbound(app, body).expect(200);
    await drain();
    const replay = await postInbound(app, body).expect(200);
    await drain();

    expect(first.body.processed).toBe(true);
    expect(replay.body).toMatchObject({ processed: false, duplicate: true });
    const lists = http.sent.filter((m) => m.to === ALICE && m.path.includes('sendList'));
    expect(lists).toHaveLength(1);
    expect(fakeDb.tables.conversationLog.filter((l) => l.fromMe === false)).toHaveLength(1);
  });

  it('Redis en panne : le webhook répond 200 et le serveur ne plante pas', async () => {
    fakeRedis.failWith = new Error('ECONNREFUSED');

    const res = await postInbound(app, evolutionPayload(ALICE, 'bonjour')).expect(200);
    await drain();

    expect(res.body.received).toBe(true);
    // Le serveur répond encore après la panne
    fakeRedis.failWith = null;
    const alice = person(app, ALICE);
    await alice.say('menu');
    expect(alice.last()).toContain('Bienvenue');
  });

  it('un message avec une mauvaise signature est rejeté sans aucun effet', async () => {
    const body = evolutionPayload(ALICE, 'catalogue');
    await (await import('supertest'))
      .default(app)
      .post('/webhook/messages')
      .set('Content-Type', 'application/json')
      .set('x-evolution-signature', 'f'.repeat(64))
      .send(body)
      .expect(401);
    await drain();

    expect(http.sent).toHaveLength(0);
    expect(fakeDb.tables.conversationLog).toHaveLength(0);
  });
});

describe('conformité Meta (désinscription)', () => {
  it('« STOP » enregistre l’opt-out marketing et accuse réception', async () => {
    const alice = person(app, ALICE);
    await alice.say('bonjour'); // ouvre la conversation (opt-in prouvé)
    await alice.say('STOP');

    expect(alice.last()).toContain('désinscrit');
    expect(fakeDb.find('contactPreference', { phone: ALICE })).toMatchObject({ optOutKeyword: 'STOP' });
  });
});
