/**
 * Routes /api/n8n/* — clé machine obligatoire sur CHAQUE route, validation des
 * paramètres, formes de réponse, erreurs sans fuite. Les modules
 * d'automatisation sont mockés (leur logique est testée à part).
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const KEY = 'cle-n8n-de-test-0123456789abcdef0123456789';

jest.mock('../src/config/env', () => {
  const actual = jest.requireActual('../src/config/env');
  return {
    ...actual,
    config: { ...actual.config, n8n: { ...actual.config.n8n, inboundApiKey: KEY, lowStockThreshold: 5 } },
  };
});
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const reports = {
  buildDailyReport: jest.fn(),
  buildWeeklyReport: jest.fn(),
  buildLowStockReport: jest.fn(),
  sendLowStockAlert: jest.fn(),
  sendToMerchant: jest.fn(),
};
const followup = { listAbandonedOrders: jest.fn(), followUpOrder: jest.fn() };
const broadcast = { getBroadcastAudience: jest.fn(), listDueCampaigns: jest.fn(), launchDueCampaign: jest.fn() };

jest.mock('../src/modules/automations/automation.reports', () => reports);
jest.mock('../src/modules/automations/automation.followup', () => ({
  ...followup,
  MIN_FOLLOWUP_HOURS: 24,
  DEFAULT_FOLLOWUP_MAX_AGE_DAYS: 7,
}));
jest.mock('../src/modules/automations/automation.broadcast', () => broadcast);

import { config } from '../src/config/env';
import { n8nRouter } from '../src/routes/api/n8n.routes';

const app = express();
app.use(express.json());
app.use('/api/n8n', n8nRouter);
app.use((_req, res) => {
  res.status(404).json({ error: 'Route introuvable' });
});

const AUTH = { 'X-AfriBot-Api-Key': KEY };
const ALL_MOCKS = [...Object.values(reports), ...Object.values(followup), ...Object.values(broadcast)];

const ROUTES: Array<['get' | 'post', string]> = [
  ['get', '/api/n8n/reports/daily'],
  ['post', '/api/n8n/reports/daily/send'],
  ['get', '/api/n8n/reports/weekly'],
  ['post', '/api/n8n/reports/weekly/send'],
  ['get', '/api/n8n/stock/low'],
  ['post', '/api/n8n/stock/low/alert'],
  ['get', '/api/n8n/orders/abandoned'],
  ['post', '/api/n8n/orders/ord-1/follow-up'],
  ['get', '/api/n8n/broadcast/audience'],
  ['get', '/api/n8n/campaigns/due'],
  ['post', '/api/n8n/campaigns/cmp-1/launch'],
];

beforeEach(() => {
  for (const fn of ALL_MOCKS) fn.mockReset();
});

describe('authentification (toutes les routes)', () => {
  it.each(ROUTES)('%s %s sans clé → 401, aucun service appelé', async (method, path) => {
    await request(app)[method](path).expect(401);
    for (const fn of ALL_MOCKS) expect(fn).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s avec une mauvaise clé → 401', async (method, path) => {
    await request(app)[method](path).set('X-AfriBot-Api-Key', `${KEY}-faux`).expect(401);
    for (const fn of ALL_MOCKS) expect(fn).not.toHaveBeenCalled();
  });

  it('un JWT valide du dashboard n’ouvre PAS /api/n8n (clé machine dédiée)', async () => {
    const token = jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, config.server.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: '1h',
    });
    await request(app).get('/api/n8n/reports/daily').set('Authorization', `Bearer ${token}`).expect(401);
    expect(reports.buildDailyReport).not.toHaveBeenCalled();
  });

  it('une URL inconnue sous /api/n8n reste un 404 (pas d’auth globale qui masquerait l’erreur)', async () => {
    await request(app).get('/api/n8n/nexiste-pas').set(AUTH).expect(404);
  });
});

describe('rapports', () => {
  it('GET /reports/daily → { success, data } du service', async () => {
    reports.buildDailyReport.mockResolvedValue({ date: '2026-12-15', ordersCount: 2, text: 'x' });
    const res = await request(app).get('/api/n8n/reports/daily').set(AUTH).expect(200);
    expect(res.body).toEqual({ success: true, data: { date: '2026-12-15', ordersCount: 2, text: 'x' } });
    expect(reports.buildDailyReport).toHaveBeenCalledWith(expect.any(Date));
    expect(reports.sendToMerchant).not.toHaveBeenCalled();
  });

  it('POST /reports/daily/send → envoie le texte au commerçant et renvoie le statut', async () => {
    reports.buildDailyReport.mockResolvedValue({ ordersCount: 2, text: 'Rapport' });
    reports.sendToMerchant.mockResolvedValue('envoye');
    const res = await request(app).post('/api/n8n/reports/daily/send').set(AUTH).expect(200);
    expect(reports.sendToMerchant).toHaveBeenCalledWith('Rapport');
    expect(res.body).toEqual({
      success: true,
      data: { ordersCount: 2, text: 'Rapport', sent: true, status: 'envoye' },
    });
  });

  it('POST /reports/weekly/send bloqué par un garde-fou → 200 sent:false', async () => {
    reports.buildWeeklyReport.mockResolvedValue({ revenue: 0, text: 'Semaine' });
    reports.sendToMerchant.mockResolvedValue('bloque');
    const res = await request(app).post('/api/n8n/reports/weekly/send').set(AUTH).expect(200);
    expect(res.body.data).toMatchObject({ sent: false, status: 'bloque' });
  });

  it('aucun numéro commerçant configuré → 503 explicite', async () => {
    reports.buildDailyReport.mockResolvedValue({ text: 'x' });
    reports.sendToMerchant.mockResolvedValue('aucun_numero');
    const res = await request(app).post('/api/n8n/reports/daily/send').set(AUTH).expect(503);
    expect(res.body.error).toContain('MERCHANT_PHONE');
  });

  it('échec réseau de l’envoi → 502 sans détail technique', async () => {
    reports.buildWeeklyReport.mockResolvedValue({ text: 'x' });
    reports.sendToMerchant.mockRejectedValue(new Error('ECONNREFUSED evolution:8080'));
    const res = await request(app).post('/api/n8n/reports/weekly/send').set(AUTH).expect(502);
    expect(res.body).toEqual({ success: false, error: 'Envoi WhatsApp impossible' });
  });

  it('erreur de lecture → 500 sans détail technique', async () => {
    reports.buildWeeklyReport.mockRejectedValue(new Error('relation "orders" does not exist'));
    const res = await request(app).get('/api/n8n/reports/weekly').set(AUTH).expect(500);
    expect(JSON.stringify(res.body)).not.toContain('orders');
  });
});

describe('stock bas — seuil configurable', () => {
  it('seuil par défaut = LOW_STOCK_THRESHOLD (5)', async () => {
    reports.buildLowStockReport.mockResolvedValue({ threshold: 5, count: 0, products: [], text: '' });
    await request(app).get('/api/n8n/stock/low').set(AUTH).expect(200);
    expect(reports.buildLowStockReport).toHaveBeenCalledWith(5);
  });

  it('?threshold=12 est transmis au service', async () => {
    reports.sendLowStockAlert.mockResolvedValue({ sent: true, reason: 'envoye', count: 1 });
    const res = await request(app).post('/api/n8n/stock/low/alert?threshold=12').set(AUTH).expect(200);
    expect(reports.sendLowStockAlert).toHaveBeenCalledWith(12);
    expect(res.body.data).toEqual({ sent: true, reason: 'envoye', count: 1 });
  });

  it.each(['-1', '1001', 'abc', '2.5'])('?threshold=%s → 400', async (value) => {
    await request(app).get(`/api/n8n/stock/low?threshold=${value}`).set(AUTH).expect(400);
    expect(reports.buildLowStockReport).not.toHaveBeenCalled();
  });

  it('alerte sans numéro commerçant → 503', async () => {
    reports.sendLowStockAlert.mockResolvedValue({ sent: false, reason: 'aucun_numero' });
    await request(app).post('/api/n8n/stock/low/alert').set(AUTH).expect(503);
  });
});

describe('commandes abandonnées', () => {
  it('GET /orders/abandoned : défauts 24 h / 7 jours / 50', async () => {
    followup.listAbandonedOrders.mockResolvedValue([{ orderId: 'o1', ref: 'o1' }]);
    const res = await request(app).get('/api/n8n/orders/abandoned').set(AUTH).expect(200);
    expect(followup.listAbandonedOrders).toHaveBeenCalledWith({ olderThanHours: 24, maxAgeDays: 7, limit: 50 });
    expect(res.body).toEqual({ success: true, data: [{ orderId: 'o1', ref: 'o1' }] });
  });

  it('olderThanHours < 24 refusé (la relance n’arrive jamais avant 24 h) → 400', async () => {
    await request(app).get('/api/n8n/orders/abandoned?olderThanHours=2').set(AUTH).expect(400);
    expect(followup.listAbandonedOrders).not.toHaveBeenCalled();
  });

  it('POST /orders/:id/follow-up → résultat du service', async () => {
    followup.followUpOrder.mockResolvedValue({ orderId: 'ord-1', sent: true, status: 'envoyee', channel: 'service' });
    const res = await request(app).post('/api/n8n/orders/ord-1/follow-up').set(AUTH).expect(200);
    expect(followup.followUpOrder).toHaveBeenCalledWith('ord-1', { olderThanHours: 24, maxAgeDays: 7 });
    expect(res.body.data).toEqual({ orderId: 'ord-1', sent: true, status: 'envoyee', channel: 'service' });
  });

  it('commande inconnue → 404', async () => {
    followup.followUpOrder.mockResolvedValue(null);
    await request(app).post('/api/n8n/orders/inconnue/follow-up').set(AUTH).expect(404);
  });

  it('identifiant exotique → 400 (jamais transmis au service)', async () => {
    await request(app).post('/api/n8n/orders/a%27%3B%20drop/follow-up').set(AUTH).expect(400);
    expect(followup.followUpOrder).not.toHaveBeenCalled();
  });

  it('échec réseau de la relance → 502', async () => {
    followup.followUpOrder.mockRejectedValue(new Error('timeout'));
    await request(app).post('/api/n8n/orders/ord-1/follow-up').set(AUTH).expect(502);
  });
});

describe('broadcast', () => {
  it('GET /broadcast/audience : défauts segment ALL, hors fenêtre comprise', async () => {
    broadcast.getBroadcastAudience.mockResolvedValue({ segment: 'ALL', windowOnly: false, count: 3 });
    const res = await request(app).get('/api/n8n/broadcast/audience').set(AUTH).expect(200);
    expect(broadcast.getBroadcastAudience).toHaveBeenCalledWith('ALL', false);
    expect(res.body.data).toEqual({ segment: 'ALL', windowOnly: false, count: 3 });
  });

  it('?segment=ACTIVE_30&windowOnly=true est transmis', async () => {
    broadcast.getBroadcastAudience.mockResolvedValue({ segment: 'ACTIVE_30', windowOnly: true, count: 1 });
    await request(app).get('/api/n8n/broadcast/audience?segment=ACTIVE_30&windowOnly=true').set(AUTH).expect(200);
    expect(broadcast.getBroadcastAudience).toHaveBeenCalledWith('ACTIVE_30', true);
  });

  it('segment inconnu → 400', async () => {
    await request(app).get('/api/n8n/broadcast/audience?segment=ACHETES').set(AUTH).expect(400);
    expect(broadcast.getBroadcastAudience).not.toHaveBeenCalled();
  });

  it('GET /campaigns/due → liste du service', async () => {
    broadcast.listDueCampaigns.mockResolvedValue([{ id: 'cmp-1' }]);
    const res = await request(app).get('/api/n8n/campaigns/due').set(AUTH).expect(200);
    expect(res.body).toEqual({ success: true, data: [{ id: 'cmp-1' }] });
  });

  it('POST /campaigns/:id/launch → 202', async () => {
    broadcast.launchDueCampaign.mockResolvedValue({ ok: true, campaignId: 'cmp-1' });
    const res = await request(app).post('/api/n8n/campaigns/cmp-1/launch').set(AUTH).expect(202);
    expect(broadcast.launchDueCampaign).toHaveBeenCalledWith('cmp-1', expect.any(Date));
    expect(res.body).toEqual({ success: true, data: { campaignId: 'cmp-1', status: 'ACTIVE' } });
  });

  it.each([404, 409] as const)('refus du service (%s) → même code HTTP', async (status) => {
    broadcast.launchDueCampaign.mockResolvedValue({ ok: false, status, error: 'refus' });
    const res = await request(app).post('/api/n8n/campaigns/cmp-1/launch').set(AUTH).expect(status);
    expect(res.body).toEqual({ success: false, error: 'refus' });
  });
});
