/**
 * Tests — POST/PUT /api/catalog : validation de imageUrl (https public uniquement).
 * La validation a lieu AVANT tout appel au service : un imageUrl interne
 * ferait télécharger une ressource du réseau interne par Evolution API / Meta.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { config } from '../src/config/env';
import { catalogAdminRouter } from '../src/routes/api/catalog.admin.routes';
import * as catalogService from '../src/modules/catalog/catalog.service';

jest.mock('../src/modules/catalog/catalog.service', () => ({
  createProduct: jest.fn(),
  updateProduct: jest.fn(),
}));

const svc = catalogService as jest.Mocked<typeof catalogService>;

const app = express();
app.use(express.json());
app.use('/api', catalogAdminRouter);

const AUTH = {
  Authorization: `Bearer ${jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, config.server.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })}`,
};

const VALID_PRODUCT = { name: 'Riz 5kg', price: 3500, stock: 10, category: 'Alimentation' };

beforeEach(() => {
  jest.clearAllMocks();
});

describe('POST /api/catalog — imageUrl', () => {
  it.each([
    ['http non chiffré', 'http://img.example.com/riz.jpg'],
    ['loopback', 'https://127.0.0.1/riz.jpg'],
    ['métadonnées cloud', 'https://169.254.169.254/latest/meta-data/'],
    ['hôte Docker interne', 'https://afribot_evolution/riz.jpg'],
    ['schéma file', 'file:///etc/passwd'],
  ])('refuse %s (400, service non appelé)', async (_label, imageUrl) => {
    const res = await request(app).post('/api/catalog').set(AUTH).send({ ...VALID_PRODUCT, imageUrl }).expect(400);

    expect(res.body.success).toBe(false);
    expect(svc.createProduct).not.toHaveBeenCalled();
  });

  it('accepte une URL https publique', async () => {
    svc.createProduct.mockResolvedValue({
      id: 'p1',
      name: 'Riz 5kg',
      description: '',
      price: 3500,
      stock: 10,
      category: 'Alimentation',
      imageUrl: 'https://img.example.com/riz.jpg',
    } as never);

    await request(app)
      .post('/api/catalog')
      .set(AUTH)
      .send({ ...VALID_PRODUCT, imageUrl: 'https://img.example.com/riz.jpg' })
      .expect(201);
    expect(svc.createProduct).toHaveBeenCalledTimes(1);
  });

  it('accepte une chaîne vide (produit sans photo)', async () => {
    svc.createProduct.mockResolvedValue({ id: 'p1', name: 'Riz 5kg', price: 3500, stock: 10, imageUrl: '' } as never);

    await request(app).post('/api/catalog').set(AUTH).send({ ...VALID_PRODUCT, imageUrl: '' }).expect(201);
  });
});

describe('PUT /api/catalog/:id — imageUrl', () => {
  it('refuse une URL interne (400, service non appelé)', async () => {
    await request(app)
      .put('/api/catalog/p1')
      .set(AUTH)
      .send({ imageUrl: 'https://10.0.0.5/x.jpg' })
      .expect(400);

    expect(svc.updateProduct).not.toHaveBeenCalled();
  });
});
