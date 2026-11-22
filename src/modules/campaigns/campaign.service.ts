/**
 * AfriBot — service campagnes : pub ciblées CTWA + Broadcast (MODULE CAMPAGNES).
 *
 * RÈGLE META 1 : N'envoyer QU'à des contacts qui ont écrit en premier
 *   (fromMe = false dans ConversationLog) et qui n'ont pas répondu STOP.
 * RÈGLE META 2 : Hors fenêtre de 24 h, UNIQUEMENT un template Meta APPROUVÉ
 *   (`metaTemplateName`). Sans template approuvé, la campagne ne cible que
 *   les contacts dans la fenêtre de 24 h (message de service contrôlé).
 * RÈGLE META 3 : Respecter le rate limiting du tier actuel (envoi par lots
 *   horaires, reprise possible : POST /api/campaigns/:id/send).
 * RÈGLE META 4 : Surveiller le blockRate — si > 2 % → pause automatique.
 * RÈGLE META 5 : Ne JAMAIS acheter ou scraper des listes. Seuls les contacts
 *   organiques opt-in sont autorisés.
 *
 * Façade : le code vit dans des modules cohérents, ré-exportés ici pour que
 * les imports existants restent inchangés.
 *   - campaign.targeting.ts  : ciblage SQL
 *   - campaign.quality.ts    : score qualité / tier
 *   - campaign.ctwa.ts       : webhooks CTWA / statuts / ROI
 *   - campaign.lifecycle.ts  : création, liste, pause, stats
 *   - campaign.dispatch.ts   : prise en charge atomique + lots d'envoi
 */
export { checkQualityBeforeSend, getQualitySnapshot, tierFromRating } from './campaign.quality';
export { getEligibleContacts } from './campaign.targeting';
export { handleCTWAWebhook, handleStatusWebhook, trackCampaignConversion } from './campaign.ctwa';
export {
  createCampaign,
  defaultMerchantId,
  getCampaignById,
  getCampaignStats,
  listCampaigns,
  pauseCampaign,
} from './campaign.lifecycle';
export {
  claimCampaignForSending,
  runCampaignBatch,
  sendCampaign,
  setSendPauseForTests,
} from './campaign.dispatch';
