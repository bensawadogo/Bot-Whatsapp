/**
 * INTÉGRATION (mocks aux frontières) — l'application RÉELLE (`src/app.ts`) :
 * middlewares de sécurité, limiteur de débit, ordre de montage, gestion
 * d'erreurs, authentification JWT, et le dialogue dashboard ↔ bot WhatsApp.
 *
 * Seuls PostgreSQL, Redis et HTTP sont simulés (voir helpers/fakes.ts).
 */
jest.mock('../../src/config/redis', () => require('./helpers/mocks').redisModule);
jest.mock('../../src/config/database', () => require('./helpers/mocks').databaseModule);
jest.mock('../../src/config/logger', () => require('./helpers/mocks').loggerModule);
jest.mock('axios', () => require('./helpers/mocks').axiosModule);
jest.mock('fedapay', () => require('./helpers/mocks').fedapayModule);

import request from 'supertest';

import { app } from '../../src/app';
import { fakeDb, fakeRedis, http } from './helpers/fakes';
import {
  ALICE,
  CINETPAY_SITE_ID,
  RIZ,
  drain,
  person,
  reachPaymentChoice,
  resetWorld,
} from './helpers/harness';

const ADMIN = { email: 'admin@afribot.test', password: 'motdepassefort123' }; // tests/setup.ts

let token = '';
const auth = (): { Authorization: string } => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  const res = await request(app).post('/api/auth/login').send(ADMIN).expect(200);
  token = res.body.token as string;
});

beforeEach(() => {
  resetWorld();
  let n = 0;
  http.onProvider('/payment/check', () => ({ code: '00', data: { status: 'ACCEPTED', amount: '5000' } }));
  http.onProvider('/payment', () => ({
    code: '00',
    message: 'OK',
    data: { payment_url: `https://pay.test/checkout/${++n}`, payment_token: 't' },
  }));
});

describe('santé et sécurité HTTP', () => {
  it('GET /health : 200 quand Redis et la base répondent', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.body.status).toBe('ok');
  });

  it('GET /health : 503 si Redis est en panne', async () => {
    fakeRedis.failWith = new Error('ECONNREFUSED');
    const res = await request(app).get('/health').expect(503);
    expect(res.body).toMatchObject({ status: 'degraded', redis: false, db: true });
  });

  it('GET /health : 503 si la base est en panne', async () => {
    const original = fakeDb.prisma.$queryRaw;
    fakeDb.prisma.$queryRaw = async (): Promise<never> => {
      throw new Error('db down');
    };
    try {
      const res = await request(app).get('/health').expect(503);
      expect(res.body).toMatchObject({ status: 'degraded', redis: true, db: false });
    } finally {
      fakeDb.prisma.$queryRaw = original;
    }
  });

  it('en-têtes de sécurité (helmet) : pas de X-Powered-By, nosniff, HSTS', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
  });

  it('CORS : seule l’origine du dashboard est autorisée', async () => {
    const allowed = await request(app).get('/health').set('Origin', 'https://afribot.test');
    const foreign = await request(app).get('/health').set('Origin', 'https://pirate.example');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://afribot.test');
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('route inconnue : 404 JSON (pas de page HTML ni de trace)', async () => {
    const res = await request(app).get('/nimporte/quoi').expect(404);
    expect(res.body).toEqual({ error: 'Route introuvable' });
  });

  it('corps JSON mal formé sur /api : 400 propre, sans trace ni détail technique', async () => {
    const res = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{pas du json');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Requête invalide' });
  });

  it('corps trop volumineux (> 1 Mo) : 413, sans traiter la requête', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: ADMIN.email, password: 'x'.repeat(1_100_000) }));
    expect(res.status).toBe(413);
    expect(res.body.error).toContain('volumineux');
  });
});

describe('authentification : TOUTES les routes sensibles exigent un jeton', () => {
  it.each([
    ['get', '/api/orders'],
    ['get', '/api/orders/x'],
    ['get', '/api/stats/today'],
    ['get', '/api/stats/weekly'],
    ['get', '/api/config'],
    ['put', '/api/config'],
    ['get', '/api/templates'],
    ['post', '/api/templates/submit'],
    ['post', '/api/catalog'],
    ['put', '/api/catalog/x'],
    ['patch', '/api/catalog/x/stock'],
    ['delete', '/api/catalog/x'],
    ['post', '/api/refunds/x'],
    ['get', '/api/refunds/x/refundable'],
    ['get', '/api/auth/me'],
  ] as const)('%s %s sans jeton → 401', async (method, url) => {
    await request(app)[method](url).send({}).expect(401);
  });

  it('mauvais mot de passe → 401 ; bon mot de passe → jeton', async () => {
    await request(app).post('/api/auth/login').send({ email: ADMIN.email, password: 'mauvais-mot-de-passe' }).expect(401);
    expect(token.split('.')).toHaveLength(3);
  });

  it('jeton falsifié → 401', async () => {
    const forged = `${token.slice(0, -4)}AAAA`;
    await request(app).get('/api/orders').set('Authorization', `Bearer ${forged}`).expect(401);
  });

  it('le catalogue en lecture reste public (le bot et le site vitrine en ont besoin)', async () => {
    await request(app).get('/api/catalog').expect(200);
  });
});

describe('dashboard ↔ bot WhatsApp', () => {
  it('un produit créé au dashboard apparaît dans le catalogue envoyé au client', async () => {
    await request(app)
      .post('/api/catalog')
      .set(auth())
      .send({ name: 'Sucre 1kg', price: 900, stock: 20, category: 'c-epicerie' })
      .expect(201);
    expect(fakeDb.find('product', { name: 'Sucre 1kg' })).toMatchObject({ price: 900, stock: 20, isActive: true });

    const alice = person(app, ALICE);
    await alice.say('catalogue');

    const list = http.sent.find((m) => m.to === ALICE && m.path.includes('sendList'));
    expect(JSON.stringify(list?.payload)).toContain('Sucre 1kg');
  });

  it('stock mis à 0 au dashboard : le bot refuse de lancer la commande', async () => {
    await request(app).patch(`/api/catalog/${RIZ.id}/stock`).set(auth()).send({ stock: 0 }).expect(200);

    const alice = person(app, ALICE);
    await alice.say('catalogue');
    await alice.say('1'); // Riz
    await alice.say('commander');

    expect(alice.last()).toContain('rupture de stock');
    expect(fakeDb.tables.order).toHaveLength(0);
  });

  it('produit désactivé au dashboard : il disparaît du catalogue du bot', async () => {
    await request(app).delete(`/api/catalog/${RIZ.id}`).set(auth()).expect(200);

    const alice = person(app, ALICE);
    await alice.say('catalogue');

    const list = http.sent.find((m) => m.to === ALICE && m.path.includes('sendList'));
    expect(JSON.stringify(list?.payload)).not.toContain('Riz 5kg');
    expect(JSON.stringify(list?.payload)).toContain('Huile 1L');
  });

  it('un prix modifié au dashboard est appliqué à la commande suivante', async () => {
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 2);
    await request(app).put(`/api/catalog/${RIZ.id}`).set(auth()).send({ price: 4000 }).expect(200);

    await alice.say('1'); // paiement à la livraison

    expect(fakeDb.tables.order[0]).toMatchObject({ total: 8000 });
  });
});

describe('boucle complète : commande → paiement → remboursement', () => {
  async function paidOrder(): Promise<{ orderId: string; txId: string }> {
    const alice = person(app, ALICE);
    await reachPaymentChoice(alice, 1, 2);
    await alice.say('2'); // Mobile Money
    const payment = fakeDb.tables.payment[0];
    const txId = String(payment?.transactionId);

    // CinetPay notifie en application/x-www-form-urlencoded (parseur de la VRAIE app)
    await request(app)
      .post('/webhook/payment')
      .type('form')
      .send({ cpm_trans_id: txId, cpm_site_id: CINETPAY_SITE_ID, cpm_trans_status: 'ACCEPTED' })
      .expect(200);
    await drain();
    return { orderId: String(payment?.orderId), txId };
  }

  it('le dashboard voit la commande PAYÉE, puis la rembourse : annulée, stock restauré, paiement REFUNDED', async () => {
    const { orderId, txId } = await paidOrder();
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(8);

    const list = await request(app).get('/api/orders').query({ status: 'PAID' }).set(auth()).expect(200);
    expect(list.body.orders).toHaveLength(1);
    expect(list.body.orders[0]).toMatchObject({ id: orderId, total: 5000 });

    const refundable = await request(app).get(`/api/refunds/${orderId}/refundable`).set(auth()).expect(200);
    expect(refundable.body.refundable).toBe(true);

    const refund = await request(app).post(`/api/refunds/${orderId}`).set(auth()).expect(200);
    expect(refund.body.refund.merchantAction).toContain(txId);

    expect(fakeDb.find('order', { id: orderId })?.status).toBe('CANCELLED');
    expect(fakeDb.find('payment', { transactionId: txId })?.status).toBe('REFUNDED');
    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(10);
  });

  it('un second remboursement est refusé (409) et ne restocke pas deux fois', async () => {
    const { orderId } = await paidOrder();
    await request(app).post(`/api/refunds/${orderId}`).set(auth()).expect(200);

    await request(app).post(`/api/refunds/${orderId}`).set(auth()).expect(409);

    expect(fakeDb.find('product', { id: RIZ.id })?.stock).toBe(10); // pas 12
  });

  it('rembourser une commande inconnue → 404', async () => {
    await request(app).post('/api/refunds/inconnue').set(auth()).expect(404);
  });
});

describe('webhooks via l’application réelle', () => {
  it('/webhook/messages : la signature se calcule sur le corps BRUT exact', async () => {
    const { createHmac } = await import('node:crypto');
    const body = JSON.stringify({
      event: 'messages.upsert',
      instance: 'afribot-test',
      data: { key: { remoteJid: `${ALICE}@s.whatsapp.net`, fromMe: false, id: 'wamid-RAW' }, messageType: 'conversation', content: 'menu' },
    });
    const signature = createHmac('sha256', 'test-webhook-token').update(body).digest('hex');

    await request(app).post('/webhook/messages').set('Content-Type', 'application/json').set('x-evolution-signature', signature).send(body).expect(200);
    // Même contenu mais espaces ajoutés → la signature ne correspond plus
    await request(app)
      .post('/webhook/messages')
      .set('Content-Type', 'application/json')
      .set('x-evolution-signature', signature)
      .send(JSON.stringify(JSON.parse(body), null, 2))
      .expect(401);
  });

  it('/webhook/payment : JSON invalide → 400, jamais de plantage ni d’erreur 500', async () => {
    const res = await request(app).post('/webhook/payment').set('Content-Type', 'application/json').send('{oups').expect(400);
    expect(res.body).toEqual({ error: 'Requête invalide' });
  });
});

describe('gestion d’erreurs globale', () => {
  it('panne de base sur une route sans try/catch → 500 propre (express-async-errors), requête non pendante', async () => {
    const original = fakeDb.prisma.merchantConfig;
    fakeDb.prisma.merchantConfig = {
      ...(original as object),
      upsert: async (): Promise<never> => {
        throw new Error('connexion postgres://user:secret@db refusée');
      },
    };
    try {
      const res = await request(app).put('/api/config').set(auth()).send({ businessName: 'Ma boutique' }).expect(500);
      expect(res.body).toEqual({ error: 'Erreur interne du serveur' });
      expect(JSON.stringify(res.body)).not.toContain('secret');
    } finally {
      fakeDb.prisma.merchantConfig = original;
    }
  });
});

describe('limitation de débit (/api : 100 requêtes par minute et par IP)', () => {
  it('au-delà du plafond → 429, avec les en-têtes standard', async () => {
    let limited: request.Response | undefined;
    for (let i = 0; i < 130 && !limited; i++) {
      const res = await request(app).get('/api/catalog');
      if (res.status === 429) limited = res;
    }
    expect(limited).toBeDefined();
    expect(limited?.headers['ratelimit-limit'] ?? limited?.headers['ratelimit']).toBeDefined();
  });
});
