/**
 * AfriBot — livraison : assignation d'une course à un livreur.
 *
 * Le commerçant (dashboard) assigne une commande à un livreur : la livraison
 * est créée/mise à jour puis la demande part par WhatsApp au livreur.
 */
import { logger } from '../../config/logger';
import { configService } from '../../shared/config.service';
import { formatPrice, shortRef } from '../../shared/format';
import { messageSender } from '../../shared/sender';
import * as orderService from '../orders/order.service';
import { OrderStatus } from '../orders/order.types';

import * as deliveryService from './delivery.service';
import type { AssignDeliveryOptions, Delivery } from './delivery.types';

/**
 * Crée la livraison puis envoie la demande au livreur par WhatsApp.
 *
 * @param orderId Commande à livrer.
 * @param target  Livreur cible : `livreurId` (dashboard) OU `livreurPhone`.
 * @param options Minutes estimées / note interne (facultatif).
 */
export async function assignDelivery(
  orderId: string,
  target: { livreurId?: string | undefined; livreurPhone?: string | undefined },
  options: AssignDeliveryOptions = {},
): Promise<Delivery | null> {
  const order = await orderService.getOrderById(orderId);
  if (!order) {
    logger.warn(`assignDelivery : commande ${orderId} introuvable`);
    return null;
  }

  // Résolution du livreur (par id depuis le dashboard, par numéro sinon)
  const merchant = await configService.getConfig();
  const livreurs = await deliveryService.listLivreurs(merchant.merchantId);
  const phone = deliveryService.normalizePhone(target.livreurPhone ?? '');
  const livreur = target.livreurId
    ? livreurs.find((l) => l.id === target.livreurId) ?? null
    : livreurs.find((l) => l.phone === phone) ?? null;

  if (!livreur) {
    logger.warn(
      `assignDelivery : livreur introuvable (${target.livreurId ?? target.livreurPhone ?? 'aucun'})`,
    );
    return null;
  }

  // Montant à collecter : uniquement si la commande n'est pas déjà payée
  const codAmount = order.status === OrderStatus.PAID ? null : order.total;

  const delivery = await deliveryService.upsertAssignedDelivery({
    orderId: order.id,
    customerPhone: order.phoneNumber,
    deliveryAddress: order.address,
    livreurId: livreur.id,
    livreurPhone: livreur.phone,
    codAmount,
    options,
  });

  // Message WhatsApp au LIVREUR (adresse, montant, référence courte)
  const ref = shortRef(order.id);
  const zone = livreur.zone ? `\nZone : ${livreur.zone}` : '';
  const temps = options.estimatedTime ? `\nTemps estimé : ${options.estimatedTime} min` : '';
  await messageSender.sendText(
    livreur.phone,
    `📦 Nouvelle livraison #${ref}\n` +
      `Client : ${order.phoneNumber}\n` +
      `Adresse : ${order.address}${zone}${temps}\n` +
      `Montant à collecter : ${formatPrice(codAmount ?? 0)}\n\n` +
      `Tapez *OUI* pour accepter\nTapez *NON* pour refuser`,
  );

  logger.info(`Livraison #${ref} proposée à ${livreur.name} (${livreur.phone})`);
  return delivery;
}
