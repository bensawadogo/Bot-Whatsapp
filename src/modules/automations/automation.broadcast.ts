/**
 * AfriBot — automatisations n8n : broadcast promotionnel aux contacts opt-in.
 *
 * n8n ne reçoit JAMAIS la liste des numéros et n'envoie RIEN lui-même : il
 * lance, à l'heure prévue, une campagne que le commerçant a CRÉÉE et
 * PLANIFIÉE au dashboard (`scheduledAt`). L'envoi passe par le moteur de
 * campagnes existant, qui applique toutes les règles Meta :
 *   1. opt-in strict (le client a écrit en premier) + exclusion des STOP ;
 *   2. hors fenêtre 24 h : template Meta approuvé uniquement ;
 *   3. plafond horaire du tier, pause de 2 s entre messages ;
 *   4. blockRate surveillé (pause automatique), score qualité vérifié.
 *
 * Seules les campagnes DRAFT sont lancées : une campagne en pause (manuelle,
 * score qualité, blockRate ou fin de lot horaire) se reprend depuis le
 * dashboard — n8n ne peut pas lever un garde-fou anti-ban.
 */
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import {
  claimCampaignForSending,
  defaultMerchantId,
  getCampaignById,
  runCampaignBatch,
} from '../campaigns/campaign.service';
import { countEligibleContacts } from '../campaigns/campaign.targeting';
import type { TargetSegment } from '../campaigns/campaign.types';

/** Types de campagnes qu'une automatisation peut lancer (pas CTWA : piloté par les pubs). */
export const LAUNCHABLE_CAMPAIGN_TYPES = ['BROADCAST', 'REACTIVATION'] as const;

/** Taille de l'audience éligible (aucun numéro exposé). */
export interface BroadcastAudience {
  segment: TargetSegment;
  windowOnly: boolean;
  count: number;
}

/** Campagne planifiée arrivée à échéance. */
export interface DueCampaign {
  id: string;
  name: string;
  type: string;
  targetSegment: string;
  scheduledAt: string;
  totalTargeted: number;
  usesApprovedTemplate: boolean;
}

/** Résultat d'un lancement (POST /api/n8n/campaigns/:id/launch). */
export type LaunchResult =
  | { ok: true; campaignId: string }
  | { ok: false; status: 404 | 409; error: string };

/**
 * Nombre de contacts éligibles : opt-in prouvé, NON désinscrits (STOP),
 * filtrés par segment ; `windowOnly` = uniquement la fenêtre 24 h (campagne
 * sans template approuvé).
 */
export async function getBroadcastAudience(segment: TargetSegment, windowOnly: boolean): Promise<BroadcastAudience> {
  const count = await countEligibleContacts(defaultMerchantId(), segment, { inWindowOnly: windowOnly });
  return { segment, windowOnly, count };
}

/** Campagnes DRAFT planifiées dont l'heure est passée (les plus anciennes d'abord). */
export async function listDueCampaigns(now: Date = new Date()): Promise<DueCampaign[]> {
  const rows = await prisma.campaign.findMany({
    where: {
      merchantId: defaultMerchantId(),
      status: 'DRAFT',
      type: { in: [...LAUNCHABLE_CAMPAIGN_TYPES] },
      scheduledAt: { not: null, lte: now },
    },
    orderBy: { scheduledAt: 'asc' },
    take: 20,
  });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    targetSegment: row.targetSegment,
    scheduledAt: (row.scheduledAt ?? now).toISOString(),
    totalTargeted: row.totalTargeted,
    usesApprovedTemplate: Boolean(row.metaTemplateName),
  }));
}

/**
 * Lance une campagne planifiée : DRAFT, type autorisé, échéance passée. La
 * prise en charge est atomique (deux exécutions n8n ne lancent qu'un envoi) ;
 * le lot part en arrière-plan, la réponse n'attend pas.
 */
export async function launchDueCampaign(id: string, now: Date = new Date()): Promise<LaunchResult> {
  const campaign = await getCampaignById(id);
  if (!campaign || campaign.merchantId !== defaultMerchantId()) {
    return { ok: false, status: 404, error: 'Campagne introuvable' };
  }
  if (!(LAUNCHABLE_CAMPAIGN_TYPES as readonly string[]).includes(campaign.type)) {
    return { ok: false, status: 409, error: `Type ${campaign.type} non lançable par une automatisation` };
  }
  if (campaign.status !== 'DRAFT') {
    return {
      ok: false,
      status: 409,
      error: `Campagne non lançable (statut: ${campaign.status}) — reprise uniquement depuis le dashboard`,
    };
  }
  if (!campaign.scheduledAt || campaign.scheduledAt > now) {
    return { ok: false, status: 409, error: 'Campagne non planifiée ou pas encore à échéance' };
  }

  const claim = await claimCampaignForSending(id);
  if (!claim.ok) return { ok: false, status: claim.status === 404 ? 404 : 409, error: claim.error };

  setImmediate(() => {
    runCampaignBatch(claim.campaign).catch((err: unknown) => {
      logger.error(`Envoi campagne ${id} (lancé par n8n) échoué : ${String(err)}`);
    });
  });
  logger.info(`Campagne « ${campaign.name} » lancée par l'automatisation n8n`);
  return { ok: true, campaignId: id };
}
