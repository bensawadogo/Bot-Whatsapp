/**
 * AfriBot — webhooks : handlers par type d'événement.
 *
 * Le contrôleur (webhook.controller.ts) ne garde que le routage HTTP, la
 * vérification de signature et les réponses ; la logique métier des
 * événements (message entrant Evolution API, attribution CTWA, callback
 * paiement) vit ici.
 */
import { z } from 'zod';

import { logger } from '../config/logger';
import { handleCTWAWebhook, handleStatusWebhook } from '../modules/campaigns/campaign.service';
import type { MessageDeliveryStatus, MessageStatusWebhook } from '../modules/campaigns/campaign.types';
import { PaymentModule } from '../modules/payments/payment.module';
import type { CinetPayWebhook, FedaPayWebhook } from '../modules/payments/payment.types';
import { conversationRouter } from './conversation.router';
import { history } from './history';
import { logConversation } from './meta.compliance';
import { redactPhone } from './phone';
import { cancelSmsFallbacks, markSmsFallbackRead } from './sms/sms.fallback';

// ---------------------------------------------------------------------------
// Schéma Zod du payload "messages.upsert" Evolution API (sous-ensemble utilisé)
// ---------------------------------------------------------------------------

export const evolutionWebhookPayloadSchema = z.object({
  event: z.literal('messages.upsert'),
  instance: z.string().min(1),
  data: z.object({
    key: z.object({
      remoteJid: z.string().min(1),
      fromMe: z.boolean(),
      id: z.string().min(1),
    }),
    pushName: z.string().optional(),
    messageType: z.string().min(1),
    // Le texte peut arriver sous plusieurs formes selon la version d'Evolution
    // API : content (champ simplifié) ou message.conversation /
    // message.extendedTextMessage.text (format Cloud API brut).
    content: z.string().optional(),
    message: z
      .object({
        conversation: z.string().optional(),
        extendedTextMessage: z.object({ text: z.string() }).optional(),
      })
      .optional(),
  }),
});
export type EvolutionWebhookPayload = z.infer<typeof evolutionWebhookPayloadSchema>;

// ---------------------------------------------------------------------------
// Détection CTWA — arrivée d'un client depuis une pub Facebook/Instagram
// ---------------------------------------------------------------------------

interface CtwaReferral {
  phoneNumber: string;
  ctwaClid?: string | undefined;
  adId?: string | undefined;
  sourceId?: string | undefined;
}

/**
 * Extrait les données CTWA du payload brut Evolution API si présentes :
 * `referral.source_type === "ad"` + `referral.ctwa_clid`. La structure peut
 * varier selon la version d'Evolution API (data.referral ou
 * data.context.referral) — on sonde les deux emplacements de manière sûre.
 */
function extractCtwaReferral(rawBody: unknown, phone: string): CtwaReferral | null {
  const data = (rawBody as { data?: Record<string, unknown> }).data;
  if (!data) return null;
  const referral =
    (data.referral as Record<string, unknown> | undefined) ??
    ((data.context as Record<string, unknown> | undefined)?.referral as
      | Record<string, unknown>
      | undefined);
  if (!referral || referral.source_type !== 'ad') return null;

  return {
    phoneNumber: phone,
    ctwaClid: typeof referral.ctwa_clid === 'string' ? referral.ctwa_clid : undefined,
    adId: typeof referral.ad_id === 'string' ? referral.ad_id : undefined,
    sourceId: typeof referral.source_id === 'string' ? referral.source_id : undefined,
  };
}

// ---------------------------------------------------------------------------
// Extraction minimale du message
// ---------------------------------------------------------------------------

export interface IncomingMessage {
  phone: string;
  text: string;
  type: string;
}

export function extractMessage(payload: EvolutionWebhookPayload): IncomingMessage | null {
  // Ignore les messages émis par le bot lui-même
  if (payload.data.key.fromMe) return null;
  // Ne traite que les messages de conversation individuelle (pas les groupes)
  if (payload.data.key.remoteJid.endsWith('@g.us')) return null;

  const text =
    payload.data.content ??
    payload.data.message?.conversation ??
    payload.data.message?.extendedTextMessage?.text ??
    '';

  return {
    phone: payload.data.key.remoteJid.replace('@s.whatsapp.net', ''),
    text,
    type: payload.data.messageType,
  };
}

// ---------------------------------------------------------------------------
// Handler — message entrant (texte / média / interactif)
// ---------------------------------------------------------------------------

/**
 * Traite un message entrant validé : historique, journal durable (attendu),
 * attribution CTWA puis routage conversationnel en tâche de fond. Résout dès
 * que le journal est écrit : le contrôleur répond alors 200 immédiatement.
 */
export async function handleIncomingMessage(parsedBody: unknown, message: IncomingMessage): Promise<void> {
  // Historique conversationnel (utilisé par l'escalade Chatwoot — Phase 3)
  void history
    .append(message.phone, { fromMe: false, text: message.text.slice(0, 1000), type: message.type })
    .catch((err: unknown) => {
      logger.warn(`Historique entrant non enregistré pour ${redactPhone(message.phone)} : ${String(err)}`);
    });

  // Le journal durable ouvre la fenêtre de service 24 h. Il est attendu
  // avant le routage afin qu'enforceOptIn() voie immédiatement le message entrant.
  await logConversation({ phone: message.phone, fromMe: false, text: message.text, type: message.type });

  // Le client écrit : il a ouvert WhatsApp et vu nos messages précédents →
  // plus de relais SMS pour eux (messages envoyés AVANT ce message entrant).
  void cancelSmsFallbacks(message.phone, 'le client a répondu sur WhatsApp', { before: new Date() }).catch(
    (err: unknown) => {
      logger.warn(`Annulation des relais SMS impossible (${redactPhone(message.phone)}) : ${String(err)}`);
    },
  );

  // Attribution CTWA (MODULE CAMPAGNES) : si le client arrive d'une pub
  // Meta (referral.source_type === "ad"), on marque le contact de campagne
  // et on envoie le flow d'accueil CTWA. La fenêtre gratuite de 72 h est
  // automatiquement ouverte par Meta — le client a initié la conversation.
  const ctwa = extractCtwaReferral(parsedBody, message.phone);
  if (ctwa) {
    logger.info(`Client ${redactPhone(message.phone)} arrivé via une pub Meta (CTWA)`);
    void handleCTWAWebhook(ctwa).catch((err: unknown) => {
      logger.warn(`Traitement CTWA échoué pour ${redactPhone(message.phone)} : ${String(err)}`);
    });
  }

  // Traitement asynchrone : réponse HTTP immédiate, le router continue en tâche de fond
  // (il sérialise lui-même les messages d'un même numéro : voir ConversationRouter.route).
  void conversationRouter
    .route(message.phone, message.text, message.type)
    .catch((err: unknown) => {
      logger.error(`Erreur de traitement du message de ${redactPhone(message.phone)} : ${String(err)}`);
    });
}

// ---------------------------------------------------------------------------
// Statuts de messages — événement Evolution API "messages.update"
// ---------------------------------------------------------------------------

/**
 * ATTENTION — FORMES NON VÉRIFIÉES SUR UN ÉVÉNEMENT DE PRODUCTION.
 *
 * Les formes de payload `messages.update` acceptées ci-dessous viennent de la
 * DOCUMENTATION d'Evolution API (et du comportement Baileys-like décrit
 * dedans). Aucune n'a été confrontée à un vrai événement reçu de notre
 * instance. Le parseur est donc volontairement TOLÉRANT (plusieurs formes,
 * tout le reste ignoré sans erreur) ; à confirmer avec un vrai webhook avant
 * de se fier aux compteurs délivré / lu des campagnes.
 *
 * Formes acceptées (objet unique OU tableau d'objets dans `data`) :
 *  - identifiant : `data.keyId`, sinon `data.key.id`, sinon `data.messageId`
 *    (par ordre de préférence : chez Evolution `keyId` est l'identifiant
 *    WhatsApp du message, `messageId` peut être un identifiant interne) ;
 *  - statut (chaîne, insensible à la casse) : SERVER_ACK / sent → SENT,
 *    DELIVERY_ACK / delivered → DELIVERED, READ / read / PLAYED → READ,
 *    ERROR / FAILED → FAILED ; tout autre statut (PENDING, nombre…) est ignoré ;
 *  - ignorés : `fromMe === false` (accusé d'un message entrant), groupes
 *    (`@g.us`), élément sans identifiant ou sans statut reconnu.
 */
export const evolutionStatusEnvelopeSchema = z.object({
  event: z.literal('messages.update'),
  instance: z.string().min(1),
  data: z.unknown(),
});

/** Champ optionnel dont une valeur malformée est ignorée (jamais une erreur). */
const lenientString = z.string().min(1).optional().catch(undefined);
const lenientBoolean = z.boolean().optional().catch(undefined);

const statusItemSchema = z.object({
  keyId: lenientString,
  messageId: lenientString,
  remoteJid: lenientString,
  fromMe: lenientBoolean,
  status: z.string().optional().catch(undefined),
  key: z
    .object({ id: lenientString, remoteJid: lenientString, fromMe: lenientBoolean })
    .optional()
    .catch(undefined),
});

const STATUS_ALIASES = new Map<string, MessageDeliveryStatus>([
  ['SERVER_ACK', 'SENT'],
  ['SENT', 'SENT'],
  ['DELIVERY_ACK', 'DELIVERED'],
  ['DELIVERED', 'DELIVERED'],
  ['READ', 'READ'],
  ['PLAYED', 'READ'],
  ['ERROR', 'FAILED'],
  ['FAILED', 'FAILED'],
]);

/** Plafond d'éléments traités par événement (corps déjà authentifié par HMAC). */
const MAX_STATUS_ITEMS = 200;

/**
 * Extrait les statuts exploitables du champ `data` d'un `messages.update`.
 * Ne lève jamais : tout élément incompris est ignoré.
 */
export function parseMessageStatusUpdates(data: unknown): MessageStatusWebhook[] {
  const items: unknown[] = Array.isArray(data) ? data.slice(0, MAX_STATUS_ITEMS) : [data];
  const updates: MessageStatusWebhook[] = [];

  for (const raw of items) {
    const parsed = statusItemSchema.safeParse(raw);
    if (!parsed.success) continue;
    const item = parsed.data;

    const fromMe = item.fromMe ?? item.key?.fromMe;
    if (fromMe === false) continue;
    const jid = item.remoteJid ?? item.key?.remoteJid;
    if (jid?.endsWith('@g.us')) continue;

    const messageId = item.keyId ?? item.key?.id ?? item.messageId;
    const status = item.status === undefined ? undefined : STATUS_ALIASES.get(item.status.trim().toUpperCase());
    if (messageId === undefined || status === undefined) continue;

    updates.push({ messageId, status });
  }
  return updates;
}

/**
 * Applique les statuts en tâche de fond (la réponse HTTP est déjà partie).
 * Aucune exception ne remonte : chaque statut est isolé et journalisé.
 */
export async function handleMessageStatusUpdates(updates: MessageStatusWebhook[]): Promise<void> {
  await Promise.all(
    updates.map(async (update) => {
      try {
        await handleStatusWebhook(update);
      } catch (err) {
        logger.warn(`Statut de message ${update.status} non appliqué (${update.messageId}) : ${String(err)}`);
      }
      // Relais SMS : un message transactionnel lu (READ / PLAYED) n'est plus relayé.
      if (update.status === 'READ') {
        try {
          await markSmsFallbackRead(update.messageId);
        } catch (err) {
          logger.warn(`Lecture non appliquée au relais SMS (${update.messageId}) : ${String(err)}`);
        }
      }
    }),
  );
}

// ---------------------------------------------------------------------------
// Handler — callbacks paiement CinetPay / FedaPay
// ---------------------------------------------------------------------------

/**
 * Traitement asynchrone d'un callback paiement (réponse HTTP déjà envoyée —
 * évite les timeouts du fournisseur). Aucune confiance dans le webhook seul :
 * PaymentModule.handleWebhook re-vérifie auprès du fournisseur (verifyPayment).
 */
export function handlePaymentWebhook(body: CinetPayWebhook | FedaPayWebhook): void {
  void Promise.resolve()
    .then(() => {
      const paymentModule = new PaymentModule();
      return paymentModule.handleWebhook(body);
    })
    .catch((err: unknown) => {
      logger.error(`Webhook paiement : ${String(err)}`);
    });
}
