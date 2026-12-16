/**
 * AfriBot — commandes : création de la commande depuis le panier et suite
 * (COD immédiat ou paiement Mobile Money). Extrait de order.module.ts.
 *
 * Après création, la commande existe en base : tout envoi WhatsApp qui suit
 * (commerçant, client, lien de paiement) est « best effort » et ne doit
 * jamais faire croire au client que la commande a échoué (anti-doublons).
 */
import { logger } from '../../config/logger';
import { messageSender } from '../../shared/sender';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import { shortRef } from '../../shared/format';
import { redactPhone } from '../../shared/phone';
import type { PaymentModule } from '../payments/payment.module';
import * as orderService from './order.service';
import { trackCampaignConversion } from '../campaigns/campaign.service';
import { OrderStatus, PaymentMethod, type CartItem, type Order } from './order.types';
import { notifyMerchant, resetFlow, sendSafely } from './order.flow';
import {
  MSG_SESSION_EXPIRED,
  MSG_WAIT,
  PROCESSING_ORDER,
  formatCodConfirmation,
  formatMerchantCodNotice,
  formatMerchantMobileMoneyNotice,
} from './order.messages';

/** Sous-ensemble de PaymentModule utilisé ici (injectable en test). */
export type PaymentInitiator = Pick<PaymentModule, 'initiatePayment'>;

const orderProcessing = new Map<string, Promise<void>>();

/** Sérialise la finalisation par numéro (double appui sur « 1 »/« 2 »). */
export async function finalizeOrder(
  payment: PaymentInitiator,
  phone: string,
  paymentMethod: PaymentMethod,
): Promise<void> {
  const key = phone.trim();
  const previous = orderProcessing.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => processOrder(payment, key, paymentMethod));
  orderProcessing.set(key, current);
  try {
    await current;
  } finally {
    if (orderProcessing.get(key) === current) {
      orderProcessing.delete(key);
    }
  }
}

async function processOrder(payment: PaymentInitiator, phone: string, paymentMethod: PaymentMethod): Promise<void> {
  const session = await sessionManager.getSession(phone);
  if (session.orderFlow === PROCESSING_ORDER) {
    await messageSender.sendText(phone, MSG_WAIT);
    return;
  }

  const cart = session.cart ?? [];
  const alreadyCreated = session.lastOrderId ?? session.currentOrderId;
  if (cart.length === 0 && alreadyCreated) {
    // Double confirmation : la 1re exécution a déjà créé la commande et vidé
    // le panier. On ne touche PAS à la session (pas de resetFlow).
    await sendSafely(phone, `Votre commande ${shortRef(alreadyCreated)} est déjà enregistrée ✅`);
    return;
  }
  if (cart.length === 0 || !session.orderAddress) {
    await resetFlow(phone, MSG_SESSION_EXPIRED);
    return;
  }

  await sessionManager.updateSession(phone, { orderFlow: PROCESSING_ORDER });
  const order = await createOrderFromCart(phone, cart, session.orderAddress, paymentMethod);
  if (!order) return;

  // À partir d'ici la commande EXISTE : plus aucun échec ne doit la « défaire ».
  await closeFlowAfterOrder(phone, order);
  trackConversion(phone, order.id);

  const summary = cart.map((c) => `${c.name} x${c.quantity}`).join(', ');
  if (paymentMethod === PaymentMethod.COD) {
    await confirmCodOrder(phone, order, summary);
  } else {
    await startMobileMoneyPayment(payment, phone, order, summary);
  }
}

/** Crée la commande en base ; en cas d'échec, informe le client et retourne null. */
async function createOrderFromCart(
  phone: string,
  cart: CartItem[],
  address: string,
  paymentMethod: PaymentMethod,
): Promise<Order | null> {
  try {
    return await orderService.createOrder({
      phoneNumber: phone,
      items: cart.map((c) => ({ productId: c.productId, quantity: c.quantity })),
      paymentMethod,
      address,
    });
  } catch (err) {
    const stockIssue = err instanceof orderService.InsufficientStockError;
    if (!stockIssue) logger.error(`Création commande pour ${redactPhone(phone)} échouée : ${String(err)}`);
    await sessionManager.updateSession(phone, { orderFlow: undefined, state: ConversationStateEnum.IDLE });
    await sendSafely(
      phone,
      stockIssue
        ? `Désolé : ${(err as Error).message}. Tapez « catalogue » pour recommencer.`
        : 'Une erreur est survenue. Tapez « catalogue » pour recommencer.',
    );
    return null;
  }
}

/**
 * Nettoyage du flow + nouvel état, en UNE écriture de session.
 * `currentOrderId` n'est conservé que pour Mobile Money (lu par
 * PaymentModule pour « relancer » / code de transaction).
 */
async function closeFlowAfterOrder(phone: string, order: Order): Promise<void> {
  const isMobileMoney = order.paymentMethod === PaymentMethod.MOBILE_MONEY;
  await sessionManager.updateSession(phone, {
    state: isMobileMoney ? ConversationStateEnum.AWAITING_PAYMENT : ConversationStateEnum.COMPLETED,
    currentOrderId: isMobileMoney ? order.id : undefined,
    lastOrderId: order.id,
    cart: [],
    orderFlow: undefined,
    orderQuantity: undefined,
    pendingProductId: undefined,
    orderAddress: undefined,
  });
}

/** Attribution ROI campagnes (CTWA / broadcast) — jamais bloquante. */
function trackConversion(phone: string, orderId: string): void {
  void trackCampaignConversion(phone, orderId).catch((err: unknown) => {
    logger.warn(`Attribution campagne échouée pour ${orderId} : ${String(err)}`);
  });
}

async function confirmCodOrder(phone: string, order: Order, summary: string): Promise<void> {
  const ref = shortRef(order.id);
  try {
    await orderService.updateOrderStatus(order.id, OrderStatus.CONFIRMED);
  } catch (err) {
    logger.error(`Confirmation COD de la commande ${order.id} échouée : ${String(err)}`);
  }
  await notifyMerchant(formatMerchantCodNotice(ref, summary, order.total, phone));
  await sendSafely(phone, formatCodConfirmation(ref, order.total), { smsFallback: 'ORDER_CONFIRMATION' });
}

async function startMobileMoneyPayment(
  payment: PaymentInitiator,
  phone: string,
  order: Order,
  summary: string,
): Promise<void> {
  const ref = shortRef(order.id);
  await notifyMerchant(formatMerchantMobileMoneyNotice(ref, summary, order.total, phone));
  try {
    await payment.initiatePayment(phone, order.id);
  } catch (err) {
    logger.error(`Initiation du paiement de ${order.id} échouée : ${String(err)}`);
    await sendSafely(
      phone,
      `Votre commande ${ref} est enregistrée, mais le lien de paiement n’a pas pu être généré. Répondez « relancer » dans un instant.`,
    );
  }
}
