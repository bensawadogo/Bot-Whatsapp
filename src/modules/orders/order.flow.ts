/**
 * AfriBot — commandes : envois « best effort », notification commerçant,
 * reset et annulation du flow. Extrait de order.module.ts.
 */
import { logger } from '../../config/logger';
import { messageSender } from '../../shared/sender';
import { configService } from '../../shared/config.service';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import { shortRef } from '../../shared/format';
import { redactPhone } from '../../shared/phone';
import * as orderService from './order.service';
import { OrderStatus } from './order.types';
import { t, type Lang } from '../../shared/i18n';
import { getSessionLanguage } from '../../shared/i18n/session.language';

/** Envoi « best effort » : une erreur d'envoi est loguée, jamais propagée. */
export async function sendSafely(phone: string, text: string): Promise<void> {
  try {
    await messageSender.sendText(phone, text);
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
  const lang = await getSessionLanguage(phone);
  let message = t(lang, 'order.cancelled');
  if (session.currentOrderId) {
    message = await cancelLinkedOrder(session.currentOrderId, lang);
  }
  await sessionManager.updateSession(phone, { cart: [], lastOrderId: undefined });
  await resetFlow(phone, message);
}

/** Tente d'annuler la commande liée ; retourne le message à envoyer au client. */
async function cancelLinkedOrder(orderId: string, lang: Lang): Promise<string> {
  const ref = shortRef(orderId);
  try {
    if (await orderService.cancelOrderAndRestock(orderId, [OrderStatus.PENDING])) {
      return t(lang, 'order.cancelledRef', { ref });
    }
    const order = await orderService.getOrderById(orderId);
    if (order && order.status !== OrderStatus.CANCELLED) {
      return t(lang, order.status === OrderStatus.PAID ? 'order.cannotCancelPaid' : 'order.cannotCancelValidated', {
        ref,
      });
    }
  } catch (err) {
    logger.warn(`Annulation ${orderId} : ${String(err)}`);
  }
  return t(lang, 'order.cancelled');
}
