/**
 * AfriBot — commandes : envois « best effort », notification commerçant,
 * reset et annulation du flow. Extrait de order.module.ts.
 */
import { logger } from '../../config/logger';
import { messageSender, type SendTextOptions } from '../../shared/sender';
import { configService } from '../../shared/config.service';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import { shortRef } from '../../shared/format';
import { redactPhone } from '../../shared/phone';
import * as orderService from './order.service';
import { OrderStatus } from './order.types';
import { MSG_ORDER_CANCELLED } from './order.messages';

/**
 * Envoi « best effort » : une erreur d'envoi est loguée, jamais propagée.
 * `options.smsFallback` : message transactionnel relayé par SMS s'il n'est pas lu.
 */
export async function sendSafely(phone: string, text: string, options?: SendTextOptions): Promise<void> {
  try {
    if (options === undefined) await messageSender.sendText(phone, text);
    else await messageSender.sendText(phone, text, options);
  } catch (err) {
    logger.warn(`Envoi WhatsApp à ${redactPhone(phone)} échoué : ${String(err)}`);
  }
}

/**
 * Notifie le commerçant (numéro dédié, sinon MERCHANT_PHONE du .env — log
 * seul si absent). Respecte l'interrupteur `notifyMerchantOrders` du
 * dashboard. Ne lève jamais (best effort).
 */
export async function notifyMerchant(text: string): Promise<void> {
  try {
    const cfg = await configService.getConfig();
    if (cfg?.notifyMerchantOrders === false) {
      logger.debug('Notifications commerçant désactivées — notification de commande non envoyée');
      return;
    }
    const merchantPhone = await configService.getNotifyPhone();
    if (!merchantPhone) {
      logger.warn('Aucun numéro commerçant configuré — notification de commande non envoyée');
      return;
    }
    await messageSender.sendText(merchantPhone, text);
  } catch (err) {
    logger.warn(`Notification commerçant échouée : ${String(err)}`);
  }
}

/** Remet le flow de commande à zéro (champs de flow, panier conservé) puis message. */
export async function resetFlow(phone: string, message: string): Promise<void> {
  await sessionManager.updateSession(phone, {
    state: ConversationStateEnum.IDLE,
    currentOrderId: undefined,
    pendingProductId: undefined,
    orderFlow: undefined,
    orderQuantity: undefined,
    orderAddress: undefined,
  });
  await messageSender.sendText(phone, message);
}

/**
 * Annulation client. Une commande liée n'est annulée (avec restauration du
 * stock) que si elle est encore PENDING ; payée/confirmée → refus, le
 * client doit contacter le commerçant.
 */
export async function cancelOrder(phone: string): Promise<void> {
  const session = await sessionManager.getSession(phone);
  let message = MSG_ORDER_CANCELLED;
  if (session.currentOrderId) {
    message = await cancelLinkedOrder(session.currentOrderId);
  }
  await sessionManager.updateSession(phone, { cart: [], lastOrderId: undefined });
  await resetFlow(phone, message);
}

/** Tente d'annuler la commande liée ; retourne le message à envoyer au client. */
async function cancelLinkedOrder(orderId: string): Promise<string> {
  const ref = shortRef(orderId);
  try {
    if (await orderService.cancelOrderAndRestock(orderId, [OrderStatus.PENDING])) {
      return `Commande ${ref} annulée. Tapez « catalogue » pour recommencer.`;
    }
    const order = await orderService.getOrderById(orderId);
    if (order && order.status !== OrderStatus.CANCELLED) {
      return `Votre commande ${ref} est déjà ${order.status === OrderStatus.PAID ? 'payée' : 'validée'} et ne peut pas être annulée ici. Contactez le commerçant (tapez « aide »).`;
    }
  } catch (err) {
    logger.warn(`Annulation ${orderId} : ${String(err)}`);
  }
  return MSG_ORDER_CANCELLED;
}
