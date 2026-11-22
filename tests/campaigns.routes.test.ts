/**
 * Tests — API REST campagnes (service mocké, pas de PostgreSQL requis).
 * Couvre : auth JWT (401), validation zod (400), création, liste, qualité,
 * lancement (202 / 404 / 409), pause (404), stats (404).
 */
import 'express-async-errors';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { config } from '../src/config/env';

import * as campaignService from '../src/modules/campaigns/campaign.service';
import { campaignsRouter } from '../src/routes/api/campaigns.routes';

jest.mock('../src/modules/campaigns/campaign.service', () => ({
  defaultMerchantId: jest.fn(() => 'merchant-1'),
  listCampaigns: jest.fn(),
  getQualitySnapshot: jest.fn(),
  createCampaign: jest.fn(),
  claimCampaignForSending: jest.fn(),
  runCampaignBatch: jest.fn(),
  pauseCampaign: jest.fn(),
  getCampaignStats: jest.fn(),
}));

const svc = campaignService as jest.Mocked<typeof campaignService>;

const app = express();
app.use(express.json());
app.use('/api/campaigns', campaignsRouter);

const TOKEN = jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, config.server.jwtSecret, {
  algorithm: 'HS256',
  expiresIn: '1h',
});
const AUTH = { Authorization: `Bearer ${TOKEN}` };

const sampleCampaign = {
  id: 'camp-1',
  merchantId: 'merchant-1',
  name: 'Promo Tabaski',
  type: 'BROADCAST',
  status: 'DRAFT',
  templateKey: 'welcome',
  templateParams: '{}',
  metaTemplateName: null,
  metaTemplateLanguage: 'fr',
  targetSegment: 'ACTIVE_30',
  totalTargeted: 12,
};

const validBody = {
  name: 'Promo Tabaski',
  type: 'BROADCAST',
  templateKey: 'welcome',
  targetSegment: 'ACTIVE_30',
};

/** Laisse s'exécuter le `setImmediate` de lancement du lot d'envoi. */
async function flushImmediate(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  jest.clearAllMocks();
  svc.defaultMerchantId.mockReturnValue('merchant-1');
});

describe('Sécurité — /api/campaigns exige le JWT dashboard', () => {
  const endpoints: [string, string][] = [
    ['get', '/api/campaigns'],
    ['get', '/api/campaigns/quality'],
    ['post', '/api/campaigns'],
    ['post', '/api/campaigns/camp-1/send'],
    ['post', '/api/campaigns/camp-1/pause'],
    ['get', '/api/campaigns/camp-1/stats'],
  ];

  it.each(endpoints)('%s %s sans token → 401, aucun appel service', async (method, url) => {
    const agent = request(app) as unknown as Record<string, (u: string) => request.Test>;
    const res = await agent[method](url).send(validBody).expect(401);
    expect(res.body.success).toBe(false);
    for (const fn of [
      svc.listCampaigns,
      svc.getQualitySnapshot,
      svc.createCampaign,
      svc.claimCampaignForSending,
      svc.runCampaignBatch,
      svc.pauseCampaign,
      svc.getCampaignStats,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('refuse un schéma d\'autorisation autre que Bearer', async () => {
    await request(app).get('/api/campaigns').set('Authorization', `Basic ${TOKEN}`).expect(401);
    expect(svc.listCampaigns).not.toHaveBeenCalled();
  });

  it('refuse un token signé avec un autre secret', async () => {
    const forged = jwt.sign({ merchantId: 'admin' }, 'autre-secret-completement-different-123', {
      algorithm: 'HS256',
    });
    await request(app).get('/api/campaigns').set('Authorization', `Bearer ${forged}`).expect(401);
    expect(svc.listCampaigns).not.toHaveBeenCalled();
  });

  it('refuse un token expiré', async () => {
    const expired = jwt.sign({ merchantId: 'admin' }, config.server.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: -10,
    });
    await request(app).get('/api/campaigns').set('Authorization', `Bearer ${expired}`).expect(401);
    expect(svc.listCampaigns).not.toHaveBeenCalled();
  });

  it('refuse un token sans merchantId', async () => {
    const noMerchant = jwt.sign({ email: 'x@y.z' }, config.server.jwtSecret, { algorithm: 'HS256' });
    await request(app).get('/api/campaigns').set('Authorization', `Bearer ${noMerchant}`).expect(401);
    expect(svc.listCampaigns).not.toHaveBeenCalled();
  });

  it('refuse un token illisible', async () => {
    await request(app).post('/api/campaigns/camp-1/send').set('Authorization', 'Bearer pas.un.jwt').expect(401);
    expect(svc.claimCampaignForSending).not.toHaveBeenCalled();
  });
});

describe('GET /api/campaigns', () => {
  it('retourne l\'historique des campagnes du commerçant par défaut', async () => {
    svc.listCampaigns.mockResolvedValue([{ ...sampleCampaign, readRate: 0, replyRate: 0, roiPerSent: 0 }] as never);
    const res = await request(app).get('/api/campaigns').set(AUTH).expect(200);
    expect(res.body.campaigns).toHaveLength(1);
    expect(res.body.campaigns[0].id).toBe('camp-1');
    expect(svc.listCampaigns).toHaveBeenCalledWith('merchant-1');
  });

  it('retourne une liste vide', async () => {
    svc.listCampaigns.mockResolvedValue([]);
    const res = await request(app).get('/api/campaigns').set(AUTH).expect(200);
    expect(res.body).toEqual({ campaigns: [] });
  });

  it('500 si le service échoue (rejet propagé par express-async-errors, pas de requête pendante)', async () => {
    svc.listCampaigns.mockRejectedValue(new Error('db down'));
    await request(app).get('/api/campaigns').set(AUTH).expect(500);
  });
});

describe('GET /api/campaigns/quality', () => {
  it('retourne le score qualité (route déclarée avant /:id, non masquée)', async () => {
    svc.getQualitySnapshot.mockResolvedValue({ rating: 'GREEN', tier: 'TIER_1' } as never);
    const res = await request(app).get('/api/campaigns/quality').set(AUTH).expect(200);
    expect(res.body).toEqual({ rating: 'GREEN', tier: 'TIER_1' });
    expect(svc.getQualitySnapshot).toHaveBeenCalledWith('merchant-1');
    expect(svc.getCampaignStats).not.toHaveBeenCalled();
  });
});

describe('POST /api/campaigns — création', () => {
  it('201 : crée la campagne (DRAFT) pour le commerçant par défaut', async () => {
    svc.createCampaign.mockResolvedValue({ ok: true, campaign: sampleCampaign as never });
    const res = await request(app).post('/api/campaigns').set(AUTH).send(validBody).expect(201);
    expect(res.body.success).toBe(true);
    expect(res.body.campaign.id).toBe('camp-1');
    expect(svc.createCampaign).toHaveBeenCalledWith('merchant-1', validBody);
  });

  it('transmet template Meta, langue et date planifiée (coercée en Date)', async () => {
    svc.createCampaign.mockResolvedValue({ ok: true, campaign: sampleCampaign as never });
    await request(app)
      .post('/api/campaigns')
      .set(AUTH)
      .send({
        ...validBody,
        type: 'REACTIVATION',
        targetSegment: 'DORMANT',
        templateParams: '{"nom":"Awa"}',
        metaTemplateName: 'promo_tabaski_2026',
        metaTemplateLanguage: 'fr',
        scheduledAt: '2026-12-01T09:00:00.000Z',
      })
      .expect(201);
    const dto = svc.createCampaign.mock.calls[0]?.[1];
    expect(dto?.metaTemplateName).toBe('promo_tabaski_2026');
    expect(dto?.metaTemplateLanguage).toBe('fr');
    expect(dto?.targetSegment).toBe('DORMANT');
    expect(dto?.scheduledAt).toBeInstanceOf(Date);
    expect((dto?.scheduledAt as Date).toISOString()).toBe('2026-12-01T09:00:00.000Z');
  });

  it.each(['ALL', 'ACTIVE_30', 'ACTIVE_90', 'DORMANT', 'NEW'])('accepte le segment %s', async (segment) => {
    svc.createCampaign.mockResolvedValue({ ok: true, campaign: sampleCampaign as never });
    await request(app)
      .post('/api/campaigns')
      .set(AUTH)
      .send({ ...validBody, targetSegment: segment })
      .expect(201);
  });

  it.each(['CTWA', 'BROADCAST', 'REACTIVATION'])('accepte le type %s', async (type) => {
    svc.createCampaign.mockResolvedValue({ ok: true, campaign: sampleCampaign as never });
    await request(app)
      .post('/api/campaigns')
      .set(AUTH)
      .send({ ...validBody, type })
      .expect(201);
  });

  it('400 si le service refuse (template inconnu / DORMANT sans template Meta)', async () => {
    svc.createCampaign.mockResolvedValue({
      ok: false,
      error: 'Le segment DORMANT (> 90 jours) est hors fenêtre de 24 h',
    });
    const res = await request(app)
      .post('/api/campaigns')
      .set(AUTH)
      .send({ ...validBody, targetSegment: 'DORMANT' })
      .expect(400);
    expect(res.body.error).toContain('DORMANT');
    expect(res.body.campaign).toBeUndefined();
  });

  const invalidBodies: [string, Record<string, unknown>][] = [
    ['corps vide', {}],
    ['name manquant', { type: 'BROADCAST', templateKey: 'welcome', targetSegment: 'ALL' }],
    ['name vide', { ...validBody, name: '' }],
    ['name > 120 caractères', { ...validBody, name: 'x'.repeat(121) }],
    ['type inconnu', { ...validBody, type: 'SPAM' }],
    ['segment inconnu', { ...validBody, targetSegment: 'EVERYONE' }],
    ['segment manquant', { name: 'x', type: 'BROADCAST', templateKey: 'welcome' }],
    ['templateKey vide', { ...validBody, templateKey: '' }],
    ['templateKey manquant', { name: 'x', type: 'BROADCAST', targetSegment: 'ALL' }],
    ['templateParams > 2000', { ...validBody, templateParams: 'x'.repeat(2001) }],
    ['metaTemplateName en majuscules', { ...validBody, metaTemplateName: 'Promo_Tabaski' }],
    ['metaTemplateName avec espace', { ...validBody, metaTemplateName: 'promo tabaski' }],
    ['metaTemplateName vide', { ...validBody, metaTemplateName: '' }],
    ['metaTemplateLanguage invalide', { ...validBody, metaTemplateLanguage: 'francais' }],
    ['metaTemplateLanguage casse invalide', { ...validBody, metaTemplateLanguage: 'fr_fr' }],
    ['scheduledAt non date', { ...validBody, scheduledAt: 'demain matin' }],
  ];

  it.each(invalidBodies)('400 zod : %s (service non appelé)', async (_label, body) => {
    const res = await request(app).post('/api/campaigns').set(AUTH).send(body).expect(400);
    expect(res.body.error).toBe('Requête invalide');
    expect(res.body.details).toBeDefined();
    expect(svc.createCampaign).not.toHaveBeenCalled();
  });

  it('accepte un code langue régional (en_US)', async () => {
    svc.createCampaign.mockResolvedValue({ ok: true, campaign: sampleCampaign as never });
    await request(app)
      .post('/api/campaigns')
      .set(AUTH)
      .send({ ...validBody, metaTemplateLanguage: 'en_US' })
      .expect(201);
  });
});

describe('POST /api/campaigns/:id/send — lancement / reprise', () => {
  it('202 : prise en charge atomique puis lot d\'envoi asynchrone', async () => {
    svc.claimCampaignForSending.mockResolvedValue({ ok: true, campaign: sampleCampaign as never });
    svc.runCampaignBatch.mockResolvedValue({
      sent: 0,
      blocked: 0,
      skipped: 0,
      paused: false,
      completed: true,
    } as never);

    const res = await request(app).post('/api/campaigns/camp-1/send').set(AUTH).expect(202);
    expect(res.body).toEqual({ success: true, message: 'Envoi en cours', campaignId: 'camp-1' });
    expect(svc.claimCampaignForSending).toHaveBeenCalledWith('camp-1');

    await flushImmediate();
    expect(svc.runCampaignBatch).toHaveBeenCalledTimes(1);
    expect(svc.runCampaignBatch).toHaveBeenCalledWith(sampleCampaign);
  });

  it('404 : campagne introuvable, aucun envoi', async () => {
    svc.claimCampaignForSending.mockResolvedValue({ ok: false, status: 404, error: 'Campagne introuvable' });
    const res = await request(app).post('/api/campaigns/nope/send').set(AUTH).expect(404);
    expect(res.body.error).toBe('Campagne introuvable');
    await flushImmediate();
    expect(svc.runCampaignBatch).not.toHaveBeenCalled();
  });

  it('409 : campagne déjà envoyée / en cours (double clic), aucun second envoi', async () => {
    svc.claimCampaignForSending.mockResolvedValue({
      ok: false,
      status: 409,
      error: 'Envoi déjà en cours pour cette campagne',
    });
    const res = await request(app).post('/api/campaigns/camp-1/send').set(AUTH).expect(409);
    expect(res.body.error).toContain('déjà en cours');
    await flushImmediate();
    expect(svc.runCampaignBatch).not.toHaveBeenCalled();
  });

  it('409 : statut non envoyable (COMPLETED)', async () => {
    svc.claimCampaignForSending.mockResolvedValue({
      ok: false,
      status: 409,
      error: 'Campagne non envoyable (statut: COMPLETED)',
    });
    const res = await request(app).post('/api/campaigns/camp-1/send').set(AUTH).expect(409);
    expect(res.body.error).toContain('COMPLETED');
    expect(svc.runCampaignBatch).not.toHaveBeenCalled();
  });

  it('un échec du lot asynchrone est journalisé sans casser le processus ni la réponse 202', async () => {
    svc.claimCampaignForSending.mockResolvedValue({ ok: true, campaign: sampleCampaign as never });
    svc.runCampaignBatch.mockRejectedValue(new Error('evolution api down'));
    await request(app).post('/api/campaigns/camp-1/send').set(AUTH).expect(202);
    await flushImmediate();
    expect(svc.runCampaignBatch).toHaveBeenCalledTimes(1);
  });

  it('500 si la prise en charge échoue (ciblage en erreur), aucun lot lancé', async () => {
    svc.claimCampaignForSending.mockRejectedValue(new Error('ciblage KO'));
    await request(app).post('/api/campaigns/camp-1/send').set(AUTH).expect(500);
    await flushImmediate();
    expect(svc.runCampaignBatch).not.toHaveBeenCalled();
  });
});

describe('POST /api/campaigns/:id/pause', () => {
  it('200 : met la campagne en pause manuelle', async () => {
    svc.pauseCampaign.mockResolvedValue({ ...sampleCampaign, status: 'PAUSED' } as never);
    const res = await request(app).post('/api/campaigns/camp-1/pause').set(AUTH).expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.campaign.status).toBe('PAUSED');
    expect(svc.pauseCampaign).toHaveBeenCalledWith('camp-1', 'pause manuelle (dashboard)');
  });

  it('404 : campagne introuvable', async () => {
    svc.pauseCampaign.mockResolvedValue(null);
    const res = await request(app).post('/api/campaigns/nope/pause').set(AUTH).expect(404);
    expect(res.body.error).toBe('Campagne introuvable');
  });
});

describe('GET /api/campaigns/:id/stats', () => {
  it('200 : métriques détaillées', async () => {
    const stats = { campaign: sampleCampaign, contacts: [{ status: 'SENT', count: 5 }] };
    svc.getCampaignStats.mockResolvedValue(stats as never);
    const res = await request(app).get('/api/campaigns/camp-1/stats').set(AUTH).expect(200);
    expect(res.body.contacts).toEqual([{ status: 'SENT', count: 5 }]);
    expect(res.body.campaign.id).toBe('camp-1');
    expect(svc.getCampaignStats).toHaveBeenCalledWith('camp-1');
  });

  it('404 : campagne introuvable', async () => {
    svc.getCampaignStats.mockResolvedValue(null);
    const res = await request(app).get('/api/campaigns/nope/stats').set(AUTH).expect(404);
    expect(res.body.error).toBe('Campagne introuvable');
  });
});
