/**
 * Banc d'essai d'intégration : application Express MONTÉE comme dans
 * src/index.ts (express.raw devant /webhook/messages), clients simulés qui
 * envoient de vrais webhooks Evolution SIGNÉS, attente de la file du routeur.
 *
 * Doit être importé APRÈS les `jest.mock` du fichier de test.
 */
import { createHmac, randomUUID } from 'node:crypto';

import express from 'express';
import request from 'supertest';

import { config } from '../../../src/config/env';
import { SINGLE_TENANT_MERCHANT_ID } from '../../../src/shared/tenant';
import { conversationRouter } from '../../../src/shared/conversation.router';
import { webhookRouter } from '../../../src/shared/webhook.controller';
import { fakeDb, fakeRedis, http, settle } from './fakes';

export const WEBHOOK_TOKEN = 'test-webhook-token'; // tests/setup.ts
export const INSTANCE = 'afribot-test'; // tests/setup.ts
export const MERCHANT = '221770000099';
export const ALICE = '221771111111';
export const BOB = '221772222222';

export const CINETPAY_SITE_ID = 'test-site-id'; // tests/setup.ts

export function createApp(): express.Express {
  const app = express();
  app.use('/webhook/messages', express.raw({ type: 'application/json' }));
  app.use('/webhook/payment', express.json());
  app.use('/webhook', webhookRouter);
  return app;
}

const sign = (body: string): string => createHmac('sha256', WEBHOOK_TOKEN).update(body).digest('hex');

/** Webhook Evolution `messages.upsert` signé, tel que le reçoit AfriBot. */
export function evolutionPayload(phone: string, text: string, id: string = randomUUID()): string {
  return JSON.stringify({
    event: 'messages.upsert',
    instance: INSTANCE,
    data: {
      key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false, id },
      messageType: 'conversation',
      content: text,
    },
  });
}

export function postInbound(app: express.Express, body: string): request.Test {
  return request(app)
    .post('/webhook/messages')
    .set('Content-Type', 'application/json')
    .set('x-evolution-signature', sign(body))
    .send(body);
}

/** Attend que la file de traitement du routeur soit vide (tâches de fond comprises). */
export async function drain(): Promise<void> {
  const queues = (conversationRouter as unknown as { queues: Map<string, Promise<void>> }).queues;
  for (let i = 0; i < 100 && queues.size > 0; i++) {
    await Promise.allSettled([...queues.values()]);
    await settle(5);
  }
  await settle(40); // journaux d'envoi (recordInBackground) et notifications
}

/** Un client (ou le commerçant) qui écrit au bot, avec un identifiant de message unique. */
export function person(app: express.Express, phone: string): {
  phone: string;
  say: (text: string) => Promise<void>;
  last: () => string;
  all: () => string[];
} {
  return {
    phone,
    say: async (text: string): Promise<void> => {
      await postInbound(app, evolutionPayload(phone, text)).expect(200);
      await drain();
    },
    last: () => http.textsTo(phone).at(-1) ?? '',
    all: () => http.textsTo(phone),
  };
}

/** Webhook de paiement fournisseur (CinetPay) — sans auth : la sécurité = verifyPayment. */
export async function postCinetPayWebhook(app: express.Express, transactionId: string): Promise<void> {
  await request(app)
    .post('/webhook/payment')
    .send({ cpm_trans_id: transactionId, cpm_site_id: CINETPAY_SITE_ID, cpm_trans_status: 'ACCEPTED' })
    .expect(200);
  await drain();
}

// ---------------------------------------------------------------------------
// Jeu de données
// ---------------------------------------------------------------------------

export const RIZ = { id: 'prod-riz', name: 'Riz 5kg', price: 2500, stock: 10, category: 'a-cereales' };
export const HUILE = { id: 'prod-huile', name: 'Huile 1L', price: 1200, stock: 3, category: 'b-huiles' };

export function seedProducts(): void {
  for (const p of [RIZ, HUILE]) {
    fakeDb.insert('product', {
      ...p,
      imageUrl: null,
      description: '',
      isActive: true,
    });
  }
}

/** Remet le monde à zéro : base, Redis, HTTP, numéro du commerçant. */
export function resetWorld(): void {
  fakeDb.reset();
  fakeRedis.reset();
  http.reset();
  (config.merchant as { phone?: string }).phone = MERCHANT;
  seedProducts();
}

/** Ligne `merchant_configs` complète (mode de paiement, numéros Mobile Money…). */
export function seedMerchantConfig(overrides: Record<string, unknown> = {}): void {
  fakeDb.insert('merchantConfig', {
    merchantId: SINGLE_TENANT_MERCHANT_ID,
    businessName: 'Boutique Test',
    businessDescription: null,
    logoUrl: null,
    openHour: 0,
    closeHour: 24,
    timezone: 'Africa/Dakar',
    closedDays: '[]',
    welcomeMessage: null,
    closedMessage: null,
    thankYouMessage: null,
    paymentMode: 'COD',
    waveNumber: null,
    orangeNumber: null,
    moovNumber: null,
    pawaPayToken: null,
    deliveryEnabled: false,
    deliveryZones: '[]',
    deliveryFee: 0,
    codEnabled: true,
    defaultLanguage: 'fr',
    supportedLanguages: '["fr"]',
    notifyMerchantOrders: true,
    merchantNotifPhone: MERCHANT,
    waPhoneNumberId: null,
    waAccessToken: null,
    ...overrides,
  });
}

/**
 * Parcours client jusqu'au choix du paiement : catalogue → produit → quantité
 * → panier → adresse. `n` = numéro du produit dans la liste (1 = Riz).
 */
export async function reachPaymentChoice(
  who: ReturnType<typeof person>,
  productNumber: number,
  quantity: number,
): Promise<void> {
  await who.say('catalogue');
  await who.say(String(productNumber));
  await who.say('commander');
  await who.say(String(quantity));
  await who.say('commander'); // valider le panier
  await who.say('Médina, Dakar, près du marché');
}
