/**
 * Dédoublonnage des webhooks `messages.upsert` :
 *  - module : réservation Redis SET NX EX, fail-open si Redis tombe ;
 *  - route POST /webhook/messages : un rejeu du même `key.id` n'est traité qu'une fois.
 */
import { createHmac } from 'node:crypto';

import express from 'express';
import request from 'supertest';

const mockSet = jest.fn();
const mockDel = jest.fn();
const mockWarn = jest.fn();
const mockLogConversation = jest.fn();

jest.mock('../src/config/redis', () => ({
  redis: {
    set: (...a: unknown[]): unknown => mockSet(...a),
    del: (...a: unknown[]): unknown => mockDel(...a),
  },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: (...a: unknown[]): void => mockWarn(...a), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/modules/campaigns/campaign.service', () => ({
  handleCTWAWebhook: jest.fn().mockResolvedValue(undefined),
  handleStatusWebhook: jest.fn().mockResolvedValue('UNCHANGED'),
}));
jest.mock('../src/modules/payments/payment.module', () => ({
  PaymentModule: jest.fn().mockImplementation(() => ({ handleWebhook: jest.fn().mockResolvedValue(undefined) })),
}));
jest.mock('../src/shared/conversation.router', () => ({
  conversationRouter: { route: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../src/shared/history', () => ({ history: { append: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../src/shared/meta.compliance', () => ({
  logConversation: (...a: unknown[]): unknown => mockLogConversation(...a),
}));

import { config } from '../src/config/env';
import {
  WEBHOOK_DEDUPE_TTL_SECONDS,
  claimIncomingMessage,
  releaseIncomingMessage,
} from '../src/shared/webhook.dedupe';
import { webhookRouter } from '../src/shared/webhook.controller';

const KEY = (id: string): string => `${config.redis.prefix}webhook:msg:${id}`;

beforeEach(() => {
  mockSet.mockReset().mockResolvedValue('OK');
  mockDel.mockReset().mockResolvedValue(1);
  mockWarn.mockReset();
  mockLogConversation.mockReset().mockResolvedValue(undefined);
});

describe('claimIncomingMessage / releaseIncomingMessage', () => {
  it('première réception : SET NX EX 24 h, renvoie true', async () => {
    await expect(claimIncomingMessage('wamid-1')).resolves.toBe(true);
    expect(mockSet).toHaveBeenCalledWith(KEY('wamid-1'), '1', 'EX', WEBHOOK_DEDUPE_TTL_SECONDS, 'NX');
    expect(WEBHOOK_DEDUPE_TTL_SECONDS).toBe(86_400);
  });

  it('doublon (clé déjà posée → null) : renvoie false', async () => {
    mockSet.mockResolvedValue(null);
    await expect(claimIncomingMessage('wamid-1')).resolves.toBe(false);
  });

  it('Redis indisponible : fail-open (true) + avertissement, jamais d’exception', async () => {
    mockSet.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(claimIncomingMessage('wamid-1')).resolves.toBe(true);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('release supprime la clé ; une panne Redis ne lève rien', async () => {
    await releaseIncomingMessage('wamid-1');
    expect(mockDel).toHaveBeenCalledWith(KEY('wamid-1'));

    mockDel.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(releaseIncomingMessage('wamid-1')).resolves.toBeUndefined();
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });
});

describe('POST /webhook/messages — rejeu du même message', () => {
  const app = express();
  app.use('/webhook/messages', express.raw({ type: 'application/json' }));
  app.use('/webhook', webhookRouter);

  const TOKEN = 'test-webhook-token';
  const sign = (body: string): string => createHmac('sha256', TOKEN).update(body).digest('hex');
  const payload = (id: string): string =>
    JSON.stringify({
      event: 'messages.upsert',
      instance: 'afribot-test',
      data: {
        key: { remoteJid: '221771234567@s.whatsapp.net', fromMe: false, id },
        messageType: 'conversation',
        content: 'bonjour',
      },
    });
  const post = (body: string): request.Test =>
    request(app)
      .post('/webhook/messages')
      .set('Content-Type', 'application/json')
      .set('x-evolution-signature', sign(body))
      .send(body);

  it('premier envoi traité, rejeu ignoré (journal écrit une seule fois)', async () => {
    mockSet.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    const first = await post(payload('wamid-A')).expect(200);
    expect(first.body).toEqual({ received: true, processed: true });

    const replay = await post(payload('wamid-A')).expect(200);
    expect(replay.body).toEqual({ received: true, processed: false, duplicate: true });

    expect(mockLogConversation).toHaveBeenCalledTimes(1);
    expect(mockSet.mock.calls.map((c) => c[0])).toEqual([KEY('wamid-A'), KEY('wamid-A')]);
  });

  it('deux messages différents sont tous deux traités', async () => {
    await post(payload('wamid-A')).expect(200);
    await post(payload('wamid-B')).expect(200);
    expect(mockLogConversation).toHaveBeenCalledTimes(2);
    expect(mockSet.mock.calls.map((c) => c[0])).toEqual([KEY('wamid-A'), KEY('wamid-B')]);
  });

  it('Redis en panne : le message est quand même traité (fail-open)', async () => {
    mockSet.mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await post(payload('wamid-A')).expect(200);
    expect(res.body).toEqual({ received: true, processed: true });
    expect(mockLogConversation).toHaveBeenCalledTimes(1);
  });

  it('échec du traitement : 500, réservation libérée (le nouvel essai ne sera pas pris pour un doublon)', async () => {
    mockLogConversation.mockRejectedValue(new Error('base indisponible'));

    const res = await post(payload('wamid-A')).expect(500);
    expect(res.body).toEqual({ error: 'Traitement impossible' });
    expect(mockDel).toHaveBeenCalledWith(KEY('wamid-A'));
  });

  it('les messages ignorés (fromMe) ne consomment aucune clé de dédoublonnage', async () => {
    const body = JSON.stringify({
      event: 'messages.upsert',
      instance: 'afribot-test',
      data: {
        key: { remoteJid: '221771234567@s.whatsapp.net', fromMe: true, id: 'wamid-OUT' },
        messageType: 'conversation',
        content: 'réponse du bot',
      },
    });
    const res = await post(body).expect(200);
    expect(res.body.processed).toBe(false);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('signature invalide : rejeté avant tout accès Redis', async () => {
    const body = payload('wamid-A');
    await request(app)
      .post('/webhook/messages')
      .set('Content-Type', 'application/json')
      .set('x-evolution-signature', 'fausse')
      .send(body)
      .expect(401);
    expect(mockSet).not.toHaveBeenCalled();
  });
});
