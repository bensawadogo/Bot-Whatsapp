/**
 * Tests — POST /api/compliance/check (diagnostic conformité Meta).
 * Les contrôles métier (opt-in, fenêtre 24 h) sont mockés : on vérifie ici
 * l'authentification, la validation zod et la logique d'agrégation `canSend`.
 * Le contrôle de contenu (`checkMessageCompliance`) reste RÉEL.
 */
import 'express-async-errors';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { config } from '../src/config/env';
import * as meta from '../src/shared/meta.compliance';
import { complianceRouter } from '../src/routes/api/compliance.routes';

jest.mock('../src/config/database', () => ({ prisma: {} }));
jest.mock('../src/config/redis', () => ({ redis: { get: jest.fn(), set: jest.fn(), del: jest.fn(), on: jest.fn() } }));

jest.mock('../src/shared/meta.compliance', () => {
  const actual = jest.requireActual<typeof import('../src/shared/meta.compliance')>('../src/shared/meta.compliance');
  return {
    ...actual,
    enforceOptIn: jest.fn(),
    checkWindowCompliance: jest.fn(),
  };
});

const optInMock = meta.enforceOptIn as jest.Mock;
const windowMock = meta.checkWindowCompliance as jest.Mock;

const app = express();
app.use(express.json());
app.use('/api/compliance', complianceRouter);

const token = (secret = config.server.jwtSecret, expiresIn: jwt.SignOptions['expiresIn'] = '1h'): string =>
  jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, secret, { algorithm: 'HS256', expiresIn });
const AUTH = { Authorization: `Bearer ${token()}` };

const IN_WINDOW = { status: 'IN_WINDOW', remainingMs: 3_600_000, lastInboundAt: new Date('2026-11-21T10:00:00Z') };
const OUT_WINDOW = { status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: null };

beforeEach(() => {
  jest.clearAllMocks();
  optInMock.mockResolvedValue(true);
  windowMock.mockResolvedValue(IN_WINDOW);
});

describe('Sécurité — /api/compliance/check exige le JWT dashboard', () => {
  const body = { phone: '221771234567', message: 'Bonjour, votre commande est prête.' };

  it('sans token → 401, aucun contrôle exécuté', async () => {
    await request(app).post('/api/compliance/check').send(body).expect(401);
    expect(optInMock).not.toHaveBeenCalled();
    expect(windowMock).not.toHaveBeenCalled();
  });

  it('token signé par une autre clé → 401', async () => {
    const forged = token('une-autre-cle-secrete-de-32-caracteres!!');
    await request(app).post('/api/compliance/check').set({ Authorization: `Bearer ${forged}` }).send(body).expect(401);
    expect(optInMock).not.toHaveBeenCalled();
  });

  it('token expiré → 401', async () => {
    await request(app)
      .post('/api/compliance/check')
      .set({ Authorization: `Bearer ${token(config.server.jwtSecret, -10)}` })
      .send(body)
      .expect(401);
    expect(optInMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/compliance/check — validation', () => {
  it.each([
    ['phone absent', { message: 'Bonjour' }],
    ['phone trop court', { phone: '123', message: 'Bonjour' }],
    ['message absent', { phone: '221771234567' }],
    ['message vide', { phone: '221771234567', message: '' }],
    ['message > 4096 caractères', { phone: '221771234567', message: 'a'.repeat(4097) }],
    ['phone non textuel', { phone: 221771234567, message: 'Bonjour' }],
  ])('%s → 400', async (_label, body) => {
    const res = await request(app).post('/api/compliance/check').set(AUTH).send(body).expect(400);
    expect(res.body.error).toBe('Requête invalide');
    expect(optInMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/compliance/check — diagnostic', () => {
  it('message de service conforme, opt-in OK, dans la fenêtre → canSend=true', async () => {
    const res = await request(app)
      .post('/api/compliance/check')
      .set(AUTH)
      .send({ phone: '+221 77 123 45 67', message: 'Votre commande #AB12CD34 est prête.' })
      .expect(200);

    expect(res.body.canSend).toBe(true);
    expect(res.body.phone).toBe('221771234567'); // normalisé (sans « + » ni espaces)
    expect(res.body.content.valid).toBe(true);
    expect(res.body.optIn).toBe(true);
    expect(res.body.window.status).toBe('IN_WINDOW');
  });

  it('hors fenêtre 24 h (message de service) → canSend=false', async () => {
    windowMock.mockResolvedValue(OUT_WINDOW);
    const res = await request(app)
      .post('/api/compliance/check')
      .set(AUTH)
      .send({ phone: '221771234567', message: 'Votre commande est prête.' })
      .expect(200);
    expect(res.body.canSend).toBe(false);
    expect(res.body.window.status).toBe('OUT_WINDOW');
  });

  it('sans opt-in (message de service) → canSend=false', async () => {
    optInMock.mockResolvedValue(false);
    const res = await request(app)
      .post('/api/compliance/check')
      .set(AUTH)
      .send({ phone: '221771234567', message: 'Votre commande est prête.' })
      .expect(200);
    expect(res.body.canSend).toBe(false);
    expect(res.body.optIn).toBe(false);
  });

  it('template approuvé : autorisé même hors fenêtre et sans opt-in (règle Meta)', async () => {
    optInMock.mockResolvedValue(false);
    windowMock.mockResolvedValue(OUT_WINDOW);
    const res = await request(app)
      .post('/api/compliance/check')
      .set(AUTH)
      .send({ phone: '221771234567', message: 'Votre commande est prête.', type: 'template' })
      .expect(200);
    expect(res.body.canSend).toBe(true);
  });

  it('contenu non conforme (promo en message de service) → canSend=false avec motif', async () => {
    const res = await request(app)
      .post('/api/compliance/check')
      .set(AUTH)
      .send({ phone: '221771234567', message: 'PROMO : -50% sur tout, achetez maintenant !' })
      .expect(200);
    expect(res.body.content.valid).toBe(false);
    expect(typeof res.body.content.reason).toBe('string');
    expect(res.body.canSend).toBe(false);
  });

  it('contenu non conforme + template : le contenu bloque quand même s\'il est invalide structurellement', async () => {
    const res = await request(app)
      .post('/api/compliance/check')
      .set(AUTH)
      .send({ phone: '221771234567', message: 'a'.repeat(1100), type: 'template' })
      .expect(200);
    expect(res.body.content.valid).toBe(false);
    expect(res.body.canSend).toBe(false);
  });

  it('type par défaut = service', async () => {
    windowMock.mockResolvedValue(OUT_WINDOW);
    const res = await request(app)
      .post('/api/compliance/check')
      .set(AUTH)
      .send({ phone: '221771234567', message: 'Bonjour' })
      .expect(200);
    expect(res.body.canSend).toBe(false); // non template → la fenêtre s'applique
  });

  it('opt-in / fenêtre interrogés avec le numéro fourni', async () => {
    await request(app).post('/api/compliance/check').set(AUTH).send({ phone: '221771234567', message: 'Bonjour' }).expect(200);
    expect(optInMock).toHaveBeenCalledWith('221771234567');
    expect(windowMock).toHaveBeenCalledWith('221771234567');
  });
});
