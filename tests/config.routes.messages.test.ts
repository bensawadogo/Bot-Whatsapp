/**
 * Routes /api/config (suite) : validation du schéma, message d'accueil,
 * message de test, livreurs. Services mockés ; `express-async-errors` chargé
 * comme dans src/index.ts pour vérifier le 500 global.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('express-async-errors');

import express, { type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const mockGetConfig = jest.fn();
const mockUpdateConfig = jest.fn();
const mockGetNotifyPhone = jest.fn();
const mockGetBusinessName = jest.fn();
const mockSendText = jest.fn();
const mockCreateLivreur = jest.fn();
const mockDeactivateLivreur = jest.fn();

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/shared/config.service', () => ({
  configService: {
    getConfig: (...a: unknown[]): unknown => mockGetConfig(...a),
    updateConfig: (...a: unknown[]): unknown => mockUpdateConfig(...a),
    getNotifyPhone: (...a: unknown[]): unknown => mockGetNotifyPhone(...a),
    getBusinessName: (...a: unknown[]): unknown => mockGetBusinessName(...a),
  },
}));
jest.mock('../src/shared/sender', () => ({
  messageSender: { sendText: (...a: unknown[]): unknown => mockSendText(...a) },
}));
jest.mock('../src/modules/delivery/delivery.service', () => ({
  createLivreur: (...a: unknown[]): unknown => mockCreateLivreur(...a),
  deactivateLivreur: (...a: unknown[]): unknown => mockDeactivateLivreur(...a),
}));

import { config } from '../src/config/env';
import { configRouter } from '../src/routes/api/config.routes';

const app = express();
app.use(express.json());
app.use('/api/config', configRouter);
app.use((_err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: 'Erreur interne du serveur' });
});

const AUTH = {
  Authorization: `Bearer ${jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, config.server.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })}`,
};

const VIEW = { merchantId: 'admin', businessName: 'Boutique', waAccessToken: null, pawaPayToken: null };

beforeEach(() => {
  for (const fn of [mockGetConfig, mockUpdateConfig, mockGetNotifyPhone, mockGetBusinessName, mockSendText, mockCreateLivreur, mockDeactivateLivreur]) {
    fn.mockReset();
  }
  mockGetConfig.mockResolvedValue(VIEW);
  mockUpdateConfig.mockResolvedValue(VIEW);
  mockGetNotifyPhone.mockResolvedValue('221770000099');
  mockGetBusinessName.mockResolvedValue('Boutique');
  mockSendText.mockResolvedValue(undefined);
});

describe('PUT /api/config — validation du schéma', () => {
  it.each([
    ['openHour 24 (max 23)', { openHour: 24 }],
    ['closeHour 25 (max 24)', { closeHour: 25 }],
    ['openHour décimale', { openHour: 8.5 }],
    ['closedDays hors 0-6', { closedDays: [7] }],
    ['paymentMode inconnu', { paymentMode: 'BITCOIN' }],
    ['waveNumber non numérique', { waveNumber: 'abc' }],
    ['waveNumber trop court', { waveNumber: '1234567' }],
    ['merchantNotifPhone invalide', { merchantNotifPhone: '+22 pas un numéro' }],
    ['nom trop court', { businessName: 'A' }],
    ['message d’accueil > 500', { welcomeMessage: 'x'.repeat(501) }],
    ['deliveryFee négatif', { deliveryFee: -1 }],
    ['codEnabled non booléen', { codEnabled: 'oui' }],
  ])('%s → 400, rien enregistré', async (_label, body) => {
    const res = await request(app).put('/api/config').set(AUTH).send(body).expect(400);
    expect(res.body.error).toBe('Requête invalide');
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('valeurs valides acceptées (+ numéro avec « + », null pour effacer un numéro)', async () => {
    await request(app)
      .put('/api/config')
      .set(AUTH)
      .send({ openHour: 8, closeHour: 24, paymentMode: 'DIRECT', waveNumber: '+22670000000', orangeNumber: null })
      .expect(200);
    expect(mockUpdateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ openHour: 8, closeHour: 24, paymentMode: 'DIRECT', waveNumber: '+22670000000', orangeNumber: null }),
      'admin',
    );
  });

  it('champs inconnus (ex. merchantId, isConfigured) ne sont jamais transmis', async () => {
    await request(app).put('/api/config').set(AUTH).send({ businessName: 'Ma boutique', merchantId: 'pirate', isConfigured: false }).expect(200);
    const sent = mockUpdateConfig.mock.calls[0][0] as Record<string, unknown>;
    expect(sent).not.toHaveProperty('merchantId');
    expect(sent).not.toHaveProperty('isConfigured');
  });

  it('panne du service → 500 via le gestionnaire global (pas de requête pendante)', async () => {
    mockUpdateConfig.mockRejectedValue(new Error('db down'));
    const res = await request(app).put('/api/config').set(AUTH).send({ businessName: 'Ma boutique' }).expect(500);
    expect(res.body.error).toBe('Erreur interne du serveur');
  });
});

describe('PUT /api/config/welcome-message', () => {
  it('envoie un APERÇU au commerçant AVANT d’enregistrer', async () => {
    const order: string[] = [];
    mockSendText.mockImplementation(async () => void order.push('send'));
    mockUpdateConfig.mockImplementation(async () => {
      order.push('save');
      return VIEW;
    });

    await request(app).put('/api/config/welcome-message').set(AUTH).send({ message: 'Bienvenue chez nous !', language: 'fr' }).expect(200);

    expect(order).toEqual(['send', 'save']);
    expect(mockSendText).toHaveBeenCalledWith('221770000099', expect.stringContaining('Bienvenue chez nous !'));
    expect(mockUpdateConfig).toHaveBeenCalledWith({ welcomeMessage: 'Bienvenue chez nous !', defaultLanguage: 'fr' }, 'admin');
  });

  it('langue par défaut « fr »', async () => {
    await request(app).put('/api/config/welcome-message').set(AUTH).send({ message: 'Salut !' }).expect(200);
    expect(mockUpdateConfig).toHaveBeenCalledWith({ welcomeMessage: 'Salut !', defaultLanguage: 'fr' }, 'admin');
  });

  it.each([{ message: 'x' }, { message: 'x'.repeat(501) }, {}])('message invalide %j → 400', async (body) => {
    await request(app).put('/api/config/welcome-message').set(AUTH).send(body).expect(400);
    expect(mockSendText).not.toHaveBeenCalled();
  });

  it('aucun numéro de notification → 400, rien enregistré', async () => {
    mockGetNotifyPhone.mockResolvedValue(null);
    const res = await request(app).put('/api/config/welcome-message').set(AUTH).send({ message: 'Bienvenue !' }).expect(400);
    expect(res.body.error).toContain('numéro de notification');
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });
});

describe('POST /api/config/test-message', () => {
  it('message par défaut envoyé au numéro de notification', async () => {
    const res = await request(app).post('/api/config/test-message').set(AUTH).send({}).expect(200);
    expect(res.body).toMatchObject({ success: true, sentTo: '221770000099' });
    expect(mockSendText).toHaveBeenCalledWith('221770000099', expect.stringContaining('Connexion réussie'));
  });

  it('message personnalisé', async () => {
    await request(app).post('/api/config/test-message').set(AUTH).send({ message: 'Ping' }).expect(200);
    expect(mockSendText).toHaveBeenCalledWith('221770000099', 'Ping');
  });

  it('message trop long → repli sur le message par défaut (pas d’erreur)', async () => {
    await request(app).post('/api/config/test-message').set(AUTH).send({ message: 'x'.repeat(301) }).expect(200);
    expect(mockSendText).toHaveBeenCalledWith('221770000099', expect.stringContaining('Connexion réussie'));
  });

  it('aucun numéro → 400', async () => {
    mockGetNotifyPhone.mockResolvedValue(null);
    await request(app).post('/api/config/test-message').set(AUTH).send({}).expect(400);
    expect(mockSendText).not.toHaveBeenCalled();
  });
});

describe('livreurs', () => {
  it('POST crée le livreur (201) et lui envoie les mots-clés DISPO / INDISPO', async () => {
    mockCreateLivreur.mockResolvedValue({ id: 'l1', name: 'Moussa', phone: '221771111111' });

    const res = await request(app)
      .post('/api/config/livreur')
      .set(AUTH)
      .send({ name: 'Moussa', phone: '221771111111', zone: 'Médina' })
      .expect(201);

    expect(res.body.livreur).toMatchObject({ id: 'l1' });
    expect(mockCreateLivreur).toHaveBeenCalledWith({ merchantId: 'admin', name: 'Moussa', phone: '221771111111', zone: 'Médina' });
    const welcome = String(mockSendText.mock.calls[0][1]);
    expect(mockSendText.mock.calls[0][0]).toBe('221771111111');
    expect(welcome).toContain('DISPO');
    expect(welcome).toContain('Boutique');
  });

  it.each([
    ['nom trop court', { name: 'M', phone: '221771111111' }],
    ['numéro invalide', { name: 'Moussa', phone: 'abc' }],
    ['numéro manquant', { name: 'Moussa' }],
  ])('%s → 400, rien créé', async (_label, body) => {
    await request(app).post('/api/config/livreur').set(AUTH).send(body).expect(400);
    expect(mockCreateLivreur).not.toHaveBeenCalled();
  });

  it('numéro déjà enregistré → 409', async () => {
    mockCreateLivreur.mockRejectedValue(new Error('Unique constraint failed'));
    const res = await request(app).post('/api/config/livreur').set(AUTH).send({ name: 'Moussa', phone: '221771111111' }).expect(409);
    expect(res.body.error).toContain('déjà enregistré');
    expect(mockSendText).not.toHaveBeenCalled();
  });

  it('DELETE désactive (soft delete) ; inconnu → 404', async () => {
    mockDeactivateLivreur.mockResolvedValueOnce({ id: 'l1', isActive: false });
    await request(app).delete('/api/config/livreur/l1').set(AUTH).expect(200);
    expect(mockDeactivateLivreur).toHaveBeenCalledWith('l1');

    mockDeactivateLivreur.mockResolvedValueOnce(null);
    await request(app).delete('/api/config/livreur/zz').set(AUTH).expect(404);
  });
});
