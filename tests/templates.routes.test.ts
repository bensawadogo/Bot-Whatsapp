/**
 * Routes /api/templates — soumission des templates à l'API Meta Graph.
 * axios et configService sont mockés (aucun appel réseau).
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const mockPost = jest.fn();
const mockGetConfig = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: (...a: unknown[]): unknown => mockPost(...a),
    isAxiosError: (e: unknown): boolean => Boolean((e as { isAxiosError?: boolean }).isAxiosError),
  },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/shared/config.service', () => ({
  configService: { getConfig: (...a: unknown[]): unknown => mockGetConfig(...a) },
}));

import { config } from '../src/config/env';
import { templatesRouter } from '../src/routes/api/templates.routes';
import { TEMPLATES } from '../src/shared/templates';

const app = express();
app.use(express.json());
app.use('/api/templates', templatesRouter);

const AUTH = {
  Authorization: `Bearer ${jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test' }, config.server.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })}`,
};

const meta = config.meta as { phoneNumberId?: string | undefined; accessToken?: string | undefined };
const TEMPLATE_COUNT = Object.keys(TEMPLATES).length;

beforeEach(() => {
  mockPost.mockReset().mockResolvedValue({ data: {} });
  mockGetConfig.mockReset().mockResolvedValue({ waAccessToken: 'TOKEN-DB', waPhoneNumberId: '1234567890' });
  meta.phoneNumberId = undefined;
  meta.accessToken = undefined;
});

describe('authentification', () => {
  it('GET et POST sans token → 401, aucun appel à Meta', async () => {
    await request(app).get('/api/templates').expect(401);
    await request(app).post('/api/templates/submit').expect(401);
    expect(mockPost).not.toHaveBeenCalled();
  });
});

describe('GET /api/templates', () => {
  it('liste les templates locaux (aperçu avant soumission)', async () => {
    const res = await request(app).get('/api/templates').set(AUTH).expect(200);
    expect(res.body.templates).toHaveLength(TEMPLATE_COUNT);
    expect(res.body.templates.map((t: { name: string }) => t.name)).toContain('order_confirmation_afribot');
  });
});

describe('POST /api/templates/submit', () => {
  it('soumet chaque template avec le jeton de la base, vers le bon numéro', async () => {
    const res = await request(app).post('/api/templates/submit').set(AUTH).expect(200);

    expect(res.body).toMatchObject({ success: true, submitted: TEMPLATE_COUNT });
    expect(mockPost).toHaveBeenCalledTimes(TEMPLATE_COUNT);
    const [url, body, options] = mockPost.mock.calls[0] as [string, { name: string; category: string }, { headers: Record<string, string> }];
    expect(url).toContain('/1234567890/message_templates');
    expect(options.headers.Authorization).toBe('Bearer TOKEN-DB');
    expect(body.category).toBe('UTILITY');
  });

  it('repli sur META_ACCESS_TOKEN / META_PHONE_NUMBER_ID du .env', async () => {
    mockGetConfig.mockResolvedValue({ waAccessToken: null, waPhoneNumberId: null });
    meta.accessToken = 'TOKEN-ENV';
    meta.phoneNumberId = '999888777';

    await request(app).post('/api/templates/submit').set(AUTH).expect(200);

    const [url, , options] = mockPost.mock.calls[0] as [string, unknown, { headers: Record<string, string> }];
    expect(url).toContain('/999888777/message_templates');
    expect(options.headers.Authorization).toBe('Bearer TOKEN-ENV');
  });

  it('identifiants Meta absents → 207, aucun appel réseau, message d’aide', async () => {
    mockGetConfig.mockResolvedValue({ waAccessToken: null, waPhoneNumberId: null });

    const res = await request(app).post('/api/templates/submit').set(AUTH).expect(207);

    expect(res.body.success).toBe(false);
    expect(res.body.submitted).toBe(0);
    expect(res.body.results[0].detail).toContain('onboarding');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('échec partiel (erreur Meta sur un template) → 207, les autres sont quand même soumis', async () => {
    mockPost
      .mockResolvedValueOnce({ data: {} })
      .mockRejectedValueOnce({
        isAxiosError: true,
        message: 'Request failed',
        response: { status: 400, data: { error: { message: 'Template name already exists' } } },
      })
      .mockResolvedValueOnce({ data: {} });

    const res = await request(app).post('/api/templates/submit').set(AUTH).expect(207);

    expect(res.body).toMatchObject({ success: false, submitted: TEMPLATE_COUNT - 1 });
    const failed = res.body.results.find((r: { ok: boolean }) => !r.ok);
    expect(failed.detail).toContain('400');
    expect(failed.detail).toContain('already exists');
  });

  it('erreur réseau sans réponse : détail renseigné, pas d’exception', async () => {
    mockPost.mockRejectedValue(new Error('ECONNRESET'));

    const res = await request(app).post('/api/templates/submit').set(AUTH).expect(207);

    expect(res.body.results.every((r: { ok: boolean; detail: string }) => !r.ok && r.detail.includes('ECONNRESET'))).toBe(true);
  });

  it('le jeton d’accès n’apparaît JAMAIS dans la réponse', async () => {
    const res = await request(app).post('/api/templates/submit').set(AUTH).expect(200);
    expect(JSON.stringify(res.body)).not.toContain('TOKEN-DB');
  });
});
