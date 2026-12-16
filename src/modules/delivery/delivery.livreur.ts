/**
 * AfriBot — livraison : réponses du LIVREUR (OUI / NON / DISPO / EN ROUTE / AIDE).
 *
 * Le ConversationRouter aiguille les messages d'un numéro de livreur ici AVANT
 * la machine à états client : aucun de ces messages ne touche la session Redis
 * du client.
 */
import { logger } from '../../config/logger';
import { configService } from '../../shared/config.service';
import { formatPrice, shortRef } from '../../shared/format';
import { messageSender } from '../../shared/sender';
import * as orderService from '../orders/order.service';
import { OrderStatus } from '../orders/order.types';

import { sendActiveCourse, sendLivreurHelp } from './delivery.notify';
import * as deliveryService from './delivery.service';
import { DeliveryStatus, type Delivery } from './delivery.types';

/** Réponses du livreur acceptant une course. */
const ACCEPT_KEYWORDS = ['oui', 'ok', 'accepte', 'accepté', 'd accord', "d'accord", '1'];
/** Réponses du livreur refusant une course. */
const REFUSE_KEYWORDS = ['non', 'refuse', 'refusé', '2'];

/** Callback de confirmation « LIVRÉ » (injecté par DeliveryModule). */
export type ConfirmDeliveryFn = (livreurPhone: string, orderId: string) => Promise<void>;

/** Le livreur accepte : ASSIGNED → PICKED_UP puis le client est prévenu. */
async function acceptDelivery(livreurPhone: string, delivery: Delivery): Promise<void> {
  await deliveryService.updateDeliveryStatus(delivery.id, DeliveryStatus.PICKED_UP);

  const order = await orderService.getOrderById(delivery.orderId);
  if (order && order.status === OrderStatus.PENDING) {
    await orderService.updateOrderStatus(order.id, OrderStatus.CONFIRMED);
  }

  const livreur = await deliveryService.findLivreurByPhone(livreurPhone);
  const nom = livreur?.name ?? 'Votre livreur';

  // Notification CLIENT : commande en route + montant à préparer
  await messageSender.sendText(
    delivery.customerPhone,
    `🚗 Votre commande est en route !\n\n` +
      `Livreur : ${nom}\n` +
      `Vous serez contacté à votre arrivée.\n` +
      `Paiement à la livraison : ${formatPrice(delivery.codAmount ?? 0)}`,
    { smsFallback: 'DELIVERY_UPDATE' },
  );

  await messageSender.sendText(
    livreurPhone,
    `✅ Course acceptée — commande #${shortRef(delivery.orderId)}.\n` +
      `Adresse : ${delivery.deliveryAddress}\n` +
      `À collecter : ${formatPrice(delivery.codAmount ?? 0)}\n\n` +
      `À l'arrivée tapez : *LIVRÉ ${shortRef(delivery.orderId)}*`,
  );

  logger.info(`Livraison ${delivery.id} acceptée par ${nom} → client notifié`);
}

/** Le livreur refuse : statut FAILED + alerte du commerçant. */
async function refuseDelivery(livreurPhone: string, delivery: Delivery): Promise<void> {
  await deliveryService.updateDeliveryStatus(delivery.id, DeliveryStatus.FAILED, {
    failureReason: 'Refusée par le livreur',
  });

  const livreur = await deliveryService.findLivreurByPhone(livreurPhone);
  const nom = livreur?.name ?? 'Un livreur';
  const ref = shortRef(delivery.orderId);

  // Le livreur est prévenu qu'il n'a plus la course
  await messageSender.sendText(
    livreurPhone,
    `Course #${ref} refusée. Tapez *DISPO* si vous êtes disponible.`,
  );

  // Alerte du COMMERÇANT : réassignation manuelle depuis le dashboard.
  // Envoi DIRECT (pas `notifyMerchant`) : cet avertissement exige une action
  // du commerçant (la course est bloquée), il doit donc partir même si
  // l'interrupteur `notifyMerchantOrders` est à `false` — sinon la livraison
  // échouerait sans que personne ne soit prévenu.
  const merchantPhone = await configService.getNotifyPhone();
  if (merchantPhone) {
    await messageSender.sendText(
      merchantPhone,
      `⚠️ Le livreur ${nom} a refusé la commande #${ref}\n` +
        `Réassignez manuellement depuis le dashboard`,
    );
  } else {
    logger.warn(`Commande #${ref} refusée par ${nom} — aucun numéro commerçant configuré`);
  }

  logger.info(`Livraison ${delivery.id} refusée par ${nom} → FAILED`);
}

/**
 * Le livreur signale « EN ROUTE » (statut intermédiaire, avant l'arrivée).
 */
async function markEnRoute(livreurPhone: string): Promise<void> {
  const active = await deliveryService.findActiveDeliveryForLivreur(livreurPhone);
  if (!active) {
    await messageSender.sendText(livreurPhone, 'Aucune livraison en cours.');
    return;
  }
  await deliveryService.updateDeliveryStatus(active.id, DeliveryStatus.EN_ROUTE);
  await messageSender.sendText(livreurPhone, '🧭 Statut « en route » enregistré.');
  await messageSender.sendText(
    active.customerPhone,
    `🚗 Votre commande #${shortRef(active.orderId)} arrive bientôt. Préparez le paiement.`,
    { smsFallback: 'DELIVERY_UPDATE' },
  );
}

/**
 * Point d'entrée unique pour tout message venant d'un numéro de livreur.
 *
 * @param confirmDelivery Flux « LIVRÉ » (injecté pour rester substituable
 *                        depuis `DeliveryModule.confirmDelivery`).
 */
export async function handleLivreurResponse(
  livreurPhone: string,
  message: string,
  confirmDelivery: ConfirmDeliveryFn,
): Promise<void> {
  const normalized = message.trim().toLowerCase();

  // Disponibilité : « DISPO » / « INDISPO » (voir POST /api/config/livreur).
  // « DISPO » sert AUSSI de « où en est ma course ? » : tous les autres
  // messages du module renvoient le livreur vers *DISPO* pour retrouver sa
  // course active — on ne laisse donc jamais un livreur sans réponse.
  if (['dispo', 'disponible'].includes(normalized)) {
    await deliveryService.setLivreurAvailability(livreurPhone, true);
    await messageSender.sendText(livreurPhone, '✅ Vous êtes noté disponible. Merci !');
    await sendActiveCourse(livreurPhone);
    return;
  }
  if (['indispo', 'indisponible', 'pause'].includes(normalized)) {
    await deliveryService.setLivreurAvailability(livreurPhone, false);
    await messageSender.sendText(
      livreurPhone,
      '👍 Vous êtes noté indisponible. Tapez *DISPO* à tout moment.',
    );
    return;
  }

  // Guide rapide : « AIDE » (le routeur aiguille les livreurs ici AVANT les
  // mots-clés globaux, donc « aide » n'ouvre PAS l'escalade humaine ici).
  if (['aide', 'help'].includes(normalized)) {
    await sendLivreurHelp(livreurPhone);
    return;
  }

  // Confirmation de livraison : « LIVRÉ <référence> »
  if (/^livr(é|e|ée)?\b/.test(normalized)) {
    await confirmDelivery(livreurPhone, deliveryService.extractOrderIdReference(message) ?? '');
    return;
  }

  // Statut intermédiaire : « EN ROUTE »
  if (normalized.includes('en route') || normalized === '3') {
    await markEnRoute(livreurPhone);
    return;
  }

  // Acceptation / refus de la course proposée
  const active = await deliveryService.findActiveDeliveryForLivreur(livreurPhone);
  if (!active) {
    await messageSender.sendText(
      livreurPhone,
      'Aucune livraison en attente de votre part.\nTapez *DISPO* si vous êtes disponible.',
    );
    return;
  }

  if (ACCEPT_KEYWORDS.includes(normalized)) {
    await acceptDelivery(livreurPhone, active);
    return;
  }
  if (REFUSE_KEYWORDS.includes(normalized)) {
    await refuseDelivery(livreurPhone, active);
    return;
  }

  // Message non reconnu → rappel des commandes simples
  await messageSender.sendText(
    livreurPhone,
    `Commande #${shortRef(active.orderId)} en attente de votre réponse.\n` +
      `*OUI* pour accepter — *NON* pour refuser.\n` +
      `Une fois livrée : tapez *LIVRÉ ${shortRef(active.orderId)}*`,
  );
}
