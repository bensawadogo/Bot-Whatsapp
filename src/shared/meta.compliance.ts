/**
 * AfriBot — conformité Meta WhatsApp Business (MODULE 5.1).
 *
 * Règles implémentées (Meta Business Messaging Policy, 2026) :
 *
 * 1. FENÊTRE DE SERVICE 24 h — après un message CLIENT, on dispose de 24 h
 *    pour lui répondre librement (gratuit). Hors fenêtre : seuls les templates
 *    pré-approuvés sont autorisés (payants). Voir `checkWindowCompliance()`.
 * 2. OPT-IN — on ne peut jamais envoyer le PREMIER message à un numéro qui ne
 *    nous a jamais écrit (hors template approuvé). Voir `enforceOptIn()`.
 * 3. CONTENU — les messages de service ne doivent pas être promotionnels
 *    (catégorie MARKETING = coût + risque de ban) ; corps limité à 1028
 *    caractères, pas de raccourcisseurs d'URL, pas de contenu sensible.
 *    Voir `checkMessageCompliance()`.
 *
 * Source de vérité : table `conversation_logs` (PostgreSQL, durable) —
 * l'historique Redis (TTL 30 min) ne suffit pas à prouver l'opt-in.
 * Un cache dérivé dans Redis (clé compliance:window:{phone}, TTL 24 h)
 * mémorise le dernier message CLIENT pour éviter une requête DB par envoi.
 */
import { logger } from '../config/logger';
import { config } from '../config/env';
import { configService } from './config.service';
import { normalizePhone, samePhone } from './phone';
import { isRegisteredLivreur } from '../modules/delivery/delivery.service';

/**
 * Implémentation répartie en trois fichiers ; ce module reste le point
 * d'entrée UNIQUE pour les consommateurs :
 *   meta.content.ts  contrôle du contenu (longueur, URL raccourcies, promo, sensible)
 *   meta.window.ts   fenêtre 24 h, opt-in, journal des conversations
 *   meta.optout.ts   opt-out marketing (STOP)
 */
export { MAX_BODY_LENGTH, checkMessageCompliance, type ComplianceResult, type ContentKind } from './meta.content';
export {
  SERVICE_WINDOW_MS,
  normalize,
  enforceOptIn,
  checkWindowCompliance,
  logConversation,
  type WindowStatus,
  type WindowStatusValue,
  type ConversationLogInput,
} from './meta.window';
export { isMarketingOptedOut, handleOptOutKeyword } from './meta.optout';

/**
 * Le numéro est-il un destinataire INTERNE (équipe du commerçant), dispensé
 * d'opt-in et de fenêtre 24 h ? Sont internes :
 *  - le numéro du commerçant (MERCHANT_PHONE du .env) ;
 *  - le numéro de notification configuré au dashboard (merchantNotifPhone) ;
 *  - un livreur ACTIF enregistré par le commerçant.
 * Comparaison normalisée (« +221 77… » = « 22177… »). Ne throw jamais.
 */
export async function isInternalRecipient(phone: string): Promise<boolean> {
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  if (samePhone(normalized, config.merchant.phone)) return true;
  try {
    const notifyPhone = await configService.getNotifyPhone();
    if (samePhone(normalized, notifyPhone)) return true;
  } catch (err) {
    logger.warn(`isInternalRecipient : numéro de notification illisible : ${String(err)}`);
  }
  return isRegisteredLivreur(normalized);
}
