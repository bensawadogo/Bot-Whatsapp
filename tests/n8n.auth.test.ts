/**
 * Authentification machine n8n (src/shared/n8n.auth.ts) :
 * clé absente / fausse → 401, intégration désactivée → 503, bonne clé → next().
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { N8N_API_KEY_HEADER, n8nAuth, safeEqualSecret } from '../src/shared/n8n.auth';

const KEY = 'k'.repeat(16) + '0123456789abcdef0123456789abcdef';

function appWith(getKey: () => string | undefined): express.Express {
  const app = express();
  const handler = jest.fn((_req: express.Request, res: express.Response) => {
    res.json({ ok: true });
  });
  app.get('/protege', n8nAuth(getKey), handler);
  app.locals.handler = handler;
  return app;
}

describe('n8nAuth', () => {
  it('clé non configurée → 503 (intégration désactivée), le handler n’est jamais appelé', async () => {
    const app = appWith(() => undefined);
    const res = await request(app).get('/protege').set(N8N_API_KEY_HEADER, KEY).expect(503);
    expect(res.body).toEqual({ success: false, error: expect.stringContaining('AFRIBOT_N8N_API_KEY') });
    expect(app.locals.handler).not.toHaveBeenCalled();
  });

  it('chaîne vide côté serveur = désactivée (jamais « toute clé vide acceptée »)', async () => {
    const app = appWith(() => '');
    await request(app).get('/protege').set(N8N_API_KEY_HEADER, '').expect(503);
    expect(app.locals.handler).not.toHaveBeenCalled();
  });

  it('en-tête absent → 401', async () => {
    const app = appWith(() => KEY);
    const res = await request(app).get('/protege').expect(401);
    expect(res.body.error).toContain('X-AfriBot-Api-Key');
    expect(app.locals.handler).not.toHaveBeenCalled();
  });

  it.each([
    ['mauvaise clé de même longueur', `${KEY.slice(0, -1)}x`],
    ['préfixe de la bonne clé', KEY.slice(0, 10)],
    ['bonne clé + suffixe', `${KEY}x`],
    ['clé en Bearer (JWT du dashboard refusé)', `Bearer ${KEY}`],
  ])('%s → 401', async (_label, value) => {
    const app = appWith(() => KEY);
    const res = await request(app).get('/protege').set(N8N_API_KEY_HEADER, value).expect(401);
    expect(res.body).toEqual({ success: false, error: 'Clé API invalide' });
    expect(app.locals.handler).not.toHaveBeenCalled();
  });

  it('un JWT dans Authorization ne remplace pas la clé machine → 401', async () => {
    const app = appWith(() => KEY);
    await request(app).get('/protege').set('Authorization', `Bearer ${KEY}`).expect(401);
  });

  it('bonne clé (nom d’en-tête insensible à la casse) → passe au handler', async () => {
    const app = appWith(() => KEY);
    await request(app).get('/protege').set('X-AfriBot-Api-Key', KEY).expect(200, { ok: true });
    expect(app.locals.handler).toHaveBeenCalledTimes(1);
  });

  it('la clé attendue est relue à chaque requête (rotation sans redémarrage du routeur)', async () => {
    let current: string | undefined = KEY;
    const app = appWith(() => current);
    await request(app).get('/protege').set(N8N_API_KEY_HEADER, KEY).expect(200);
    current = `${KEY}-rotated`;
    await request(app).get('/protege').set(N8N_API_KEY_HEADER, KEY).expect(401);
  });
});

describe('safeEqualSecret', () => {
  it('compare exactement, longueurs différentes comprises (sans lever)', () => {
    expect(safeEqualSecret(KEY, KEY)).toBe(true);
    expect(safeEqualSecret(KEY, `${KEY}x`)).toBe(false);
    expect(safeEqualSecret('', KEY)).toBe(false);
    expect(safeEqualSecret('é', 'e')).toBe(false);
  });
});
