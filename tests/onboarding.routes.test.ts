/**
 * Tests — routes /api/onboarding (onboarding commerçant LETTRÉ — chemin A).
 *
 * Couvre : authentification JWT (401 sans / mauvais / expiré / mauvais algo),
 * validation zod du corps de POST /meta, test de connexion Meta (axios mocké),
 * sauvegarde des identifiants (uniquement ceux validés, sans fuite du jeton),
 * et POST /test-connection. Aucun appel réseau, Prisma ou Redis réel.
 */
import 'express-async-errors'; // comme src/index.ts : une promesse rejetée → 500, jamais un blocage
import express, { type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import axios from 'axios';

import { config } from '../src/config/env';
import { onboardingRouter } from '../src/routes/api/onboarding.routes';
import { configService } from '../src/shared/config.service';
import { messageSender } from '../src/shared/sender';

jest.mock('axios');
jest.mock('../src/shared/config.service', () => ({
  configService: { updateConfig: jest.fn(), getNotifyPhone: jest.fn() },
}));
jest.mock('../src/shared/sender', () => ({ messageSender: { sendText: jest.fn() } }));
jest.mock('../src/shared/tenant', () => ({ SINGLE_TENANT_MERCHANT_ID: 'admin' }));

const svc = configService as jest.Mocked<typeof configService>;
const sender = messageSender as jest.Mocked<typeof messageSender>;
const axiosGet = axios.get as jest.MockedFn<typeof axios.get>;

const app = express();
app.use(express.json());
app.use('/api/onboarding', onboardingRouter);
// Gestionnaire d'erreurs minimal (équivalent de celui de src/index.ts)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  // Erreurs de body-parser (JSON invalide) : 4xx portée par l'erreur ; sinon 500
  const status = (err as { status?: number }).status;
  res.status(typeof status === 'number' && status >= 400 && status < 500 ? status : 500).json({ error: 'Erreur' });
});

function signToken(overrides: Record<string, unknown> = {}, secret: string = config.server.jwtSecret): string {
  return jwt.sign({ merchantId: 'admin', email: 'admin@afribot.test', ...overrides }, secret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  });
}
const AUTH = { Authorization: `Bearer ${signToken()}` };

const VALID_BODY = {
  phoneNumberId: '1098765432101',
  accessToken: 'EAAGm0PX4ZCpsBA-meta-token-valide-0123456789',
};

beforeEach(() => {
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Authentification : TOUTES les routes d'onboarding exigent un JWT valide
// ---------------------------------------------------------------------------

describe('authentification JWT', () => {
  const ROUTES: Array<['post', string, Record<string, unknown>]> = [
    ['post', '/api/onboarding/meta', VALID_BODY],
    ['post', '/api/onboarding/test-connection', {}],
  ];

  it.each(ROUTES)('%s %s sans token → 401, aucun effet de bord', async (_m, path, body) => {
    const res = await request(app).post(path).send(body).expect(401);

    expect(res.body.success).toBe(false);
    expect(axiosGet).not.toHaveBeenCalled();
    expect(svc.updateConfig).not.toHaveBeenCalled();
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s avec schéma Authorization non-Bearer → 401', async (_m, path, body) => {
    await request(app).post(path).set('Authorization', `Basic ${signToken()}`).send(body).expect(401);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s avec jeton malformé → 401', async (_m, path, body) => {
    await request(app).post(path).set('Authorization', 'Bearer pas.un.jwt').send(body).expect(401);
    await request(app).post(path).set('Authorization', 'Bearer ').send(body).expect(401);
    expect(svc.updateConfig).not.toHaveBeenCalled();
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s avec jeton signé par un AUTRE secret → 401', async (_m, path, body) => {
    const forged = signToken({}, 'un-autre-secret-de-plus-de-32-caracteres-xx');
    await request(app).post(path).set('Authorization', `Bearer ${forged}`).send(body).expect(401);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s avec jeton expiré → 401', async (_m, path, body) => {
    const expired = jwt.sign({ merchantId: 'admin' }, config.server.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: -60,
    });
    await request(app).post(path).set('Authorization', `Bearer ${expired}`).send(body).expect(401);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s avec jeton alg=none (non signé) → 401', async (_m, path, body) => {
    const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ merchantId: 'admin' })}.`;
    await request(app).post(path).set('Authorization', `Bearer ${unsigned}`).send(body).expect(401);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s avec jeton signé HS512 (algorithme non autorisé) → 401', async (_m, path, body) => {
    const hs512 = jwt.sign({ merchantId: 'admin' }, config.server.jwtSecret, { algorithm: 'HS512' });
    await request(app).post(path).set('Authorization', `Bearer ${hs512}`).send(body).expect(401);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s avec jeton valide mais SANS merchantId → 401', async (_m, path, body) => {
    const noMerchant = jwt.sign({ email: 'x@y.z' }, config.server.jwtSecret, { algorithm: 'HS256' });
    await request(app).post(path).set('Authorization', `Bearer ${noMerchant}`).send(body).expect(401);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it('GET sur ces routes : inexistant (404/401), jamais 200', async () => {
    const res = await request(app).get('/api/onboarding/meta').set(AUTH);
    expect([401, 404]).toContain(res.status);
  });
});

// ---------------------------------------------------------------------------
// POST /api/onboarding/meta — validation zod
// ---------------------------------------------------------------------------

describe('POST /api/onboarding/meta — validation du corps', () => {
  const post = (body: unknown) => request(app).post('/api/onboarding/meta').set(AUTH).send(body as object);

  it.each<[string, Record<string, unknown>]>([
    ['corps vide', {}],
    ['phoneNumberId manquant', { accessToken: VALID_BODY.accessToken }],
    ['accessToken manquant', { phoneNumberId: VALID_BODY.phoneNumberId }],
    ['phoneNumberId trop court (4)', { ...VALID_BODY, phoneNumberId: '1234' }],
    ['phoneNumberId trop long (81)', { ...VALID_BODY, phoneNumberId: '1'.repeat(81) }],
    ['accessToken trop court (19)', { ...VALID_BODY, accessToken: 'a'.repeat(19) }],
    ['accessToken trop long (501)', { ...VALID_BODY, accessToken: 'a'.repeat(501) }],
    ['webhookToken trop court (9)', { ...VALID_BODY, webhookToken: 'a'.repeat(9) }],
    ['webhookToken trop long (201)', { ...VALID_BODY, webhookToken: 'a'.repeat(201) }],
    ['phoneNumberId numérique (pas une chaîne)', { ...VALID_BODY, phoneNumberId: 1098765432101 }],
    ['accessToken objet', { ...VALID_BODY, accessToken: { $ne: null } }],
    ['accessToken null', { ...VALID_BODY, accessToken: null }],
  ])('refuse (400) : %s — Meta non contactée, rien sauvegardé', async (_label, body) => {
    const res = await post(body).expect(400);

    expect(res.body.error).toBe('Requête invalide');
    expect(res.body.details).toBeDefined();
    expect(axiosGet).not.toHaveBeenCalled();
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it('refuse un corps JSON tableau / chaîne (400)', async () => {
    await request(app).post('/api/onboarding/meta').set(AUTH).send([VALID_BODY]).expect(400);
    await request(app)
      .post('/api/onboarding/meta')
      .set(AUTH)
      .set('Content-Type', 'application/json')
      .send('"juste une chaîne"')
      .expect(400);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it('refuse (400) les valeurs aux bornes juste en dessous, accepte aux bornes exactes', async () => {
    axiosGet.mockResolvedValue({ data: {} });

    await post({ phoneNumberId: '12345', accessToken: 'a'.repeat(20) }).expect(200);
    await post({ phoneNumberId: '1'.repeat(80), accessToken: 'a'.repeat(500), webhookToken: 'w'.repeat(10) }).expect(200);
    expect(svc.updateConfig).toHaveBeenCalledTimes(2);
  });

  // Régression : l'identifiant est concaténé dans l'URL Graph API — il doit rester un identifiant
  it.each([
    ['traversée de chemin', '123456/../me'],
    ['paramètres de requête', '123456?fields=access_token'],
    ['fragment', '123456#x'],
    ['barre oblique', '123456/message_templates'],
    ['espace', '123 456'],
    ['antislash', '123456\\..\\me'],
    ['lettres', 'abcdef'],
    ['hôte injecté', '@evil.example.com'],
  ])('refuse un phoneNumberId qui n’est pas un identifiant numérique : %s', async (_label, phoneNumberId) => {
    await post({ ...VALID_BODY, phoneNumberId }).expect(400);

    expect(axiosGet).not.toHaveBeenCalled();
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// POST /api/onboarding/meta — test de connexion + sauvegarde
// ---------------------------------------------------------------------------

describe('POST /api/onboarding/meta — connexion Meta', () => {
  const post = (body: Record<string, unknown> = VALID_BODY) =>
    request(app).post('/api/onboarding/meta').set(AUTH).send(body);

  it('teste Meta avec le Bearer fourni (URL Graph API de la config), puis sauvegarde et répond', async () => {
    axiosGet.mockResolvedValue({
      data: { display_phone_number: '+221 77 000 00 00', verified_name: 'Boutique Fati', quality_rating: 'GREEN' },
    });

    const res = await post().expect(200);

    expect(axiosGet).toHaveBeenCalledTimes(1);
    const [url, opts] = axiosGet.mock.calls[0];
    expect(url).toBe(
      `${config.evolution.waBusinessUrl}/${config.evolution.waBusinessVersion}/${VALID_BODY.phoneNumberId}`,
    );
    expect(opts?.headers).toMatchObject({ Authorization: `Bearer ${VALID_BODY.accessToken}` });
    expect(opts?.timeout).toBe(10_000);

    expect(svc.updateConfig).toHaveBeenCalledTimes(1);
    expect(svc.updateConfig).toHaveBeenCalledWith(
      { waPhoneNumberId: VALID_BODY.phoneNumberId, waAccessToken: VALID_BODY.accessToken },
      'admin',
    );
    expect(res.body).toEqual({
      success: true,
      phoneNumber: '+221 77 000 00 00',
      displayName: 'Boutique Fati',
      qualityRating: 'GREEN',
    });
  });

  it('la sauvegarde a lieu APRÈS le test Meta réussi', async () => {
    axiosGet.mockResolvedValue({ data: {} });
    await post().expect(200);

    expect(axiosGet.mock.invocationCallOrder[0]).toBeLessThan(svc.updateConfig.mock.invocationCallOrder[0]);
  });

  it('ne renvoie JAMAIS le jeton d’accès dans la réponse (succès)', async () => {
    axiosGet.mockResolvedValue({ data: { display_phone_number: '+221770000000' } });

    const res = await post().expect(200);

    expect(res.text).not.toContain(VALID_BODY.accessToken);
  });

  it('champs Meta absents → null (jamais undefined / « undefined »)', async () => {
    axiosGet.mockResolvedValue({ data: {} });

    const res = await post().expect(200);

    expect(res.body).toEqual({ success: true, phoneNumber: null, displayName: null, qualityRating: null });
  });

  it('displayName retombe sur `name` quand verified_name est absent', async () => {
    axiosGet.mockResolvedValue({ data: { name: 'Nom de repli' } });
    const res = await post().expect(200);
    expect(res.body.displayName).toBe('Nom de repli');
  });

  it('Meta refuse (401/403/404 → axios rejette) : 400, RIEN n’est sauvegardé, jeton non renvoyé', async () => {
    axiosGet.mockRejectedValue(Object.assign(new Error('Request failed with status code 401'), { isAxiosError: true }));

    const res = await post().expect(400);

    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('Connexion Meta impossible');
    expect(svc.updateConfig).not.toHaveBeenCalled();
    expect(res.text).not.toContain(VALID_BODY.accessToken);
  });

  it('timeout réseau → 400 (message générique), aucune sauvegarde', async () => {
    axiosGet.mockRejectedValue(Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' }));

    const res = await post().expect(400);

    expect(res.body.success).toBe(false);
    expect(svc.updateConfig).not.toHaveBeenCalled();
  });

  it('seuls phoneNumberId et accessToken sont sauvegardés : champs en trop ignorés (pas de mass-assignment)', async () => {
    axiosGet.mockResolvedValue({ data: {} });

    await post({
      ...VALID_BODY,
      merchantNotifPhone: '221779999999',
      waveNumber: '22679999999',
      paymentMode: 'DIRECT',
      pawaPayToken: 'volé-par-un-attaquant',
    }).expect(200);

    expect(Object.keys(svc.updateConfig.mock.calls[0][0]).sort()).toEqual(['waAccessToken', 'waPhoneNumberId']);
  });

  it('webhookToken fourni : accepté, JAMAIS sauvegardé ni renvoyé', async () => {
    axiosGet.mockResolvedValue({ data: {} });

    const res = await post({ ...VALID_BODY, webhookToken: 'webhook-token-secret-123' }).expect(200);

    expect(Object.keys(svc.updateConfig.mock.calls[0][0]).sort()).toEqual(['waAccessToken', 'waPhoneNumberId']);
    expect(res.text).not.toContain('webhook-token-secret-123');
  });

  it('la sauvegarde cible TOUJOURS le tenant unique (pas le merchantId du corps)', async () => {
    axiosGet.mockResolvedValue({ data: {} });

    await post({ ...VALID_BODY, merchantId: 'autre-commerçant' }).expect(200);

    expect(svc.updateConfig.mock.calls[0][1]).toBe('admin');
  });

  it('échec de la sauvegarde en base : 400 générique (pas de fuite de la cause), jamais 200', async () => {
    axiosGet.mockResolvedValue({ data: {} });
    svc.updateConfig.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432'));

    const res = await post();

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.text).not.toContain('10.0.0.5');
  });
});

// ---------------------------------------------------------------------------
// POST /api/onboarding/test-connection
// ---------------------------------------------------------------------------

describe('POST /api/onboarding/test-connection', () => {
  const post = () => request(app).post('/api/onboarding/test-connection').set(AUTH).send({});

  it('envoie le message de contrôle au numéro de notification et le renvoie', async () => {
    svc.getNotifyPhone.mockResolvedValue('221770000001');
    sender.sendText.mockResolvedValue(undefined as never);

    const res = await post().expect(200);

    expect(svc.getNotifyPhone).toHaveBeenCalledWith('admin');
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    expect(sender.sendText.mock.calls[0][0]).toBe('221770000001');
    expect(String(sender.sendText.mock.calls[0][1])).toContain('Connexion réussie');
    expect(res.body).toEqual({ success: true, sentTo: '221770000001' });
  });

  it('aucun numéro de notification configuré : 400 explicite, aucun message envoyé', async () => {
    svc.getNotifyPhone.mockResolvedValue(null);

    const res = await post().expect(400);

    expect(res.body.error).toContain('merchantNotifPhone');
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it('numéro de destination vide ("") traité comme absent : rien n’est envoyé', async () => {
    svc.getNotifyPhone.mockResolvedValue('' as never);

    await post().expect(400);

    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it('le destinataire ne vient JAMAIS du corps de la requête (pas de relais de spam)', async () => {
    svc.getNotifyPhone.mockResolvedValue('221770000001');
    sender.sendText.mockResolvedValue(undefined as never);

    await request(app)
      .post('/api/onboarding/test-connection')
      .set(AUTH)
      .send({ phone: '221779999999', to: '221779999999', notifyPhone: '221779999999' })
      .expect(200);

    expect(sender.sendText.mock.calls.every((c) => c[0] === '221770000001')).toBe(true);
  });

  it('échec d’envoi WhatsApp : 500 propre via le gestionnaire d’erreurs, pas de succès mensonger', async () => {
    svc.getNotifyPhone.mockResolvedValue('221770000001');
    sender.sendText.mockRejectedValue(new Error('Meta 131047'));

    const res = await post();

    expect(res.status).toBe(500);
    expect(res.body.success).toBeUndefined();
  });
});
