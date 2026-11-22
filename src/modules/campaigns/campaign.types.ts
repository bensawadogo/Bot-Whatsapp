/**
 * AfriBot — types du module campagnes (pub ciblées CTWA + Broadcast).
 *
 * RÈGLE META 1 : N'envoyer QU'à des contacts qui ont écrit en premier
 *   (fromMe = false dans ConversationLog) — jamais de cold-messaging.
 * RÈGLE META 2 : Utiliser uniquement des templates approuvés hors de la
 *   fenêtre de 24 h après le dernier message client.
 * RÈGLE META 3 : Respecter le rate limiting du tier actuel
 *   (Tier 0: 250/j | Tier 1: 1000/j | Tier 2: 10k/j).
 * RÈGLE META 4 : Surveiller le blockRate — si > 2 % → pause automatique.
 * RÈGLE META 5 : Ne JAMAIS acheter ou scraper des listes. Seuls les contacts
 *   organiques opt-in sont autorisés.
 */

/** Types de campagnes supportées. */
export type CampaignType = 'CTWA' | 'BROADCAST' | 'REACTIVATION';

/** Cycle de vie d'une campagne. */
export type CampaignStatus = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'COMPLETED';

/** Score qualité du numéro WhatsApp Business (Meta). */
export type QualityRating = 'GREEN' | 'YELLOW' | 'RED';

/** Segments de ciblage (dérivés de ConversationLog + Order). */
export type TargetSegment = 'ALL' | 'ACTIVE_30' | 'ACTIVE_90' | 'DORMANT' | 'NEW';

/**
 * Statut d'envoi d'un contact au sein d'une campagne.
 *  - SENDING   : verrou transitoire pendant l'appel Evolution (anti double envoi) ;
 *  - SKIPPED   : refusé par un garde-fou Meta (hors fenêtre 24 h, contenu…) ;
 *  - OPTED_OUT : le contact a répondu STOP entre le ciblage et l'envoi.
 */
export type CampaignContactStatus =
  | 'PENDING'
  | 'SENDING'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'REPLIED'
  | 'BLOCKED'
  | 'SKIPPED'
  | 'OPTED_OUT';

/** Tiers Meta de messagerie — déterminent les limites d'envoi. */
export type MessagingTier = 'TIER_0' | 'TIER_1' | 'TIER_2';

/** Vue applicative d'une campagne (miroir du modèle Prisma). */
export interface Campaign {
  id: string;
  merchantId: string;
  name: string;
  type: CampaignType;
  status: CampaignStatus;
  templateKey: string;
  templateParams: string;
  /** Nom d'un template Meta APPROUVÉ — null = campagne limitée à la fenêtre 24 h. */
  metaTemplateName: string | null;
  metaTemplateLanguage: string;
  targetSegment: TargetSegment;
  scheduledAt: Date | null;
  sentAt: Date | null;
  totalTargeted: number;
  totalSent: number;
  totalDelivered: number;
  totalRead: number;
  totalReplied: number;
  totalOrders: number;
  revenueGenerated: number;
  qualityScore: QualityRating;
  blockRate: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Résultat d'une vérification de qualité Meta avant envoi. */
export interface QualityCheck {
  rating: QualityRating;
  /** Envoi autorisé ? (RED → non ; YELLOW → limité selon config) */
  allowed: boolean;
  /** Raison du blocage / de la limitation (affichée au commerçant). */
  reason: string | null;
  /** Limite d'envois/heure conseillée selon le tier. */
  tier: MessagingTier;
  dailyLimit: number;
  hourlyLimit: number;
}

/** Résultat d'un lancement d'envoi (POST /api/campaigns/:id/send). */
export interface SendResult {
  sent: number;
  blocked: number;
  /** Refusés par un garde-fou Meta (fenêtre 24 h, contenu) ou désinscrits. */
  skipped: number;
  paused: boolean;
  /** true si plus aucun contact PENDING (campagne COMPLETED). */
  completed: boolean;
  reason: string | null;
}

/** Payload du webhook CTWA (arrivée d'un client depuis une pub Meta). */
export interface CTWAWebhook {
  phoneNumber: string;
  ctwaClid?: string | undefined;
  adId?: string | undefined;
  sourceId?: string | undefined;
}

/**
 * Accusé de statut d'un message sortant (événement Evolution `messages.update`).
 *  - SENT      : accepté par WhatsApp (SERVER_ACK) — déjà acquis à l'envoi, sans effet ;
 *  - DELIVERED : délivré sur l'appareil du client ;
 *  - READ      : lu (ou lecture d'un vocal / média : PLAYED) ;
 *  - FAILED    : échec de livraison — seulement journalisé (le blockRate reste
 *                alimenté par les erreurs d'envoi, jamais déduit des statuts).
 */
export type MessageDeliveryStatus = 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

/** Statut de message à appliquer : le contact est retrouvé par `messageId` (wamid). */
export interface MessageStatusWebhook {
  /** Identifiant du message WhatsApp (`CampaignContact.wamid`). */
  messageId: string;
  status: MessageDeliveryStatus;
}

/** Issue du traitement d'un statut (journalisation / tests). */
export type StatusWebhookOutcome = 'ADVANCED' | 'UNCHANGED' | 'UNKNOWN_MESSAGE' | 'FAILURE_LOGGED';

/** DTO de création d'une campagne (POST /api/campaigns). */
export interface CreateCampaignDto {
  name: string;
  type: CampaignType;
  templateKey: string;
  templateParams?: string | undefined;
  /** Nom d'un template Meta APPROUVÉ (obligatoire pour cibler hors fenêtre 24 h). */
  metaTemplateName?: string | undefined;
  metaTemplateLanguage?: string | undefined;
  targetSegment: TargetSegment;
  scheduledAt?: Date | undefined;
}

/** Résultat de création : la campagne, ou le motif du refus (400). */
export type CreateCampaignResult = { ok: true; campaign: Campaign } | { ok: false; error: string };

/** Résultat de la prise en charge atomique d'un envoi (anti double clic). */
export type ClaimResult = { ok: true; campaign: Campaign } | { ok: false; status: 404 | 409; error: string };

/** Ligne de l'historique des campagnes (dashboard). */
export interface CampaignListItem extends Campaign {
  /** Taux de lecture en % (totalRead / totalSent). */
  readRate: number;
  /** Taux de réponse en % (totalReplied / totalSent). */
  replyRate: number;
  /** ROI en FCFA : revenu généré par message envoyé. */
  roiPerSent: number;
}
