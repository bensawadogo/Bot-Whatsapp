/**
 * Tests — API REST livraison (/api/delivery/*).
 * Module et service mockés (pas de PostgreSQL, pas d'envoi WhatsApp).
 * Toutes les routes sont protégées par le JWT dashboard (router.use global).
 */
import 'express-async-errors';
import express, { type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { config } from '../src/config/env';
import { deliveryModule } from '../src/modules/delivery/delivery.module';
import * as deliveryService from '../src/modules/delivery/delivery.service';
import { DeliveryStatus } from '../src/modules/delivery/delivery.types';
import { deliveryRouter } from '../src/routes/api/delivery.routes';

jest.mock('../src/config/database', () => ({ prisma: {} }));

jest.mock('../src/modules/delivery/delivery.module', () => ({
  deliveryModule: {
    assignDelivery: jest.fn(),
    updateStatusFromDashboard: jest.fn(),
  },
}));

jest.mock('../src/modules/delivery/delivery.service', () => ({
  listActiveDeliveries: jest.fn(),
  listLivreurs: jest.fn(),
}));

const mod = deliveryModule as jest.Mocked<typeof deliveryModule>;
const svc = deliveryService as jest.Mocked<typeof deliveryService>;

const app = express();
app.use(express.json());
app.use('/api/delivery', deliveryRouter);
// Même comportement que src/index.ts : une erreur non gérée → 500 générique.
app.use((_err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: 'Erreur interne' });
});

const token = (secret = config.server.jwtSecret, expiresIn: jwt.SignOptions['expiresIn'] = '1h'): string =>
  jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, secret, { algorithm: 'HS256', expiresIn });
const AUTH = { Authorization: `Bearer ${token()}` };

const sampleDelivery = { id: 'del-1', orderId: 'order-1', status: DeliveryStatus.ASSIGNED };

beforeEach(() => {
  jest.clearAllMocks();
});

const ENDPOINTS: ReadonlyArray<readonly ['get' | 'post' | 'patch', string]> = [
  ['post', '/api/delivery/assign'],
  ['get', '/api/delivery/active'],
  ['get', '/api/delivery/livreurs'],
  ['patch', '/api/delivery/del-1/status'],
];

describe('Sécurité — /api/delivery exige le JWT dashboard', () => {
  function expectNothingCalled(): void {
    expect(mod.assignDelivery).not.toHaveBeenCalled();
    expect(mod.updateStatusFromDashboard).not.toHaveBeenCalled();
    expect(svc.listActiveDeliveries).not.toHaveBeenCalled();
    expect(svc.listLivreurs).not.toHaveBeenCalled();
  }

  it.each(ENDPOINTS)('%s %s sans token → 401', async (method, url) => {
    await request(app)[method](url).send({}).expect(401);
    expectNothingCalled();
  });

  it.each(ENDPOINTS)('%s %s avec une autre clé de signature → 401', async (method, url) => {
    const forged = token('une-autre-cle-secrete-de-32-caracteres!!');
    await request(app)[method](url).set({ Authorization: `Bearer ${forged}` }).send({}).expect(401);
    expectNothingCalled();
  });

  it.each(ENDPOINTS)('%s %s avec un token expiré → 401', async (method, url) => {
    await request(app)[method](url).set({ Authorization: `Bearer ${token(config.server.jwtSecret, -10)}` }).send({}).expect(401);
    expectNothingCalled();
  });

  it('une requête valide AVEC token n\'est pas bloquée par le middleware', async () => {
    svc.listActiveDeliveries.mockResolvedValue([]);
    await request(app).get('/api/delivery/active').set(AUTH).expect(200);
  });
});

describe('POST /api/delivery/assign', () => {
  it('assigne un livreur : 201 + livraison', async () => {
    mod.assignDelivery.mockResolvedValue(sampleDelivery as never);

    const res = await request(app)
      .post('/api/delivery/assign')
      .set(AUTH)
      .send({ orderId: 'order-1', livreurId: 'liv-1', estimatedTime: '30', notes: 'Sonner 2 fois' })
      .expect(201);

    expect(res.body).toEqual({ success: true, delivery: sampleDelivery });
    expect(mod.assignDelivery).toHaveBeenCalledWith(
      'order-1',
      { livreurId: 'liv-1' },
      { estimatedTime: 30, notes: 'Sonner 2 fois' },
    );
  });

  it.each([
    ['orderId manquant', { livreurId: 'liv-1' }],
    ['livreurId manquant', { orderId: 'order-1' }],
    ['orderId vide', { orderId: '', livreurId: 'liv-1' }],
    ['estimatedTime négatif', { orderId: 'o', livreurId: 'l', estimatedTime: -5 }],
    ['estimatedTime décimal', { orderId: 'o', livreurId: 'l', estimatedTime: 12.5 }],
    ['estimatedTime nul', { orderId: 'o', livreurId: 'l', estimatedTime: 0 }],
    ['notes > 500 caractères', { orderId: 'o', livreurId: 'l', notes: 'x'.repeat(501) }],
  ])('validation zod : %s → 400, module non appelé', async (_label, body) => {
    const res = await request(app).post('/api/delivery/assign').set(AUTH).send(body).expect(400);
    expect(res.body.error).toBe('Requête invalide');
    expect(mod.assignDelivery).not.toHaveBeenCalled();
  });

  it('commande ou livreur introuvable → 404', async () => {
    mod.assignDelivery.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/delivery/assign')
      .set(AUTH)
      .send({ orderId: 'inconnue', livreurId: 'liv-1' })
      .expect(404);
    expect(res.body.error).toMatch(/introuvable/);
  });

  it('échec du module → 500 générique (la requête ne reste pas suspendue)', async () => {
    mod.assignDelivery.mockRejectedValue(new Error('prisma: connexion perdue'));
    const res = await request(app)
      .post('/api/delivery/assign')
      .set(AUTH)
      .send({ orderId: 'order-1', livreurId: 'liv-1' })
      .expect(500);
    expect(JSON.stringify(res.body)).not.toContain('prisma');
  });
});

describe('GET /api/delivery/active', () => {
  it('liste les livraisons en cours', async () => {
    svc.listActiveDeliveries.mockResolvedValue([{ id: 'del-1' }] as never);
    const res = await request(app).get('/api/delivery/active').set(AUTH).expect(200);
    expect(res.body).toEqual({ deliveries: [{ id: 'del-1' }] });
  });
});

describe('GET /api/delivery/livreurs', () => {
  it('liste les livreurs du commerçant unique (merchantId du tenant)', async () => {
    svc.listLivreurs.mockResolvedValue([{ id: 'liv-1', name: 'Moussa' }] as never);
    const res = await request(app).get('/api/delivery/livreurs').set(AUTH).expect(200);
    expect(res.body.livreurs).toEqual([{ id: 'liv-1', name: 'Moussa' }]);
    expect(svc.listLivreurs).toHaveBeenCalledWith(config.merchant.id);
  });
});

describe('PATCH /api/delivery/:id/status', () => {
  it.each(Object.values(DeliveryStatus))('accepte le statut %s', async status => {
    mod.updateStatusFromDashboard.mockResolvedValue({ ...sampleDelivery, status } as never);
    const res = await request(app).patch('/api/delivery/del-1/status').set(AUTH).send({ status }).expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.delivery.status).toBe(status);
    expect(mod.updateStatusFromDashboard).toHaveBeenCalledWith('del-1', status);
  });

  it.each([
    ['statut inconnu', { status: 'TELEPORTED' }],
    ['statut en minuscules', { status: 'delivered' }],
    ['statut absent', {}],
    ['statut numérique', { status: 3 }],
  ])('validation zod : %s → 400, module non appelé', async (_label, body) => {
    const res = await request(app).patch('/api/delivery/del-1/status').set(AUTH).send(body).expect(400);
    expect(res.body.error).toBe('Statut invalide');
    expect(mod.updateStatusFromDashboard).not.toHaveBeenCalled();
  });

  it('livraison introuvable → 404', async () => {
    mod.updateStatusFromDashboard.mockResolvedValue(null);
    const res = await request(app)
      .patch('/api/delivery/inconnue/status')
      .set(AUTH)
      .send({ status: DeliveryStatus.FAILED })
      .expect(404);
    expect(res.body.error).toMatch(/introuvable/);
  });

  it('échec du module → 500 générique', async () => {
    mod.updateStatusFromDashboard.mockRejectedValue(new Error('boom interne'));
    const res = await request(app)
      .patch('/api/delivery/del-1/status')
      .set(AUTH)
      .send({ status: DeliveryStatus.EN_ROUTE })
      .expect(500);
    expect(JSON.stringify(res.body)).not.toContain('boom');
  });
});
