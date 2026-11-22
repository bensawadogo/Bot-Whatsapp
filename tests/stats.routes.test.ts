/**
 * Routes /api/stats/* — protégées JWT, validation des paramètres, erreurs sans fuite.
 * StatsService est mocké (aucune base).
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const mockStats = {
  getDailyStats: jest.fn(),
  getWeeklyRevenue: jest.fn(),
  getTopProducts: jest.fn(),
  getConversionStats: jest.fn(),
  getLowStockProducts: jest.fn(),
};

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/modules/dashboard/stats.service', () => ({
  StatsService: jest.fn().mockImplementation(() => mockStats),
}));

import { config } from '../src/config/env';
import { statsRouter } from '../src/routes/api/stats.routes';

const app = express();
app.use('/api/stats', statsRouter);

const token = jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, config.server.jwtSecret, {
  algorithm: 'HS256',
  expiresIn: '1h',
});
const AUTH = { Authorization: `Bearer ${token}` };

beforeEach(() => {
  for (const fn of Object.values(mockStats)) fn.mockReset();
});

const ROUTES = ['/today', '/weekly', '/top-products', '/conversion', '/low-stock'];

describe('authentification', () => {
  it.each(ROUTES)('GET /api/stats%s sans token → 401, le service n’est jamais appelé', async (route) => {
    await request(app).get(`/api/stats${route}`).expect(401);
    for (const fn of Object.values(mockStats)) expect(fn).not.toHaveBeenCalled();
  });

  it('token signé avec un autre secret → 401', async () => {
    const forged = jwt.sign({ merchantId: 'admin', email: 'x@y.z' }, 'un-autre-secret-de-32-caracteres-minimum', {
      algorithm: 'HS256',
    });
    await request(app).get('/api/stats/today').set('Authorization', `Bearer ${forged}`).expect(401);
  });
});

describe('réponses', () => {
  it('today : renvoie les stats du jour', async () => {
    mockStats.getDailyStats.mockResolvedValue({ orders: 3, revenue: 15000 });
    const res = await request(app).get('/api/stats/today').set(AUTH).expect(200);
    expect(res.body).toEqual({ success: true, data: { orders: 3, revenue: 15000 } });
    expect(mockStats.getDailyStats).toHaveBeenCalledWith(expect.any(Date));
  });

  it('weekly et conversion : renvoient les données du service', async () => {
    mockStats.getWeeklyRevenue.mockResolvedValue([{ day: '2026-11-22', revenue: 1 }]);
    mockStats.getConversionStats.mockResolvedValue({ sessions: 10, orders: 4, paid: 2 });

    const weekly = await request(app).get('/api/stats/weekly').set(AUTH).expect(200);
    const conversion = await request(app).get('/api/stats/conversion').set(AUTH).expect(200);

    expect(weekly.body.data).toEqual([{ day: '2026-11-22', revenue: 1 }]);
    expect(conversion.body.data).toEqual({ sessions: 10, orders: 4, paid: 2 });
  });
});

describe('top-products ?limit', () => {
  it('défaut 5', async () => {
    mockStats.getTopProducts.mockResolvedValue([]);
    await request(app).get('/api/stats/top-products').set(AUTH).expect(200);
    expect(mockStats.getTopProducts).toHaveBeenCalledWith(5);
  });

  it.each([['1', 1], ['50', 50], ['7.9', 7]])('limit=%s accepté (→ %i)', async (raw, expected) => {
    mockStats.getTopProducts.mockResolvedValue([]);
    await request(app).get('/api/stats/top-products').query({ limit: raw }).set(AUTH).expect(200);
    expect(mockStats.getTopProducts).toHaveBeenCalledWith(expected);
  });

  it.each(['0', '51', '-3', 'abc', 'NaN', 'Infinity'])('limit=%s refusé (400), service non appelé', async (raw) => {
    const res = await request(app).get('/api/stats/top-products').query({ limit: raw }).set(AUTH).expect(400);
    expect(res.body.success).toBe(false);
    expect(mockStats.getTopProducts).not.toHaveBeenCalled();
  });
});

describe('low-stock ?threshold', () => {
  it('défaut 5 ; 0 et 1000 acceptés', async () => {
    mockStats.getLowStockProducts.mockResolvedValue([]);
    await request(app).get('/api/stats/low-stock').set(AUTH).expect(200);
    await request(app).get('/api/stats/low-stock').query({ threshold: '0' }).set(AUTH).expect(200);
    await request(app).get('/api/stats/low-stock').query({ threshold: '1000' }).set(AUTH).expect(200);
    expect(mockStats.getLowStockProducts.mock.calls.map((c) => c[0])).toEqual([5, 0, 1000]);
  });

  it.each(['-1', '1001', 'beaucoup'])('threshold=%s refusé (400)', async (raw) => {
    await request(app).get('/api/stats/low-stock').query({ threshold: raw }).set(AUTH).expect(400);
    expect(mockStats.getLowStockProducts).not.toHaveBeenCalled();
  });
});

describe('erreurs internes', () => {
  it.each([
    ['/today', 'getDailyStats'],
    ['/weekly', 'getWeeklyRevenue'],
    ['/top-products', 'getTopProducts'],
    ['/conversion', 'getConversionStats'],
    ['/low-stock', 'getLowStockProducts'],
  ] as const)('%s : panne du service → 500 générique, aucun détail technique', async (route, method) => {
    mockStats[method].mockRejectedValue(new Error('connexion postgres://user:secret@db:5432 refusée'));

    const res = await request(app).get(`/api/stats${route}`).set(AUTH).expect(500);

    expect(res.body).toEqual({ success: false, error: 'Erreur interne' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});
