/**
 * Tests — authMiddleware (JWT dashboard).
 *
 * Le middleware protège toutes les routes d'argent (remboursements, livraisons,
 * commandes, config) : on vérifie donc qu'AUCUN token douteux ne passe et que
 * `next()` n'est appelé que pour un token HS256 valide, signé avec la clé de
 * l'application et portant un `merchantId` non vide.
 */
import type { NextFunction, Response } from 'express';
import jwt from 'jsonwebtoken';

import { config } from '../src/config/env';
import { authMiddleware, type AuthenticatedRequest } from '../src/shared/auth.middleware';

const SECRET = config.server.jwtSecret;

interface Harness {
  req: AuthenticatedRequest;
  res: Response;
  next: jest.Mock;
  status: jest.Mock;
  json: jest.Mock;
}

/** Requête/réponse factices : `res.status(...).json(...)` chaînable. */
function harness(authorization?: string): Harness {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const req = { headers: authorization === undefined ? {} : { authorization } } as AuthenticatedRequest;
  const res = { status } as unknown as Response;
  return { req, res, next: jest.fn(), status, json };
}

function run(h: Harness): void {
  authMiddleware(h.req, h.res, h.next as unknown as NextFunction);
}

function expectRejected(h: Harness): void {
  expect(h.status).toHaveBeenCalledWith(401);
  expect(h.next).not.toHaveBeenCalled();
  expect(h.req.merchantId).toBeUndefined();
  expect(h.req.merchantEmail).toBeUndefined();
}

const sign = (payload: object, secret = SECRET, options: jwt.SignOptions = { algorithm: 'HS256', expiresIn: '1h' }): string =>
  jwt.sign(payload, secret, options);

/** Token « alg: none » forgé à la main (jsonwebtoken refuse de signer sans clé en HS256). */
function unsignedToken(payload: object): string {
  const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.`;
}

describe('authMiddleware — rejet (401)', () => {
  it('refuse une requête sans header Authorization', () => {
    const h = harness();
    run(h);
    expectRejected(h);
    expect(h.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    expect(JSON.stringify(h.json.mock.calls[0])).toContain('Token manquant');
  });

  it('refuse un schéma autre que Bearer (Basic)', () => {
    const h = harness('Basic YWRtaW46c2VjcmV0');
    run(h);
    expectRejected(h);
  });

  it('refuse « Bearer » sans token', () => {
    const h = harness('Bearer ');
    run(h);
    expectRejected(h);
  });

  it('refuse un token illisible', () => {
    const h = harness('Bearer pas.un.jwt');
    run(h);
    expectRejected(h);
  });

  it('refuse un token signé avec une AUTRE clé', () => {
    const h = harness(`Bearer ${sign({ merchantId: 'admin' }, 'une-autre-cle-secrete-de-32-caracteres!!')}`);
    run(h);
    expectRejected(h);
  });

  it('refuse un token expiré', () => {
    const token = sign({ merchantId: 'admin' }, SECRET, { algorithm: 'HS256', expiresIn: -10 });
    const h = harness(`Bearer ${token}`);
    run(h);
    expectRejected(h);
  });

  it('refuse un token « alg: none » (non signé)', () => {
    const h = harness(`Bearer ${unsignedToken({ merchantId: 'admin' })}`);
    run(h);
    expectRejected(h);
  });

  it('refuse un algorithme autre que HS256, même avec la bonne clé (HS512)', () => {
    const h = harness(`Bearer ${sign({ merchantId: 'admin' }, SECRET, { algorithm: 'HS512', expiresIn: '1h' })}`);
    run(h);
    expectRejected(h);
  });

  it('refuse un token valide mais sans merchantId', () => {
    const h = harness(`Bearer ${sign({ email: 'admin@afribot.test' })}`);
    run(h);
    expectRejected(h);
  });

  it('refuse un merchantId vide ou non textuel', () => {
    for (const merchantId of ['', 42, null]) {
      const h = harness(`Bearer ${sign({ merchantId })}`);
      run(h);
      expectRejected(h);
    }
  });

  it('ne révèle pas la cause technique de l\'échec dans la réponse', () => {
    const h = harness('Bearer pas.un.jwt');
    run(h);
    const body = JSON.stringify(h.json.mock.calls[0]);
    expect(body).not.toMatch(/JsonWebTokenError|jwt malformed|invalid signature/i);
    expect(body).not.toContain(SECRET);
  });
});

describe('authMiddleware — acceptation', () => {
  it('laisse passer un token HS256 valide et expose merchantId / email', () => {
    const h = harness(`Bearer ${sign({ merchantId: 'admin', email: 'admin@afribot.test' })}`);
    run(h);
    expect(h.next).toHaveBeenCalledTimes(1);
    expect(h.status).not.toHaveBeenCalled();
    expect(h.req.merchantId).toBe('admin');
    expect(h.req.merchantEmail).toBe('admin@afribot.test');
  });

  it('accepte un token sans email (email facultatif)', () => {
    const h = harness(`Bearer ${sign({ merchantId: 'admin' })}`);
    run(h);
    expect(h.next).toHaveBeenCalledTimes(1);
    expect(h.req.merchantId).toBe('admin');
    expect(h.req.merchantEmail).toBeUndefined();
  });
});
