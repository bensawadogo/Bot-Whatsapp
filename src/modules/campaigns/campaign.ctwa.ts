/**
 * AfriBot — campagnes : webhooks CTWA / statuts Meta et attribution ROI.
 */
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { shortRef } from '../../shared/format';
import { normalizePhone, redactPhone } from '../../shared/phone';
import { messageSender } from '../../shared/sender';
import type { CTWAWebhook, MessageStatusWebhook, StatusWebhookOutcome } from './campaign.types';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Traite l'arrivée d'un client via une pub Facebook/Instagram (CTWA) :
 * marque le contact de la campagne la plus récente (ctwaClid, isFromCtwa)
 * puis envoie le flow d'accueil CTWA personnalisé. La fenêtre de service 24 h
 * est ouverte par Meta (le client a initié la conversation via la pub).
 */
export async function handleCTWAWebhook(payload: CTWAWebhook): Promise<void> {
  const phone = normalizePhone(payload.phoneNumber);
  if (!phone) return;

  const since = new Date(Date.now() - 30 * DAY_MS);
  const contact = await prisma.campaignContact.findFirst({
    where: { phoneNumber: phone, sentAt: { gte: since } },
    orderBy: { sentAt: 'desc' },
  });

  if (contact) {
    await prisma.campaignContact.update({
      where: { id: contact.id },
      data: {
        isFromCtwa: true,
        ...(payload.ctwaClid !== undefined && { ctwaClid: payload.ctwaClid }),
        status: 'REPLIED',
        repliedAt: new Date(),
      },
    });
    await prisma.campaign.update({
      where: { id: contact.campaignId },
      data: { totalReplied: { increment: 1 } },
    });
  }

  const welcome = [
    '👋 Bonjour ! J’ai vu que vous avez cliqué sur notre pub.',
    'Je suis là pour vous aider ! 😊',
    '',
    'Tapez *1* pour voir nos produits',
    'Tapez *2* pour poser une question',
  ].join('\n');

  try {
    await messageSender.sendText(phone, welcome);
  } catch (err) {
    logger.warn(`Message d'accueil CTWA non envoyé à ${redactPhone(phone)} : ${String(err)}`);
  }
}

/**
 * Applique un statut Meta (délivré / lu) au contact retrouvé par son wamid.
 * Ordre des statuts : SENT < DELIVERED < READ (< REPLIED, posé par le webhook
 * CTWA) ; un contact REPLIED ou plus avancé n'est jamais rétrogradé.
 *
 * - Idempotent : un statut rejoué ne change rien et ne compte pas deux fois.
 * - Monotone : un statut en retard (DELIVERED après READ) n'écrase jamais un
 *   statut plus avancé. Chaque avance est un compare-and-set atomique
 *   (`updateMany` conditionné au statut de départ) et son compteur de campagne
 *   est incrémenté dans la MÊME transaction : un seul des deux appels
 *   concurrents gagne et le compteur ne peut pas diverger du statut.
 * - READ sans DELIVERED préalable compte aussi la livraison, une seule fois.
 * - wamid inconnu (message hors campagne) : ignoré sans exception.
 * - FAILED : seulement journalisé — aucune détection de « blocage » ici.
 */
export async function handleStatusWebhook(payload: MessageStatusWebhook): Promise<StatusWebhookOutcome> {
  const wamid = payload.messageId.trim();
  if (!wamid) return 'UNKNOWN_MESSAGE';

  const contact = await prisma.campaignContact.findFirst({
    where: { wamid },
    select: { id: true, campaignId: true, phoneNumber: true },
  });
  if (!contact) {
    logger.debug(`Statut ${payload.status} ignoré : message ${wamid} hors campagne`);
    return 'UNKNOWN_MESSAGE';
  }

  switch (payload.status) {
    case 'FAILED':
      logger.warn(
        `Livraison échouée (campagne ${contact.campaignId}, ${redactPhone(contact.phoneNumber)}, message ${wamid})`,
      );
      return 'FAILURE_LOGGED';
    case 'SENT':
      // Déjà acquis à l'envoi (CampaignContact.status = SENT)
      return 'UNCHANGED';
    case 'DELIVERED':
      return (await advanceContact(contact, 'DELIVERED')) ? 'ADVANCED' : 'UNCHANGED';
    case 'READ':
      return (await advanceContact(contact, 'READ')) ? 'ADVANCED' : 'UNCHANGED';
  }
}

/** Avance le statut du contact (compare-and-set) + compteurs, en une transaction. */
async function advanceContact(
  contact: { id: string; campaignId: string },
  target: 'DELIVERED' | 'READ',
): Promise<boolean> {
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const { id, campaignId } = contact;
    const increment = async (data: { totalDelivered?: { increment: 1 }; totalRead?: { increment: 1 } }): Promise<void> => {
      await tx.campaign.update({ where: { id: campaignId }, data });
    };

    if (target === 'DELIVERED') {
      const hit = await tx.campaignContact.updateMany({
        where: { id, status: 'SENT' },
        data: { status: 'DELIVERED', deliveredAt: now },
      });
      if (hit.count !== 1) return false;
      await increment({ totalDelivered: { increment: 1 } });
      return true;
    }

    // READ depuis SENT : la livraison n'a jamais été comptée → les deux, une fois
    const fromSent = await tx.campaignContact.updateMany({
      where: { id, status: 'SENT' },
      data: { status: 'READ', deliveredAt: now, readAt: now },
    });
    if (fromSent.count === 1) {
      await increment({ totalDelivered: { increment: 1 }, totalRead: { increment: 1 } });
      return true;
    }

    // READ depuis DELIVERED : la livraison est déjà comptée
    const fromDelivered = await tx.campaignContact.updateMany({
      where: { id, status: 'DELIVERED' },
      data: { status: 'READ', readAt: now },
    });
    if (fromDelivered.count !== 1) return false;
    await increment({ totalRead: { increment: 1 } });
    return true;
  });
}

/**
 * Attribue une commande à la campagne d'origine du client (calcul du ROI).
 * Appelé par le flux commande : si le client vient d'une campagne
 * (isFromCtwa, ou contact actif dans les 7 derniers jours), incrémente
 * totalOrders et revenueGenerated.
 */
export async function trackCampaignConversion(phoneNumber: string, orderId: string): Promise<void> {
  const phone = normalizePhone(phoneNumber);
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) return;

  const since = new Date(Date.now() - 7 * DAY_MS);
  const contact = await prisma.campaignContact.findFirst({
    where: {
      phoneNumber: phone,
      campaign: { status: { in: ['ACTIVE', 'PAUSED', 'COMPLETED'] } },
      OR: [{ isFromCtwa: true }, { sentAt: { gte: since } }],
    },
    orderBy: { sentAt: 'desc' },
  });
  if (!contact) return;

  await prisma.campaign.update({
    where: { id: contact.campaignId },
    data: { totalOrders: { increment: 1 }, revenueGenerated: { increment: order.total } },
  });
  logger.info(
    `Conversion campagne ${contact.campaignId} : commande ${shortRef(orderId)} (${order.total} FCFA) → ${redactPhone(phone)}`,
  );
}
