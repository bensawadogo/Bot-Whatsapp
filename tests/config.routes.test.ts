/**
 * Tests — routes /api/config : les jetons ne repartent jamais en clair et un
 * masque renvoyé par le dashboard n'écrase pas le vrai jeton.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { config } from '../src/config/env';
import { configRouter } from '../src/routes/api/config.routes';
import { configService } from '../src/shared/config.service';

jest.mock('../src/shared/config.service', () => ({
  configService: { getConfig: jest.fn(), updateConfig: jest.fn(), getNotifyPhone: jest.fn() },
}));
jest.mock('../src/shared/sender', () => ({ messageSender: { sendText: jest.fn() } }));
jest.mock('../src/modules/delivery/delivery.service', () => ({}));

const svc = configService as jest.Mocked<typeof configService>;

const app = express();
app.use(express.json());
app.use('/api/config', configRouter);

const AUTH = {
  Authorization: `Bearer ${jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, config.server.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })}`,
};

const REAL_META_TOKEN = 'EAAGm0PX4ZCpsBAREALTOKEN1234';
const REAL_PAWAPAY_TOKEN = 'pawapay-secret-token-9876';

function fakeConfig(overrides: Record<string, unknown> = {}) {
  return {
    merchantId: 'admin',
    businessName: 'Boutique Test',
    waAccessToken: REAL_META_TOKEN,
    pawaPayToken: REAL_PAWAPAY_TOKEN,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GET /api/config', () => {
  it('exige un token (401)', async () => {
    await request(app).get('/api/config').expect(401);
    expect(svc.getConfig).not.toHaveBeenCalled();
  });

  it('masque waAccessToken et pawaPayToken dans la réponse', async () => {
    svc.getConfig.mockResolvedValue(fakeConfig() as never);

    const res = await request(app).get('/api/config').set(AUTH).expect(200);

    expect(res.body.config.waAccessToken).toBe('••••1234');
    expect(res.body.config.pawaPayToken).toBe('••••9876');
    expect(res.body.config.businessName).toBe('Boutique Test');
    // Le jeton complet n'apparaît nulle part dans la réponse brute
    expect(res.text).not.toContain(REAL_META_TOKEN);
    expect(res.text).not.toContain(REAL_PAWAPAY_TOKEN);
  });

  it('renvoie null (pas un masque) quand aucun jeton n’est configuré', async () => {
    svc.getConfig.mockResolvedValue(fakeConfig({ waAccessToken: null, pawaPayToken: null }) as never);

    const res = await request(app).get('/api/config').set(AUTH).expect(200);

    expect(res.body.config.waAccessToken).toBeNull();
    expect(res.body.config.pawaPayToken).toBeNull();
  });
});

describe('PUT /api/config', () => {
  it('N’écrase PAS le jeton quand le dashboard renvoie le masque tel quel', async () => {
    svc.updateConfig.mockResolvedValue(fakeConfig({ businessName: 'Nouveau nom' }) as never);

    await request(app)
      .put('/api/config')
      .set(AUTH)
      .send({ businessName: 'Nouveau nom', waAccessToken: '••••1234', pawaPayToken: '••••9876' })
      .expect(200);

    const update = svc.updateConfig.mock.calls[0][0] as Record<string, unknown>;
    expect(update.businessName).toBe('Nouveau nom');
    expect('waAccessToken' in update).toBe(false);
    expect('pawaPayToken' in update).toBe(false);
  });

  it('enregistre un NOUVEAU jeton saisi et le masque dans la réponse', async () => {
    const newToken = 'EAAnouveauJetonValide5555';
    svc.updateConfig.mockResolvedValue(fakeConfig({ waAccessToken: newToken }) as never);

    const res = await request(app).put('/api/config').set(AUTH).send({ waAccessToken: newToken }).expect(200);

    expect(svc.updateConfig.mock.calls[0][0]).toMatchObject({ waAccessToken: newToken });
    expect(res.body.config.waAccessToken).toBe('••••5555');
    expect(res.text).not.toContain(newToken);
  });

  it('refuse un logoUrl non https ou interne (anti-SSRF)', async () => {
    await request(app).put('/api/config').set(AUTH).send({ logoUrl: 'http://img.example.com/logo.png' }).expect(400);
    await request(app).put('/api/config').set(AUTH).send({ logoUrl: 'https://169.254.169.254/x' }).expect(400);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it('accepte un logoUrl https public', async () => {
    svc.updateConfig.mockResolvedValue(fakeConfig() as never);
    await request(app)
      .put('/api/config')
      .set(AUTH)
      .send({ logoUrl: 'https://img.example.com/logo.png' })
      .expect(200);
  });
});
