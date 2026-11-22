/**
 * Routes d'écriture du catalogue (POST / PUT / PATCH stock / DELETE) :
 * authentification, validation stricte, 404, conflit de nom, erreurs sans fuite.
 * Complète catalog.admin.routes.test.ts (qui couvre `imageUrl`). Service mocké.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockSetStock = jest.fn();
const mockDeactivate = jest.fn();
const mockWarn = jest.fn();

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: (...a: unknown[]): void => mockWarn(...a), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/modules/catalog/catalog.service', () => ({
  createProduct: (...a: unknown[]): unknown => mockCreate(...a),
  updateProduct: (...a: unknown[]): unknown => mockUpdate(...a),
  setStock: (...a: unknown[]): unknown => mockSetStock(...a),
  deactivateProduct: (...a: unknown[]): unknown => mockDeactivate(...a),
}));

import { config } from '../src/config/env';
import { catalogAdminRouter } from '../src/routes/api/catalog.admin.routes';

const app = express();
app.use(express.json());
app.use('/api', catalogAdminRouter);

const AUTH = {
  Authorization: `Bearer ${jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, config.server.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })}`,
};

const PRODUCT = {
  id: 'p1',
  name: 'Riz 5kg',
  description: '',
  price: 3500,
  stock: 10,
  category: 'general',
  imageUrl: '',
  isActive: true,
};

beforeEach(() => {
  for (const fn of [mockCreate, mockUpdate, mockSetStock, mockDeactivate, mockWarn]) fn.mockReset();
});

describe('authentification', () => {
  it.each([
    ['post', '/api/catalog'],
    ['put', '/api/catalog/p1'],
    ['patch', '/api/catalog/p1/stock'],
    ['delete', '/api/catalog/p1'],
  ] as const)('%s %s sans token → 401, service jamais appelé', async (method, url) => {
    await request(app)[method](url).send({ name: 'x', price: 1, stock: 1 }).expect(401);
    for (const fn of [mockCreate, mockUpdate, mockSetStock, mockDeactivate]) expect(fn).not.toHaveBeenCalled();
  });
});

describe('POST /api/catalog', () => {
  it('crée (201), applique les défauts et NE transmet PAS merchantId', async () => {
    mockCreate.mockResolvedValue(PRODUCT);

    const res = await request(app)
      .post('/api/catalog')
      .set(AUTH)
      .send({ name: '  Riz 5kg  ', price: 3500, stock: 10, merchantId: 'autre-commerçant' })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(mockCreate).toHaveBeenCalledWith({
      name: 'Riz 5kg', // rogné
      description: '',
      price: 3500,
      stock: 10,
      category: 'general',
      imageUrl: undefined,
    });
  });

  it.each([
    ['nom vide', { name: '   ', price: 100, stock: 1 }],
    ['nom trop long', { name: 'x'.repeat(101), price: 100, stock: 1 }],
    ['prix décimal', { name: 'A', price: 99.5, stock: 1 }],
    ['prix nul', { name: 'A', price: 0, stock: 1 }],
    ['prix négatif', { name: 'A', price: -5, stock: 1 }],
    ['prix en chaîne', { name: 'A', price: '100', stock: 1 }],
    ['stock négatif', { name: 'A', price: 100, stock: -1 }],
    ['stock décimal', { name: 'A', price: 100, stock: 1.5 }],
    ['stock manquant', { name: 'A', price: 100 }],
    ['description > 2000', { name: 'A', price: 100, stock: 1, description: 'd'.repeat(2001) }],
  ])('%s → 400, aucun produit créé', async (_label, body) => {
    const res = await request(app).post('/api/catalog').set(AUTH).send(body).expect(400);
    expect(res.body.success).toBe(false);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('nom déjà existant (contrainte unique) → 409', async () => {
    mockCreate.mockRejectedValue(new Error('Unique constraint failed on the fields: (`name`)'));
    const res = await request(app).post('/api/catalog').set(AUTH).send({ name: 'Riz', price: 100, stock: 1 }).expect(409);
    expect(res.body.error).toContain('existe déjà');
  });

  it('autre erreur → 500 générique sans fuite', async () => {
    mockCreate.mockRejectedValue(new Error('connexion postgres://user:secret@db refusée'));
    const res = await request(app).post('/api/catalog').set(AUTH).send({ name: 'Riz', price: 100, stock: 1 }).expect(500);
    expect(res.body).toEqual({ success: false, error: 'Erreur interne' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('PUT /api/catalog/:id', () => {
  it('mise à jour partielle', async () => {
    mockUpdate.mockResolvedValue({ ...PRODUCT, price: 4000 });
    const res = await request(app).put('/api/catalog/p1').set(AUTH).send({ price: 4000 }).expect(200);
    expect(res.body.data.price).toBe(4000);
    expect(mockUpdate).toHaveBeenCalledWith('p1', { price: 4000 });
  });

  it('corps vide → 400 « Aucun champ »', async () => {
    const res = await request(app).put('/api/catalog/p1').set(AUTH).send({}).expect(400);
    expect(res.body.error).toContain('Aucun champ');
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('champs inconnus ignorés : un corps qui ne contient QUE des champs inconnus est vide → 400', async () => {
    await request(app).put('/api/catalog/p1').set(AUTH).send({ isActive: false, merchantId: 'x' }).expect(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('prix invalide → 400', async () => {
    await request(app).put('/api/catalog/p1').set(AUTH).send({ price: -1 }).expect(400);
  });

  it('produit introuvable → 404', async () => {
    mockUpdate.mockResolvedValue(null);
    await request(app).put('/api/catalog/inconnu').set(AUTH).send({ price: 100 }).expect(404);
  });

  it('erreur interne → 500 générique', async () => {
    mockUpdate.mockRejectedValue(new Error('boom'));
    const res = await request(app).put('/api/catalog/p1').set(AUTH).send({ price: 100 }).expect(500);
    expect(res.body.error).toBe('Erreur interne');
  });
});

describe('PATCH /api/catalog/:id/stock', () => {
  it('met à jour le stock', async () => {
    mockSetStock.mockResolvedValue({ ...PRODUCT, stock: 25 });
    const res = await request(app).patch('/api/catalog/p1/stock').set(AUTH).send({ stock: 25 }).expect(200);
    expect(res.body.data.stock).toBe(25);
    expect(mockSetStock).toHaveBeenCalledWith('p1', 25);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('stock 0 : accepté, avertissement « stock épuisé » journalisé', async () => {
    mockSetStock.mockResolvedValue({ ...PRODUCT, stock: 0 });
    await request(app).patch('/api/catalog/p1/stock').set(AUTH).send({ stock: 0 }).expect(200);
    expect(mockWarn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Stock épuisé');
  });

  it.each([{ stock: -1 }, { stock: 2.5 }, { stock: '5' }, {}])('corps %j → 400', async (body) => {
    await request(app).patch('/api/catalog/p1/stock').set(AUTH).send(body).expect(400);
    expect(mockSetStock).not.toHaveBeenCalled();
  });

  it('produit introuvable → 404 ; erreur → 500', async () => {
    mockSetStock.mockResolvedValueOnce(null);
    await request(app).patch('/api/catalog/x/stock').set(AUTH).send({ stock: 1 }).expect(404);
    mockSetStock.mockRejectedValueOnce(new Error('boom'));
    await request(app).patch('/api/catalog/x/stock').set(AUTH).send({ stock: 1 }).expect(500);
  });
});

describe('DELETE /api/catalog/:id', () => {
  it('désactive (soft delete) et le dit', async () => {
    mockDeactivate.mockResolvedValue({ ...PRODUCT, isActive: false });
    const res = await request(app).delete('/api/catalog/p1').set(AUTH).expect(200);
    expect(res.body).toEqual({ success: true, message: 'Produit désactivé' });
    expect(mockDeactivate).toHaveBeenCalledWith('p1');
  });

  it('introuvable → 404 ; erreur → 500', async () => {
    mockDeactivate.mockResolvedValueOnce(null);
    await request(app).delete('/api/catalog/x').set(AUTH).expect(404);
    mockDeactivate.mockRejectedValueOnce(new Error('boom'));
    await request(app).delete('/api/catalog/x').set(AUTH).expect(500);
  });
});
