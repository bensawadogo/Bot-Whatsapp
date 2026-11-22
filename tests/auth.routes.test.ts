/**
 * Tests — routes d'authentification dashboard (Phase 5).
 * Les variables admin sont posées par tests/setup.ts (env.ts fail-fast).
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { config } from '../src/config/env';
import { MAX_SESSION_SECONDS, authRouter } from '../src/routes/api/auth.routes';

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);

const ADMIN_EMAIL = 'admin@afribot.test'; // tests/setup.ts
const ADMIN_PASSWORD = 'motdepassefort123'; // tests/setup.ts

describe('POST /api/auth/login', () => {
  it('retourne un token avec les bons identifiants (200)', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.token.split('.')).toHaveLength(3); // JWT header.payload.signature
    expect(res.body.merchantEmail).toBe(ADMIN_EMAIL);
    expect(res.body.expiresIn).toBe('1h'); // JWT_EXPIRES_IN de tests/setup.ts
  });

  it('rejette un mauvais mot de passe (401)', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'mauvais-mot-de-passe' })
      .expect(401);

    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('Identifiants invalides');
  });

  it('rejette un email manquant (400)', async () => {
    const res = await request(app).post('/api/auth/login').send({ password: ADMIN_PASSWORD }).expect(400);

    expect(res.body.success).toBe(false);
    expect(res.body.error).toBeDefined();
  });
});

describe('GET /api/auth/me (protégé)', () => {
  it('rejette une requête sans token (401)', async () => {
    const res = await request(app).get('/api/auth/me').expect(401);

    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('Token manquant');
  });

  it('retourne le profil avec un token valide (200)', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
      .expect(200);

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${login.body.token}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.merchantId).toBe('admin');
    expect(res.body.email).toBe(ADMIN_EMAIL);
    expect(typeof res.body.serverTime).toBe('string');
  });
});

describe('POST /api/auth/refresh — plafond de session absolu', () => {
  const nowSec = () => Math.floor(Date.now() / 1000);

  /** Token signé comme le serveur, avec des dates maîtrisées. */
  function makeToken(claims: { iat: number; exp: number; authAt?: number }): string {
    return jwt.sign({ merchantId: 'admin', email: ADMIN_EMAIL, ...claims }, config.server.jwtSecret, {
      algorithm: 'HS256',
    });
  }

  it('renouvelle un token valide ET conserve la date du login initial (authAt)', async () => {
    const authAt = nowSec() - 3600;
    const token = makeToken({ iat: nowSec() - 60, exp: nowSec() + 3000, authAt });

    const res = await request(app).post('/api/auth/refresh').set('Authorization', `Bearer ${token}`).expect(200);

    const refreshed = jwt.verify(res.body.token, config.server.jwtSecret) as jwt.JwtPayload;
    expect(refreshed.authAt).toBe(authAt); // le plafond ne repart PAS à zéro
    expect(refreshed.merchantId).toBe('admin');
  });

  it('renouvelle un token expiré depuis moins d’1 h (grâce)', async () => {
    const token = makeToken({ iat: nowSec() - 7200, exp: nowSec() - 600, authAt: nowSec() - 7200 });

    await request(app).post('/api/auth/refresh').set('Authorization', `Bearer ${token}`).expect(200);
  });

  it('REFUSE le refresh quand la session dépasse la durée absolue, même si le token est récent', async () => {
    const authAt = nowSec() - MAX_SESSION_SECONDS - 10;
    const token = makeToken({ iat: nowSec() - 60, exp: nowSec() + 3000, authAt });

    const res = await request(app).post('/api/auth/refresh').set('Authorization', `Bearer ${token}`).expect(401);

    expect(res.body.success).toBe(false);
  });

  it('applique le plafond aux anciens tokens sans authAt (repli sur iat)', async () => {
    const token = makeToken({ iat: nowSec() - MAX_SESSION_SECONDS - 10, exp: nowSec() + 3000 });

    await request(app).post('/api/auth/refresh').set('Authorization', `Bearer ${token}`).expect(401);
  });

  it('refuse un token expiré depuis plus d’1 h', async () => {
    const token = makeToken({ iat: nowSec() - 9000, exp: nowSec() - 4000, authAt: nowSec() - 9000 });

    await request(app).post('/api/auth/refresh').set('Authorization', `Bearer ${token}`).expect(401);
  });

  it('refuse un token signé avec un autre secret', async () => {
    const forged = jwt.sign({ merchantId: 'admin', email: ADMIN_EMAIL }, 'autre-secret-completement-different-12345', {
      algorithm: 'HS256',
      expiresIn: '1h',
    });

    await request(app).post('/api/auth/refresh').set('Authorization', `Bearer ${forged}`).expect(401);
  });

  it('un login émet un token portant authAt', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
      .expect(200);

    const payload = jwt.verify(login.body.token, config.server.jwtSecret) as jwt.JwtPayload;
    expect(typeof payload.authAt).toBe('number');
    expect(Math.abs(payload.authAt - nowSec())).toBeLessThan(5);
  });
});
