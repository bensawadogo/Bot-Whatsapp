/**
 * AfriBot — campagnes : envoi (prise en charge atomique puis lot horaire).
 *
 * RÈGLES META 2, 3 & 4 : template approuvé hors fenêtre 24 h, plafond horaire
 * du tier, blockRate surveillé (pause automatique au-delà du seuil).
 */
import { prisma } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { isMarketingOptedOut } from '../../shared/meta.compliance';
import { redactPhone } from '../../shared/phone';
import { messageSender, type TemplateMessage } from '../../shared/sender';
import { renderTemplate, type TemplateKey } from '../../shared/templates';
import { isWindowOnly, pauseCampaign, toCampaign } from './campaign.lifecycle';
import { checkQualityBeforeSend } from './campaign.quality';
import { ELIGIBLE_PAGE_SIZE, getEligibleContacts } from './campaign.targeting';
import type { Campaign, CampaignContactStatus, ClaimResult, SendResult } from './campaign.types';

/** Pause entre deux envois (ms) — évite les « spikes » de débit (2 s). */
const SEND_PAUSE_MS = 2_000;

/** Relecture du statut (pause manuelle / garde-fou) tous les N envois. */
const STATUS_CHECK_EVERY = 10;

const HOUR_MS = 60 * 60 * 1000;

/** Taux de blocage (%) au-delà duquel la campagne est pausée automatiquement. */
function maxBlockRate(): number {
  return config.campaigns.maxBlockRate;
}

/** Attente injectable (tests : remplacée par un no-op). */
let sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** @internal Tests uniquement : supprime la pause entre deux envois. */
export function setSendPauseForTests(fn: (ms: number) => Promise<void>): void {
  sleep = fn;
}

/** Lit les variables du template depuis le JSON stocké. */
function parseTemplateParams(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Prise en charge ATOMIQUE d'un envoi (compare-and-set) : DRAFT → ACTIVE
 * (premier lancement) ou PAUSED → ACTIVE (reprise). Un double clic ou deux
 * onglets ne peuvent lancer qu'UN seul envoi (count === 1).
 */
export async function claimCampaignForSending(id: string): Promise<ClaimResult> {
  const before = await prisma.campaign.findUnique({ where: { id } });
  if (!before) return { ok: false, status: 404, error: 'Campagne introuvable' };
  const from = before.status;
  if (from !== 'DRAFT' && from !== 'PAUSED') {
    return { ok: false, status: 409, error: `Campagne non envoyable (statut: ${from})` };
  }

  const claimed = await prisma.campaign.updateMany({
    where: { id, status: from },
    data: { status: 'ACTIVE', ...(from === 'DRAFT' && { sentAt: new Date() }) },
  });
  if (claimed.count !== 1) {
    return { ok: false, status: 409, error: 'Envoi déjà en cours pour cette campagne' };
  }

  const campaign = toCampaign({ ...before, status: 'ACTIVE' });
  if (from === 'DRAFT') {
    try {
      await materializeTargets(campaign);
    } catch (err) {
      // Échec du ciblage : la campagne redevient DRAFT (relançable), jamais bloquée ACTIVE
      await prisma.campaign.updateMany({ where: { id, status: 'ACTIVE' }, data: { status: 'DRAFT' } });
      throw err;
    }
  }
  return { ok: true, campaign };
}

/**
 * Fige la liste des destinataires (lignes CampaignContact PENDING) au premier
 * lancement, page par page (curseur SQL) — jamais toute la base en mémoire.
 */
async function materializeTargets(campaign: Campaign): Promise<void> {
  let afterPhone: string | undefined;
  let total = 0;
  for (;;) {
    const page = await getEligibleContacts(campaign.merchantId, campaign.targetSegment, {
      inWindowOnly: isWindowOnly(campaign),
      take: ELIGIBLE_PAGE_SIZE,
      afterPhone,
    });
    if (page.length === 0) break;
    await prisma.campaignContact.createMany({
      data: page.map((phone) => ({ campaignId: campaign.id, phoneNumber: phone })),
      skipDuplicates: true,
    });
    total += page.length;
    afterPhone = page[page.length - 1];
    if (page.length < ELIGIBLE_PAGE_SIZE) break;
  }
  await prisma.campaign.update({ where: { id: campaign.id }, data: { totalTargeted: total } });
}

/** Statut courant (relu en base : pause manuelle prise en compte). */
async function currentStatus(id: string): Promise<string | null> {
  const row = await prisma.campaign.findUnique({ where: { id }, select: { status: true } });
  return row?.status ?? null;
}

/** Repasse ACTIVE → PAUSED (fin de lot horaire, reprise possible). */
async function releaseToPaused(id: string): Promise<void> {
  await prisma.campaign.updateMany({ where: { id, status: 'ACTIVE' }, data: { status: 'PAUSED' } });
}

/**
 * Marque une ligne de suivi. `wamid` (identifiant du message renvoyé par
 * Evolution) est stocké avec le statut SENT, dans la même écriture : dès que
 * le contact est SENT, ses accusés Meta peuvent être rattachés.
 */
async function markContact(
  campaignId: string,
  phoneNumber: string,
  status: CampaignContactStatus,
  wamid?: string,
): Promise<void> {
  await prisma.campaignContact.update({
    where: { campaignId_phoneNumber: { campaignId, phoneNumber } },
    data: {
      status,
      ...(status === 'SENT' && { sentAt: new Date() }),
      ...(wamid !== undefined && { wamid }),
    },
  });
}

/** Construit l'envoi Cloud API du template approuvé (variables du corps). */
function buildTemplateMessage(campaign: Campaign, params: string[]): TemplateMessage {
  return {
    name: campaign.metaTemplateName ?? '',
    language: campaign.metaTemplateLanguage,
    category: 'MARKETING',
    components:
      params.length > 0 ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }] : [],
  };
}

/**
 * Exécute UN lot d'envoi d'une campagne déjà prise en charge (ACTIVE) :
 * contacts PENDING lus en SQL par paquets de 10, statut relu tous les 10
 * envois, plafond horaire du tier, blockRate surveillé. En fin de lot :
 * COMPLETED s'il ne reste rien, sinon PAUSED (relancer dans 1 h).
 */
export async function runCampaignBatch(campaign: Campaign): Promise<SendResult> {
  const result: SendResult = { sent: 0, blocked: 0, skipped: 0, paused: false, completed: false, reason: null };
  const campaignId = campaign.id;

  const quality = await checkQualityBeforeSend(campaign.merchantId);
  if (!quality.allowed) {
    await pauseCampaign(campaignId, quality.reason ?? 'score qualité insuffisant');
    return { ...result, paused: true, reason: quality.reason };
  }
  await prisma.campaign.update({ where: { id: campaignId }, data: { qualityScore: quality.rating } });

  // RÈGLE META 3 : plafond horaire glissant (une reprise immédiate ne le contourne pas)
  const sentLastHour = await prisma.campaignContact.count({
    where: { campaignId, sentAt: { gte: new Date(Date.now() - HOUR_MS) } },
  });
  let budget = Math.max(0, quality.hourlyLimit - sentLastHour);

  const params = parseTemplateParams(campaign.templateParams);
  const useTemplate = !isWindowOnly(campaign);
  const body = useTemplate ? '' : renderTemplate(campaign.templateKey as TemplateKey, params);
  if (!useTemplate && !body) {
    await pauseCampaign(campaignId, 'template introuvable ou vide');
    return { ...result, paused: true, reason: 'Template introuvable ou vide' };
  }

  while (budget > 0) {
    // Pause manuelle (dashboard) ou garde-fou : relu avant chaque paquet de 10
    if ((await currentStatus(campaignId)) !== 'ACTIVE') {
      return { ...result, paused: true, reason: 'Campagne mise en pause pendant l’envoi' };
    }

    const batch = await prisma.campaignContact.findMany({
      where: { campaignId, status: 'PENDING' },
      orderBy: { phoneNumber: 'asc' },
      take: Math.min(STATUS_CHECK_EVERY, budget),
      select: { phoneNumber: true },
    });
    if (batch.length === 0) break;

    const spent = await sendPacket(campaign, batch.map((row) => row.phoneNumber), { useTemplate, params, body }, result);
    if (spent === null) return result;
    budget -= spent;
  }

  await saveBlockRate(campaignId);
  const remaining = await prisma.campaignContact.count({ where: { campaignId, status: 'PENDING' } });
  if (remaining === 0) {
    await prisma.campaign.updateMany({ where: { id: campaignId, status: 'ACTIVE' }, data: { status: 'COMPLETED' } });
    result.completed = true;
  } else {
    await releaseToPaused(campaignId);
    result.paused = true;
    result.reason = `Limite horaire atteinte (${quality.hourlyLimit}/h) — ${remaining} contact(s) restant(s), relancez l’envoi dans 1 h.`;
  }

  logger.info(
    `Campagne « ${campaign.name} » : ${result.sent} envoyés, ${result.blocked} bloqués, ${result.skipped} ignorés`,
  );
  return result;
}

/** Contenu d'un envoi de lot (template Meta hors fenêtre ou texte rendu). */
interface SendPayload {
  useTemplate: boolean;
  params: string[];
  body: string;
}

/** Issue d'un envoi à un contact ('LOCKED' : déjà pris par un autre lot). */
type ContactOutcome = 'LOCKED' | 'OPTED_OUT' | 'SENT' | 'SKIPPED' | 'BLOCKED';

/**
 * Envoi à UN contact : verrou PENDING → SENDING (même si deux lots se
 * chevauchent, un numéro ne reçoit qu'un envoi), opt-out, envoi, marquage.
 */
async function sendToContact(campaign: Campaign, phone: string, payload: SendPayload): Promise<ContactOutcome> {
  const campaignId = campaign.id;
  const locked = await prisma.campaignContact.updateMany({
    where: { campaignId, phoneNumber: phone, status: 'PENDING' },
    data: { status: 'SENDING' },
  });
  if (locked.count !== 1) return 'LOCKED';

  if (await isMarketingOptedOut(phone)) {
    await markContact(campaignId, phone, 'OPTED_OUT');
    return 'OPTED_OUT';
  }

  try {
    const outcome = payload.useTemplate
      ? await messageSender.sendTemplateTracked(phone, buildTemplateMessage(campaign, payload.params))
      : await messageSender.trySendTextTracked(phone, payload.body);
    if (!outcome.delivered) {
      // Refus d'un garde-fou Meta (hors fenêtre, contenu) : pas un blocage client
      await markContact(campaignId, phone, 'SKIPPED');
      return 'SKIPPED';
    }
    await markContact(campaignId, phone, 'SENT', outcome.messageId);
    await prisma.campaign.update({ where: { id: campaignId }, data: { totalSent: { increment: 1 } } });
    return 'SENT';
  } catch (err) {
    logger.warn(`Envoi campagne impossible vers ${redactPhone(phone)} : ${String(err)}`);
    await markContact(campaignId, phone, 'BLOCKED');
    return 'BLOCKED';
  }
}

/**
 * Envoie un paquet de contacts. Retourne le budget horaire consommé, ou null
 * si la campagne vient d'être pausée (RÈGLE META 4 : blockRate > seuil).
 */
async function sendPacket(
  campaign: Campaign,
  phones: string[],
  payload: SendPayload,
  result: SendResult,
): Promise<number | null> {
  let spent = 0;
  for (const phone of phones) {
    const outcome = await sendToContact(campaign, phone, payload);
    if (outcome === 'LOCKED') continue;
    tally(result, outcome);
    if (outcome === 'SENT' || outcome === 'BLOCKED') spent += 1;
    if (outcome === 'OPTED_OUT') continue;

    const rate = exceededBlockRate(result);
    if (rate !== null) {
      await pauseCampaign(campaign.id, `${rate.toFixed(1)} % de blocage (seuil ${maxBlockRate()} %) — pause automatique`);
      await saveBlockRate(campaign.id);
      result.paused = true;
      result.reason = `BlockRate ${rate.toFixed(1)} %`;
      return null;
    }

    // Pause entre chaque message — pas de spike de débit.
    await sleep(SEND_PAUSE_MS);
  }
  return spent;
}

/** Reporte l'issue d'un envoi dans les compteurs du lot. */
function tally(result: SendResult, outcome: Exclude<ContactOutcome, 'LOCKED'>): void {
  if (outcome === 'SENT') result.sent += 1;
  else if (outcome === 'BLOCKED') result.blocked += 1;
  else result.skipped += 1;
}

/** Taux de blocage (%) du lot s'il dépasse le seuil (après assez d'essais), sinon null. */
function exceededBlockRate(result: SendResult): number | null {
  const attempts = result.sent + result.blocked;
  if (attempts < STATUS_CHECK_EVERY) return null;
  const rate = (result.blocked / attempts) * 100;
  return rate > maxBlockRate() ? rate : null;
}

/** Recalcule le taux de blocage sur l'ensemble de la campagne. */
async function saveBlockRate(campaignId: string): Promise<void> {
  const [sent, blocked] = await Promise.all([
    prisma.campaignContact.count({ where: { campaignId, sentAt: { not: null } } }),
    prisma.campaignContact.count({ where: { campaignId, status: 'BLOCKED' } }),
  ]);
  const blockRate = sent + blocked > 0 ? (blocked / (sent + blocked)) * 100 : 0;
  await prisma.campaign.update({ where: { id: campaignId }, data: { blockRate } });
}

/**
 * Lance (DRAFT) ou reprend (PAUSED) l'envoi d'une campagne : prise en charge
 * atomique puis un lot horaire. Un second appel concurrent est refusé.
 */
export async function sendCampaign(campaignId: string): Promise<SendResult | null> {
  const claim = await claimCampaignForSending(campaignId);
  if (!claim.ok) {
    if (claim.status === 404) return null;
    return { sent: 0, blocked: 0, skipped: 0, paused: false, completed: false, reason: claim.error };
  }
  return runCampaignBatch(claim.campaign);
}
