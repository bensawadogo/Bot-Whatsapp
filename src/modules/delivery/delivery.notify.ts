/**
 * AfriBot — livraison : messages sortants partagés (commerçant + livreur).
 *
 * Fonctions sans état utilisées par les flux livreur et client
 * (delivery.module.ts, delivery.feedback.ts).
 */
import { logger } from '../../config/logger';
import { configService } from '../../shared/config.service';
import { formatPrice, shortRef } from '../../shared/format';
import { messageSender } from '../../shared/sender';

import * as deliveryService from './delivery.service';
import { DELIVERY_STATUS_LABELS, DeliveryStatus } from './delivery.types';

/**
 * Notifie le commerçant (numéro dédié, sinon MERCHANT_PHONE du .env).
 *
 * Respecte l'interrupteur `notifyMerchantOrders` du dashboard : à `false`,
 * le commerçant ne reçoit plus aucune notification. Lecture défensive —
 * une config partielle ne doit jamais bloquer l'envoi.
 */
export async function notifyMerchant(text: string): Promise<void> {
  const cfg = await configService.getConfig();
  if (cfg?.notifyMerchantOrders === false) {
    logger.debug(`Notifications commerçant désactivées — message non envoyé : ${text}`);
    return;
  }
  const phone = await configService.getNotifyPhone();
  if (!phone) {
    logger.warn(`Aucun numéro commerçant configuré — notification non envoyée : ${text}`);
    return;
  }
  await messageSender.sendText(phone, text);
}

/**
 * Rappelle au livreur sa course ACTIVE (statut, client, adresse, montant).
 * Appelé après « DISPO » : sans course, le livreur reçoit un message
 * d'attente — jamais de silence.
 */
export async function sendActiveCourse(livreurPhone: string): Promise<void> {
  const active = await deliveryService.findActiveDeliveryForLivreur(livreurPhone);
  if (!active) {
    await messageSender.sendText(
      livreurPhone,
      "Aucune course en cours pour le moment — vous serez prévenu dès qu'une livraison vous est proposée.\n" +
        'Tapez *AIDE* pour revoir les commandes du livreur.',
    );
    return;
  }

  const ref = shortRef(active.orderId);
  const suite =
    active.status === DeliveryStatus.ASSIGNED
      ? 'Répondez *OUI* pour accepter — *NON* pour refuser.'
      : `À l'arrivée tapez *LIVRÉ ${ref}*`;

  await messageSender.sendText(
    livreurPhone,
    `📦 Course en cours — commande #${ref}\n` +
      `Statut : ${DELIVERY_STATUS_LABELS[active.status]}\n` +
      `Client : ${active.customerPhone}\n` +
      `Adresse : ${active.deliveryAddress}\n` +
      `À collecter : ${formatPrice(active.codAmount ?? 0)}\n\n` +
      suite,
  );
}

/** Guide des commandes du livreur (envoyé sur « AIDE »). */
export async function sendLivreurHelp(livreurPhone: string): Promise<void> {
  await messageSender.sendText(
    livreurPhone,
    [
      '🛵 *Guide du livreur*',
      '',
      '*DISPO* — je suis disponible (affiche ma course en cours)',
      '*INDISPO* — je fais une pause',
      '*OUI* — j’accepte la course proposée',
      '*NON* — je refuse la course proposée',
      '*EN ROUTE* — je pars vers le client',
      '*LIVRÉ <référence>* — colis remis et encaissé',
      '',
      'Tapez *AIDE* à tout moment pour revoir ce guide.',
    ].join('\n'),
  );
}
