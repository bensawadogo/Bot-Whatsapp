/**
 * Tests — API REST catalogue en lecture (GET /api/catalog, GET /api/catalog/:id).
 *
 * NOTE SÉCURITÉ : ces deux routes sont volontairement publiques (aucun
 * authMiddleware dans catalog.routes.ts) : elles ne servent que les produits
 * ACTIFS déjà visibles des clients sur WhatsApp. Les tests verrouillent donc
 * (1) la liste blanche de champs exposés, (2) la validation de pagination,
 * (3) l'absence de verbes d'écriture sur ce routeur — toute écriture est dans
 * catalog.admin.routes.ts, protégé par JWT (voir tests/catalog.admin.routes.test.ts).
 */
import express from 'express';
import request from 'supertest';

import * as catalogService from '../src/modules/catalog/catalog.service';
import type { Product } from '../src/modules/catalog/catalog.types';
import { catalogRouter } from '../src/routes/api/catalog.routes';

jest.mock('../src/config/database', () => ({ prisma: {} }));

jest.mock('../src/modules/catalog/catalog.service', () => ({
  listProductsPaginated: jest.fn(),
  getProductById: jest.fn(),
}));

const svc = catalogService as jest.Mocked<typeof catalogService>;

const app = express();
app.use(express.json());
app.use('/api', catalogRouter);

const sampleProduct: Product = {
  id: 'prod-1',
  name: 'Riz 5kg',
  description: 'Riz parfumé',
  price: 3500,
  stock: 12,
  category: 'Alimentation',
  imageUrl: 'https://img.example.com/riz.jpg',
  isActive: true,
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GET /api/catalog', () => {
  it('retourne la liste paginée, prix entier + prix formaté FCFA', async () => {
    svc.listProductsPaginated.mockResolvedValue({
      products: [sampleProduct],
      total: 41,
      page: 2,
      limit: 20,
      totalPages: 3,
    });

    const res = await request(app).get('/api/catalog?page=2&limit=20').expect(200);

    expect(res.body.products).toHaveLength(1);
    expect(res.body.products[0].price).toBe(3500);
    expect(Number.isInteger(res.body.products[0].price)).toBe(true);
    expect(res.body.products[0].priceFormatted).toBe('3 500 FCFA');
    expect(res.body.pagination).toEqual({ page: 2, limit: 20, total: 41, totalPages: 3 });
    expect(svc.listProductsPaginated).toHaveBeenCalledWith({ page: 2, limit: 20, query: undefined });
  });

  it('valeurs par défaut : page 1, limit 20', async () => {
    svc.listProductsPaginated.mockResolvedValue({ products: [], total: 0, page: 1, limit: 20, totalPages: 0 });
    await request(app).get('/api/catalog').expect(200);
    expect(svc.listProductsPaginated).toHaveBeenCalledWith({ page: 1, limit: 20, query: undefined });
  });

  it('propage la recherche ?q=', async () => {
    svc.listProductsPaginated.mockResolvedValue({ products: [], total: 0, page: 1, limit: 20, totalPages: 0 });
    await request(app).get('/api/catalog?q=riz').expect(200);
    expect(svc.listProductsPaginated).toHaveBeenCalledWith({ page: 1, limit: 20, query: 'riz' });
  });

  it('ignore un ?q= non textuel (q[]=a) au lieu de planter', async () => {
    svc.listProductsPaginated.mockResolvedValue({ products: [], total: 0, page: 1, limit: 20, totalPages: 0 });
    await request(app).get('/api/catalog?q[]=a&q[]=b').expect(200);
    expect(svc.listProductsPaginated).toHaveBeenCalledWith(expect.objectContaining({ query: undefined }));
  });

  it('imageUrl vide → null', async () => {
    svc.listProductsPaginated.mockResolvedValue({
      products: [{ ...sampleProduct, imageUrl: '' }],
      total: 1,
      page: 1,
      limit: 20,
      totalPages: 1,
    });
    const res = await request(app).get('/api/catalog').expect(200);
    expect(res.body.products[0].imageUrl).toBeNull();
  });

  it('n\'expose QUE les champs de la liste blanche (aucun champ interne)', async () => {
    const withInternals = { ...sampleProduct, costPrice: 1200, supplierPhone: '221770000000' } as Product;
    svc.listProductsPaginated.mockResolvedValue({ products: [withInternals], total: 1, page: 1, limit: 20, totalPages: 1 });

    const res = await request(app).get('/api/catalog').expect(200);

    expect(Object.keys(res.body.products[0]).sort()).toEqual(
      ['category', 'description', 'id', 'imageUrl', 'isActive', 'name', 'price', 'priceFormatted', 'stock'].sort(),
    );
    expect(JSON.stringify(res.body)).not.toContain('costPrice');
    expect(JSON.stringify(res.body)).not.toContain('supplierPhone');
  });

  it.each([
    ['page=0', 'page=0'],
    ['page négative', 'page=-1'],
    ['page non numérique', 'page=abc'],
    ['page > 1000', 'page=1001'],
    ['limit=0', 'limit=0'],
    ['limit > 100', 'limit=101'],
    ['limit non numérique', 'limit=beaucoup'],
  ])('pagination invalide (%s) → 400, service non appelé', async (_label, qs) => {
    const res = await request(app).get(`/api/catalog?${qs}`).expect(400);
    expect(res.body.error).toMatch(/Paramètres invalides/);
    expect(svc.listProductsPaginated).not.toHaveBeenCalled();
  });

  it('500 générique si le service échoue', async () => {
    svc.listProductsPaginated.mockRejectedValue(new Error('relation "Product" does not exist'));
    const res = await request(app).get('/api/catalog').expect(500);
    expect(res.body).toEqual({ error: 'Erreur interne' });
  });
});

describe('GET /api/catalog/:id', () => {
  it('retourne le détail du produit', async () => {
    svc.getProductById.mockResolvedValue(sampleProduct);
    const res = await request(app).get('/api/catalog/prod-1').expect(200);
    expect(res.body.product.id).toBe('prod-1');
    expect(res.body.product.priceFormatted).toBe('3 500 FCFA');
    expect(svc.getProductById).toHaveBeenCalledWith('prod-1');
  });

  it('404 si produit introuvable (ou inactif : le service ne renvoie que les actifs)', async () => {
    svc.getProductById.mockResolvedValue(null);
    const res = await request(app).get('/api/catalog/nope').expect(404);
    expect(res.body.error).toMatch(/introuvable/);
  });

  it('500 générique si le service échoue', async () => {
    svc.getProductById.mockRejectedValue(new Error('timeout base'));
    const res = await request(app).get('/api/catalog/prod-1').expect(500);
    expect(res.body).toEqual({ error: 'Erreur interne' });
  });
});

describe('Aucune écriture publique sur ce routeur', () => {
  it.each(['post', 'put', 'patch', 'delete'] as const)('%s /api/catalog → 404 (verbe non exposé)', async method => {
    await request(app)[method]('/api/catalog').send({ name: 'Pirate', price: 1, stock: 1, category: 'x' }).expect(404);
    await request(app)[method]('/api/catalog/prod-1').send({ price: 1 }).expect(404);
    expect(svc.getProductById).not.toHaveBeenCalled();
  });
});
