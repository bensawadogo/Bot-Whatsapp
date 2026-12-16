/**
 * AfriBot — livraison : confirmation « LIVRÉ » par le livreur (COD).
 *
 * Clôture la livraison, enregistre le paiement à la livraison (commande PAID),
 * puis prévient le client, le commerçant et le livreur.
 */
import { logger } from '../../config/logger';
import { formatPrice, shortRef } from '../../shared/format';
import { redactPhone } from '../../shared/phone';
import { messageSender } from '../../shared/sender';
import { cancelSmsFallbacks } from '../../shared/sms/sms.fallback';
import * as orderService from '../orders/order.service';
import { settleCODPayment } from '../payments/payment.service';

import { notifyMerchant } from './delivery.notify';
import * as deliveryService from './delivery.service';
import { DeliveryStatus, type Delivery } from './delivery.types';

/** Enregistre le paiement COD en SUCCESS et passe la commande en PAID. */
async function settleCodPayment(delivery: Delivery): Promise<void> {
  const order = await orderService.getOrderById(delivery.orderId);
  if (!order) return;
  await settleCODPayment(delivery.id, order.id, delivery.codAmount ?? order.total);
}

/** Le livreur tape « LIVRÉ {orderId} » (ou sa référence courte à 8 caractères). */
export async function confirmDelivery(livreurPhone: string, orderId: string): Promise<void> {
  const reference = orderId.trim().toLowerCase();
  if (!reference) {
    const active = await deliveryService.findActiveDeliveryForLivreur(livreurPhone);
    await messageSender.sendText(
      livreurPhone,
      `Indiquez la commande : *LIVRÉ ${active ? shortRef(active.orderId) : '12345678'}*`,
    );
    return;
  }

  // Résolution par référence courte (le livreur ne connaît que 8 caractères)
  let delivery = await deliveryService.findDeliveryForLivreur(livreurPhone, reference);
  if (!delivery) {
    const active = await deliveryService.findActiveDeliveryForLivreur(livreurPhone);
    if (active && shortRef(active.orderId) === reference) delivery = active;
  }

  if (!delivery) {
    await messageSender.sendText(
      livreurPhone,
      `Commande #${reference} introuvable pour vous.\nTapez *DISPO* pour voir votre course en cours.`,
    );
    return;
  }

  // Livraison déjà clôturée → réponse idempotente (rejeu du message)
  if (delivery.status === DeliveryStatus.DELIVERED) {
    await messageSender.sendText(
      livreurPhone,
      `Livraison #${reference} déjà enregistrée. Tapez *DISPO* pour la prochaine course.`,
    );
    return;
  }

  // 1) Livraison → DELIVERED (COD collecté à la main par le livreur)
  await deliveryService.updateDeliveryStatus(delivery.id, DeliveryStatus.DELIVERED, {
    deliveredAt: new Date(),
    codCollected: delivery.codAmount !== null && delivery.codAmount > 0,
  });

  // Colis remis : un « en route » encore non lu ne doit plus partir par SMS.
  void cancelSmsFallbacks(delivery.customerPhone, 'commande livrée', { kinds: ['DELIVERY_UPDATE'] }).catch(
    (err: unknown) => {
      logger.warn(`Annulation des relais SMS de livraison impossible (${redactPhone(delivery.customerPhone)}) : ${String(err)}`);
    },
  );

  // 2) COD → paiement SUCCESS + commande PAID (traçabilité comptable)
  if (delivery.codAmount !== null && delivery.codAmount > 0) {
    await settleCodPayment(delivery);
  }

  // Compteur du livreur (tableau de bord)
  if (delivery.livreurId) {
    await deliveryService.incrementLivreurDeliveries(delivery.livreurId);
  }

  const order = await orderService.getOrderById(delivery.orderId);
  const ref = shortRef(delivery.orderId);
  const montant = formatPrice(delivery.codAmount ?? order?.total ?? 0);

  // 3) Message au CLIENT : confirmation + boucle de feedback
  await messageSender.sendText(
    delivery.customerPhone,
    `✅ Commande livrée ! Merci.\n\n` +
      `Tapez *REÇU* pour confirmer la réception\n` +
      `ou *PROBLÈME* si souci`,
  );

  // 4) Le commerçant sait que l'argent est rentré
  await notifyMerchant(`✅ Commande #${ref} livrée et ${montant} collectés`);

  await messageSender.sendText(
    livreurPhone,
    `✅ Livraison #${ref} enregistrée. Merci !\nTapez *DISPO* pour la prochaine course.`,
  );

  logger.info(`Livraison ${delivery.id} livrée (commande ${ref}, ${montant})`);
}
