/**
 * Webhook Evolution `messages.update` (accusés délivré / lu des campagnes) :
 *  - parseur tolérant (formes valides / invalides, jamais d'exception) ;
 *  - route POST /webhook/messages : HMAC sur le corps brut, instance vérifiée,
 *    réponse 200 rapide, handler appelé, aucune exception ne remonte.
 *
 * Les formes du payload viennent de la documentation Evolution : NON VÉRIFIÉES
 * sur un événement de production (voir l'en-tête du parseur dans webhook.handlers.ts).
 */
import { createHmac } from 'node:crypto';

import express from 'express';
import request from 'supertest';

const mockHandleStatus = jest.fn();
const mockWarn = jest.fn();

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: (...a: unknown[]): void => mockWarn(...a), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/modules/campaigns/campaign.service', () => ({
  handleCTWAWebhook: jest.fn().mockResolvedValue(undefined),
  handleStatusWebhook: (...a: unknown[]): unknown => mockHandleStatus(...a),
}));
jest.mock('../src/modules/payments/payment.module', () => ({
  PaymentModule: jest.fn().mockImplementation(() => ({ handleWebhook: jest.fn().mockResolvedValue(undefined) })),
}));
jest.mock('../src/shared/conversation.router', () => ({
  conversationRouter: { route: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../src/shared/history', () => ({ history: { append: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../src/shared/meta.compliance', () => ({ logConversation: jest.fn().mockResolvedValue(undefined) }));

import { webhookRouter } from '../src/shared/webhook.controller';
import { parseMessageStatusUpdates } from '../src/shared/webhook.handlers';

// Reproduit le montage d'index.ts : express.raw() devant le router webhook
const app = express();
app.use('/webhook/messages', express.raw({ type: 'application/json' }));
app.use('/webhook', webhookRouter);

const TOKEN = 'test-webhook-token';
const INSTANCE = 'afribot-test';
const sign = (body: string): string => createHmac('sha256', TOKEN).update(body).digest('hex');

/** Laisse les tâches de fond (statuts traités après la réponse) se terminer. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

async function post(payload: unknown, signature?: string): Promise<request.Response> {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return request(app)
    .post('/webhook/messages')
    .set('Content-Type', 'application/json')
    .set('x-evolution-signature', signature ?? sign(body))
    .send(body);
}

beforeEach(() => {
  mockHandleStatus.mockReset().mockResolvedValue('ADVANCED');
  mockWarn.mockReset();
});

describe('parseMessageStatusUpdates — formes acceptées', () => {
  it.each([
    ['data.keyId + DELIVERY_ACK', { keyId: 'w1', status: 'DELIVERY_ACK' }, { messageId: 'w1', status: 'DELIVERED' }],
    ['data.messageId + READ', { messageId: 'w2', status: 'READ' }, { messageId: 'w2', status: 'READ' }],
    ['data.key.id + SERVER_ACK', { key: { id: 'w3' }, status: 'SERVER_ACK' }, { messageId: 'w3', status: 'SENT' }],
    ['PLAYED → READ', { keyId: 'w4', status: 'PLAYED' }, { messageId: 'w4', status: 'READ' }],
    ['minuscules sent', { keyId: 'w5', status: 'sent' }, { messageId: 'w5', status: 'SENT' }],
    ['minuscules delivered', { keyId: 'w6', status: 'delivered' }, { messageId: 'w6', status: 'DELIVERED' }],
    ['minuscules read', { keyId: 'w7', status: 'read' }, { messageId: 'w7', status: 'READ' }],
    ['ERROR → FAILED', { keyId: 'w8', status: 'ERROR' }, { messageId: 'w8', status: 'FAILED' }],
    ['fromMe:true explicite', { keyId: 'w9', fromMe: true, status: 'READ' }, { messageId: 'w9', status: 'READ' }],
    [
      'keyId prioritaire sur key.id et messageId',
      { keyId: 'K', key: { id: 'KK' }, messageId: 'M', status: 'READ' },
      { messageId: 'K', status: 'READ' },
    ],
    ['key.id prioritaire sur messageId', { key: { id: 'KK' }, messageId: 'M', status: 'READ' }, { messageId: 'KK', status: 'READ' }],
  ])('%s', (_label, data, expected) => {
    expect(parseMessageStatusUpdates(data)).toEqual([expected]);
  });

  it('accepte un tableau d’éléments et ignore les mauvais', () => {
    const updates = parseMessageStatusUpdates([
      { keyId: 'a', status: 'DELIVERY_ACK' },
      { keyId: 'b' },
      'n’importe quoi',
      { keyId: 'c', status: 'READ' },
    ]);
    expect(updates).toEqual([
      { messageId: 'a', status: 'DELIVERED' },
      { messageId: 'c', status: 'READ' },
    ]);
  });

  it('plafonne le nombre d’éléments traités', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ keyId: `w${i}`, status: 'READ' }));
    expect(parseMessageStatusUpdates(many)).toHaveLength(200);
  });
});

describe('parseMessageStatusUpdates — formes ignorées sans erreur', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['chaîne', 'DELIVERY_ACK'],
    ['nombre', 42],
    ['tableau vide', []],
    ['objet vide', {}],
    ['sans identifiant', { status: 'READ' }],
    ['identifiant vide', { keyId: '', status: 'READ' }],
    ['identifiant non chaîne', { keyId: 123, status: 'READ' }],
    ['sans statut', { keyId: 'w1' }],
    ['statut inconnu', { keyId: 'w1', status: 'PENDING' }],
    ['statut numérique (non documenté)', { keyId: 'w1', status: 3 }],
    ['statut objet', { keyId: 'w1', status: { a: 1 } }],
    ['accusé d’un message entrant (fromMe:false)', { keyId: 'w1', fromMe: false, status: 'READ' }],
    ['fromMe:false dans key', { key: { id: 'w1', fromMe: false }, status: 'READ' }],
    ['groupe', { keyId: 'w1', remoteJid: '1203630@g.us', status: 'READ' }],
    ['groupe dans key', { key: { id: 'w1', remoteJid: '1203630@g.us' }, status: 'READ' }],
    ['key malformée', { key: 'oops', status: 'READ' }],
  ])('%s', (_label, data) => {
    expect(() => parseMessageStatusUpdates(data)).not.toThrow();
    expect(parseMessageStatusUpdates(data)).toEqual([]);
  });
});

describe('POST /webhook/messages — événement messages.update', () => {
  const payload = {
    event: 'messages.update',
    instance: INSTANCE,
    data: { keyId: 'wamid.ONE', remoteJid: '221771234567@s.whatsapp.net', fromMe: true, status: 'DELIVERY_ACK' },
  };

  it('signature invalide → 401, handler jamais appelé', async () => {
    const res = await post(payload, 'signature-fausse');
    expect(res.status).toBe(401);
    await flush();
    expect(mockHandleStatus).not.toHaveBeenCalled();
  });

  it('signature absente → 401', async () => {
    const body = JSON.stringify(payload);
    const res = await request(app).post('/webhook/messages').set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(401);
    expect(mockHandleStatus).not.toHaveBeenCalled();
  });

  it('signature calculée sur un autre corps → 401 (HMAC sur le corps brut)', async () => {
    const res = await post(payload, sign(JSON.stringify({ ...payload, instance: 'autre' })));
    expect(res.status).toBe(401);
    expect(mockHandleStatus).not.toHaveBeenCalled();
  });

  it('signature valide → 200 et handler appelé avec le statut normalisé', async () => {
    const res = await post(payload);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, processed: true });
    await flush();
    expect(mockHandleStatus).toHaveBeenCalledTimes(1);
    expect(mockHandleStatus).toHaveBeenCalledWith({ messageId: 'wamid.ONE', status: 'DELIVERED' });
  });

  it('tableau de statuts : un appel par statut reconnu', async () => {
    const res = await post({
      ...payload,
      data: [
        { keyId: 'a', status: 'DELIVERY_ACK' },
        { keyId: 'b', status: 'READ' },
        { keyId: 'c', status: 'PENDING' },
      ],
    });
    expect(res.status).toBe(200);
    await flush();
    expect(mockHandleStatus.mock.calls.map((c) => c[0])).toEqual([
      { messageId: 'a', status: 'DELIVERED' },
      { messageId: 'b', status: 'READ' },
    ]);
  });

  it('instance différente → 403, handler non appelé', async () => {
    const res = await post({ ...payload, instance: 'autre-instance' });
    expect(res.status).toBe(403);
    await flush();
    expect(mockHandleStatus).not.toHaveBeenCalled();
  });

  it('forme inconnue / sans instance → 200 processed:false, jamais d’erreur', async () => {
    const noInstance = await post({ event: 'messages.update', data: { keyId: 'x', status: 'READ' } });
    expect(noInstance.status).toBe(200);
    expect(noInstance.body.processed).toBe(false);

    const unknown = await post({ ...payload, data: { rien: 'à voir' } });
    expect(unknown.status).toBe(200);
    expect(unknown.body.processed).toBe(false);
    await flush();
    expect(mockHandleStatus).not.toHaveBeenCalled();
  });

  it('une exception du handler ne remonte pas : 200, journalisée', async () => {
    mockHandleStatus.mockRejectedValue(new Error('base indisponible'));
    const res = await post(payload);
    expect(res.status).toBe(200);
    await flush();
    expect(mockHandleStatus).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('base indisponible'));
  });

  it('n’affecte pas messages.upsert : un autre événement reste ignoré', async () => {
    const res = await post({ ...payload, event: 'connection.update' });
    expect(res.status).toBe(200);
    expect(res.body.processed).toBe(false);
    expect(mockHandleStatus).not.toHaveBeenCalled();
  });
});
