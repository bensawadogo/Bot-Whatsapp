/**
 * AfriBot — score qualité Meta & limites d'envoi (RÈGLES META 3 & 4).
 *
 * GET graph.facebook.com/{version}/{phoneNumberId}?fields=quality_rating
 * Identifiants lus via `config.meta` (META_PHONE_NUMBER_ID / META_ACCESS_TOKEN).
 */
import axios from 'axios';

import { config } from '../../config/env';
import { logger } from '../../config/logger';
import type { MessagingTier, QualityCheck, QualityRating } from './campaign.types';

/** Limite d'envois par tier Meta (RÈGLE META 3). */
const TIER_LIMITS: Record<MessagingTier, { daily: number; hourly: number }> = {
  TIER_0: { daily: 250, hourly: 10 },
  TIER_1: { daily: 1000, hourly: 40 },
  TIER_2: { daily: 10000, hourly: 400 },
};

/** Plafond horaire quand le score est JAUNE (prudence anti-ban). */
const YELLOW_HOURLY_CAP = 100;

/** Score qualité → tier de messagerie (approximation conservative). */
export function tierFromRating(rating: QualityRating): MessagingTier {
  return rating === 'RED' ? 'TIER_0' : 'TIER_1';
}

/** Lit le score qualité Meta ; GREEN sans identifiants, YELLOW si l'API échoue. */
async function fetchQualityRating(): Promise<QualityRating> {
  const { phoneNumberId, accessToken } = config.meta;
  if (!phoneNumberId || !accessToken) return 'GREEN';
  try {
    const response = await axios.get<{ quality_rating?: QualityRating }>(
      `${config.evolution.waBusinessUrl}/${config.evolution.waBusinessVersion}/${phoneNumberId}`,
      {
        params: { fields: 'quality_rating' },
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 10_000,
      },
    );
    const rating = response.data.quality_rating;
    return rating === 'RED' || rating === 'YELLOW' ? rating : 'GREEN';
  } catch (err) {
    logger.warn(`Score qualité Meta indisponible (prudence : traité comme JAUNE) : ${String(err)}`);
    return 'YELLOW';
  }
}

/**
 * Vérifie le score qualité Meta du numéro avant tout envoi.
 * Sans identifiants Meta (déploiement Evolution API seul) → GREEN conservateur ;
 * tout blocage observé pendant l'envoi (RÈGLE META 4) mettra la campagne en pause.
 */
export async function checkQualityBeforeSend(merchantId: string): Promise<QualityCheck> {
  void merchantId;
  const rating = await fetchQualityRating();

  const tier = tierFromRating(rating);
  const limits = TIER_LIMITS[tier];
  const hourlyLimit = Math.min(limits.hourly, config.campaigns.rateLimitPerHour);

  if (rating === 'RED') {
    return {
      rating,
      allowed: false,
      reason:
        'Score qualité ROUGE : campagnes bloquées. Améliorez la qualité de vos messages (lecture/réponse) avant de réessayer.',
      tier,
      dailyLimit: limits.daily,
      hourlyLimit: 0,
    };
  }

  if (rating === 'YELLOW' && config.campaigns.pauseOnYellow) {
    return {
      rating,
      allowed: false,
      reason: 'Score JAUNE et CAMPAIGN_PAUSE_ON_YELLOW=true : envoi refusé. Ciblez vos clients actifs.',
      tier,
      dailyLimit: limits.daily,
      hourlyLimit,
    };
  }

  return {
    rating,
    allowed: true,
    reason: rating === 'YELLOW' ? `Score JAUNE : envoi limité à ${YELLOW_HOURLY_CAP} contacts cette heure.` : null,
    tier,
    dailyLimit: limits.daily,
    hourlyLimit: rating === 'YELLOW' ? Math.min(hourlyLimit, YELLOW_HOURLY_CAP) : hourlyLimit,
  };
}

/** Score qualité actuel + tier + limites (GET /api/campaigns/quality). */
export async function getQualitySnapshot(merchantId: string): Promise<QualityCheck> {
  return checkQualityBeforeSend(merchantId);
}
