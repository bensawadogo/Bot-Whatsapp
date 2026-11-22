/**
 * AfriBot — campagnes : cycle de vie (création, liste, pause, stats).
 *
 * L'envoi proprement dit (prise en charge atomique + lots horaires) vit dans
 * campaign.dispatch.ts ; ce module ne dépend d'aucun autre module d'envoi.
 */
import type { Prisma } from '@prisma/client';

import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { SINGLE_TENANT_MERCHANT_ID } from '../../shared/tenant';
import { TEMPLATES } from '../../shared/templates';
import { countEligibleContacts, segmentRequiresTemplate } from './campaign.targeting';
import type { Campaign, CampaignListItem, CreateCampaignDto, CreateCampaignResult } from './campaign.types';

/** Reconvertisseur row Prisma → vue applicative Campaign. */
export function toCampaign(row: Prisma.CampaignGetPayload<Record<string, never>>): Campaign {
  return {
    id: row.id,
    merchantId: row.merchantId,
    name: row.name,
    type: row.type as Campaign['type'],
    status: row.status as Campaign['status'],
    templateKey: row.templateKey,
    templateParams: row.templateParams,
    metaTemplateName: row.metaTemplateName,
    metaTemplateLanguage: row.metaTemplateLanguage,
    targetSegment: row.targetSegment as Campaign['targetSegment'],
    scheduledAt: row.scheduledAt,
    sentAt: row.sentAt,
    totalTargeted: row.totalTargeted,
    totalSent: row.totalSent,
    totalDelivered: row.totalDelivered,
    totalRead: row.totalRead,
    totalReplied: row.totalReplied,
    totalOrders: row.totalOrders,
    revenueGenerated: row.revenueGenerated,
    qualityScore: row.qualityScore as Campaign['qualityScore'],
    blockRate: row.blockRate,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Une campagne sans template approuvé ne cible que la fenêtre 24 h. */
export function isWindowOnly(campaign: Pick<Campaign, 'metaTemplateName'>): boolean {
  return !campaign.metaTemplateName;
}

/** Liste toutes les campagnes (dashboard) avec taux et ROI. */
export async function listCampaigns(merchantId: string): Promise<CampaignListItem[]> {
  const rows = await prisma.campaign.findMany({
    where: { merchantId },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map((row) => {
    const c = toCampaign(row);
    return {
      ...c,
      readRate: c.totalSent > 0 ? Math.round((c.totalRead / c.totalSent) * 100) : 0,
      replyRate: c.totalSent > 0 ? Math.round((c.totalReplied / c.totalSent) * 100) : 0,
      roiPerSent: c.totalSent > 0 ? Math.round(c.revenueGenerated / c.totalSent) : 0,
    };
  });
}

/**
 * Crée une campagne DRAFT (template validé + volume cible calculé en SQL).
 * Refuse un segment hors fenêtre (DORMANT) sans template Meta approuvé.
 */
export async function createCampaign(merchantId: string, dto: CreateCampaignDto): Promise<CreateCampaignResult> {
  if (!(dto.templateKey in TEMPLATES)) {
    return { ok: false, error: `Template « ${dto.templateKey} » inconnu — choisissez un template de la liste` };
  }
  const metaTemplateName = dto.metaTemplateName?.trim() ? dto.metaTemplateName.trim() : null;
  if (!metaTemplateName && segmentRequiresTemplate(dto.targetSegment)) {
    return {
      ok: false,
      error:
        'Le segment DORMANT (> 90 jours) est hors fenêtre de 24 h : indiquez le nom d’un template Meta APPROUVÉ (metaTemplateName).',
    };
  }

  const totalTargeted = await countEligibleContacts(merchantId, dto.targetSegment, {
    inWindowOnly: !metaTemplateName,
  });
  const row = await prisma.campaign.create({
    data: {
      merchantId,
      name: dto.name,
      type: dto.type,
      status: 'DRAFT',
      templateKey: dto.templateKey,
      templateParams: dto.templateParams ?? '{}',
      metaTemplateName,
      metaTemplateLanguage: dto.metaTemplateLanguage ?? 'fr',
      targetSegment: dto.targetSegment,
      scheduledAt: dto.scheduledAt ?? null,
      totalTargeted,
    },
  });
  logger.info(
    `Campagne « ${row.name} » créée (${totalTargeted} contacts ciblés${metaTemplateName ? '' : ', fenêtre 24 h uniquement'})`,
  );
  return { ok: true, campaign: toCampaign(row) };
}

/** Met en pause une campagne DRAFT/ACTIVE (manuellement ou par garde-fou anti-ban). */
export async function pauseCampaign(id: string, reason: string): Promise<Campaign | null> {
  const result = await prisma.campaign.updateMany({
    where: { id, status: { in: ['DRAFT', 'ACTIVE'] } },
    data: { status: 'PAUSED' },
  });
  const row = await prisma.campaign.findUnique({ where: { id } });
  if (!row) return null;
  if (result.count === 1) logger.warn(`Campagne « ${row.name} » en pause : ${reason}`);
  return toCampaign(row);
}

/** Campagne par id. */
export async function getCampaignById(id: string): Promise<Campaign | null> {
  const row = await prisma.campaign.findUnique({ where: { id } });
  return row ? toCampaign(row) : null;
}

/** Stats détaillées d'une campagne (GET /api/campaigns/:id/stats). */
export async function getCampaignStats(id: string): Promise<{
  campaign: Campaign;
  contacts: { status: string; count: number }[];
} | null> {
  const campaign = await getCampaignById(id);
  if (!campaign) return null;
  const grouped = await prisma.campaignContact.groupBy({
    by: ['status'],
    where: { campaignId: id },
    _count: { _all: true },
  });
  return {
    campaign,
    contacts: grouped.map((g) => ({ status: g.status, count: g._count._all })),
  };
}

/** Merchant id par défaut (mono-commerçant) — utilisée par les routes. */
export function defaultMerchantId(): string {
  return SINGLE_TENANT_MERCHANT_ID;
}
