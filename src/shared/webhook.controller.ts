/**
 * AfriBot — contrôleur de webhooks entrants.
 *
 * Reçoit les événements d'Evolution API (messages Cloud API Meta officiels),
 * valide la signature, extrait les données minimales puis délègue au
 * ConversationRouter. Le traitement est asynchrone : on répond 200 tout de
 * suite pour que Meta ne re-tool pas le webhook (sinon retries + délais).
 *
 * Découpage : handlers par événement → webhook.handlers.ts ; signature HMAC
 * et comparaison du token Meta → webhook.security.ts. Ce fichier ne garde que
 * le routage HTTP.
 *
 * Événements Evolution traités : `messages.upsert` (messages entrants) et
 * `messages.update` (accusés délivré / lu des campagnes).
 *
 * GET /webhook : vérification initiale du webhook Meta (hub.challenge).
 */
import { Router, type Request, type Response } from 'express';

import { config } from '../config/env';
import { logger } from '../config/logger';
import type { CinetPayWebhook, FedaPayWebhook } from '../modules/payments/payment.types';
import {
  evolutionStatusEnvelopeSchema,
  evolutionWebhookPayloadSchema,
  extractMessage,
  handleIncomingMessage,
  handleMessageStatusUpdates,
  handlePaymentWebhook,
  parseMessageStatusUpdates,
} from './webhook.handlers';
import { claimIncomingMessage, releaseIncomingMessage } from './webhook.dedupe';
import { constantTimeCompare, isValidSignature } from './webhook.security';

export { evolutionWebhookPayloadSchema, type EvolutionWebhookPayload } from './webhook.handlers';

export const webhookRouter: Router = Router();

// ---------------------------------------------------------------------------
// GET /webhook — vérification initiale du webhook par Meta
// Meta appelle GET ?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...
// On répond avec le challenge en texte brut si le token correspond.
// ---------------------------------------------------------------------------

webhookRouter.get('/', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'] as string | undefined;
  const token = req.query['hub.verify_token'] as string | undefined;
  const challenge = req.query['hub.challenge'] as string | undefined;

  if (mode === 'subscribe' && constantTimeCompare(token, config.evolution.metaVerifyToken) && challenge) {
    logger.info('Vérification du webhook Meta réussie (hub.challenge)');
    res.status(200).type('text/plain').send(challenge);
    return;
  }

  logger.warn('Vérification du webhook Meta refusée (token ou mode invalide)');
  res.status(403).json({ error: 'Vérification refusée' });
});

// ---------------------------------------------------------------------------
// Route principale — POST /webhook/messages (monté sous /webhook par index.ts)
// ---------------------------------------------------------------------------

webhookRouter.post('/messages', async (req: Request, res: Response) => {
  // Guard : req.body doit être un Buffer (produit par express.raw() dans index.ts)
  if (!Buffer.isBuffer(req.body)) {
    res.status(400).json({ error: 'Corps de requête invalide' });
    return;
  }

  // req.body est un Buffer grâce à express.raw() — HMAC calculé sur le corps BRUT
  const bodyString = (req.body as Buffer).toString('utf-8');

  const signature = req.header('x-evolution-signature');
  if (!isValidSignature(bodyString, signature)) {
    logger.warn('Webhook refusé : signature invalide');
    res.status(401).json({ error: 'Signature invalide' });
    return;
  }

  // Signature validée → parsing du JSON une seule fois
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyString) as unknown;
  } catch {
    logger.warn('Webhook refusé : JSON invalide');
    res.status(400).json({ error: 'JSON invalide' });
    return;
  }

  const eventType = (parsedBody as { event?: unknown }).event;

  // Statuts des messages sortants (délivré / lu) → stats des campagnes
  if (eventType === 'messages.update') {
    handleStatusEvent(parsedBody, res);
    return;
  }

  // Filtrage rapide des événements qui ne sont pas des messages entrants
  if (eventType !== 'messages.upsert') {
    res.status(200).json({ received: true, processed: false });
    return;
  }

  // Validation Zod stricte du payload messages.upsert
  const parsedPayload = evolutionWebhookPayloadSchema.safeParse(parsedBody);
  if (!parsedPayload.success) {
    // Payload incompris : 200 quand même (Meta re-tool le webhook en cas d'erreur)
    logger.warn(`Webhook messages.upsert au format inattendu : ${parsedPayload.error.message}`);
    res.status(200).json({ received: true, processed: false });
    return;
  }

  // Validation de l’identité de l’instance Evolution API (défense en profondeur)
  if (parsedPayload.data.instance !== config.evolution.instanceName) {
    logger.warn(`Webhook refusé : instance "${parsedPayload.data.instance}" ≠ "${config.evolution.instanceName}"`);
    res.status(403).json({ error: 'Instance invalide' });
    return;
  }

  const message = extractMessage(parsedPayload.data);
  if (!message) {
    // Événement sans message traitable : OK pour Meta, pas de traitement
    res.status(200).json({ received: true, processed: false });
    return;
  }

  // Rejeu du même événement (retry Evolution / Meta) : traité UNE seule fois.
  const messageId = parsedPayload.data.data.key.id;
  if (!(await claimIncomingMessage(messageId))) {
    logger.info(`Webhook en doublon ignoré (message ${messageId})`);
    res.status(200).json({ received: true, processed: false, duplicate: true });
    return;
  }

  // Historique, journal 24 h, attribution CTWA, routage (voir webhook.handlers.ts)
  try {
    await handleIncomingMessage(parsedBody, message);
  } catch (err) {
    // Échec : on libère la réservation pour que le nouvel essai ne soit pas pris pour un doublon,
    // et on répond 500 pour qu'Evolution / Meta réessaie.
    logger.error(`Webhook messages.upsert : traitement échoué (message ${messageId}) : ${String(err)}`);
    await releaseIncomingMessage(messageId);
    res.status(500).json({ error: 'Traitement impossible' });
    return;
  }

  res.status(200).json({ received: true, processed: true });
});

/**
 * Événement Evolution `messages.update` (accusés de statut). Signature déjà
 * vérifiée sur le corps brut par l'appelant. Réponse 200 immédiate, puis
 * traitement en tâche de fond : aucune exception ne remonte à Evolution.
 */
function handleStatusEvent(parsedBody: unknown, res: Response): void {
  const envelope = evolutionStatusEnvelopeSchema.safeParse(parsedBody);
  if (!envelope.success) {
    logger.warn(`Webhook messages.update au format inattendu : ${envelope.error.message}`);
    res.status(200).json({ received: true, processed: false });
    return;
  }

  // Même contrôle d'instance que pour messages.upsert
  if (envelope.data.instance !== config.evolution.instanceName) {
    logger.warn(`Webhook refusé : instance "${envelope.data.instance}" ≠ "${config.evolution.instanceName}"`);
    res.status(403).json({ error: 'Instance invalide' });
    return;
  }

  const updates = parseMessageStatusUpdates(envelope.data.data);
  res.status(200).json({ received: true, processed: updates.length > 0 });
  if (updates.length === 0) return;

  void handleMessageStatusUpdates(updates).catch((err: unknown) => {
    logger.error(`Traitement des statuts de messages échoué : ${String(err)}`);
  });
}

// ---------------------------------------------------------------------------
// POST /webhook/payment — callbacks CinetPay / FedaPay (confirmations paiement)
// ---------------------------------------------------------------------------
// Monté sous /webhook par index.ts → POST /webhook/payment
// Aucun auth HTTP : la sécurité repose sur verifyPayment() (re-vérification
// auprès du fournisseur) dans PaymentModule.handleWebhook — on ne fait JAMAIS
// confiance au webhook fournisseur seul (defence-in-depth).

webhookRouter.post('/payment', async (req: Request, res: Response) => {
  let body: CinetPayWebhook | FedaPayWebhook = req.body;
  if (Buffer.isBuffer(body)) {
    try {
      body = JSON.parse(body.toString('utf-8')) as CinetPayWebhook | FedaPayWebhook;
    } catch {
      res.status(400).json({ error: 'JSON invalide' });
      return;
    }
  }

  if (!body || typeof body !== 'object') {
    res.status(400).json({ error: 'Payload invalide' });
    return;
  }

  res.status(200).json({ received: true });

  // Traitement asynchrone (réponse immédiate — évite les timeouts du fournisseur)
  handlePaymentWebhook(body);
});
