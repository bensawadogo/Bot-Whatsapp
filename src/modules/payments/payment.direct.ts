/**
 * AfriBot — MODE B : virement direct Wave / Orange Money / Moov (MODULE 2).
 *
 * Instructions de virement, réception du code de transaction client et
 * validation manuelle VALIDER / REFUSER par le commerçant.
 * Extrait de payment.module.ts (refactoring pur, aucun changement de comportement).
 */
import { logger, paymentsLogger } from '../../config/logger';
import { config } from '../../config/env';
import { messageSender } from '../../shared/sender';
import { formatPrice, shortRef } from '../../shared/format';
import { redactPhone, samePhone } from '../../shared/phone';
import { notifyMerchant } from '../../shared/merchant.notifier';
import { configService, type MerchantConfigView } from '../../shared/config.service';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import * as orderService from '../orders/order.service';
import { OrderStatus } from '../orders/order.types';
import type { Order } from '../orders/order.types';
import * as paymentService from './payment.service';
import { PaymentProvider } from './payment.types';

const { redactId } = paymentService;

/** « VALIDER 1a2b3c4d » / « REFUSER 1a2b3c4d » (référence ≥ 8 caractères). */
const MERCHANT_VALIDATION_RE = /^(VALIDER|REFUSER)\s+([0-9a-f-]{8,})$/i;

export interface DirectNumbers {
  wave: string | null;
  orange: string | null;
  moov: string | null;
}

/** Numéros de réception du commerçant : config dashboard, sinon .env. */
export function getDirectNumbers(cfg: MerchantConfigView): DirectNumbers {
  return {
    wave: cfg.waveNumber ?? config.payment.direct.waveNumber ?? null,
    orange: cfg.orangeNumber ?? config.payment.direct.orangeNumber ?? null,
    moov: cfg.moovNumber ?? config.payment.direct.moovNumber ?? null,
  };
}

/**
 * Garantit le Payment PENDING DIRECT de la commande (idempotent) puis
 * envoie les instructions de virement au client.
 */
export async function sendDirectPaymentInstructions(
  phone: string,
  order: Order,
  cfg?: MerchantConfigView,
): Promise<void> {
  await paymentService.ensureDirectPayment(order);

  const conf = cfg ?? (await configService.getConfig());
  const { wave, orange, moov } = getDirectNumbers(conf);
  const amount = formatPrice(order.total);
  const lines: string[] = [`💳 Pour payer votre commande de ${amount} :`, ''];

  if (wave) lines.push(`📱 Wave : Envoyez ${amount} au ${wave}`);
  if (orange) lines.push(`📱 Orange Money : Tapez #144# ou envoyez au ${orange}`);
  if (moov) lines.push(`📱 Moov Money : Envoyez au ${moov}`);
  if (!wave && !orange && !moov) {
    // Aucun numéro configuré → message générique (le commerçant complétera)
    lines.push('📱 Les numéros de paiement ne sont pas encore configurés.');
  }

  lines.push(
    '',
    '✅ Après paiement, envoyez votre *code de transaction*',
    'ou une capture d’écran.',
    '',
    '⚠️ Votre commande sera confirmée après vérification.',
  );

  await messageSender.sendText(phone, lines.join('\n'));
  logger.info(`Instructions MODE B envoyées à ${redactPhone(phone)} (commande ${shortRef(order.id)})`);
}

/**
 * Le client a envoyé son code de transaction : sauvegarde dans
 * Payment.metadata puis demande au commerçant VALIDER/REFUSER.
 */
export async function handleTransactionCode(phone: string, code: string): Promise<void> {
  const session = await sessionManager.getSession(phone);
  const orderId = session.currentOrderId;
  if (!orderId) {
    await messageSender.sendText(phone, 'Aucune commande en attente de paiement. Tapez « catalogue ».');
    return;
  }

  const payment = await paymentService.findPendingByOrder(orderId, PaymentProvider.DIRECT);
  if (!payment) {
    await messageSender.sendText(
      phone,
      'Aucun paiement en attente. Tapez « relancer » pour un nouveau paiement.',
    );
    return;
  }

  await paymentService.setPaymentMetadata(payment.id, {
    customerTransactionCode: code,
    submittedAt: new Date().toISOString(),
  });

  await messageSender.sendText(
    phone,
    '🙏 Merci ! Votre code a été transmis.\nLa boutique vérifie le paiement — vous serez prévenu dès confirmation.',
  );

  // `force` : le commerçant DOIT recevoir ce code pour taper VALIDER/REFUSER,
  // même si les notifications de commande sont désactivées (sinon l'argent
  // du client resterait bloqué).
  const ref = shortRef(orderId);
  await notifyMerchant(
    `💰 Paiement reçu de ${phone} pour commande #${ref}\n` +
      `Code transaction : ${code}\n` +
      `Montant attendu : ${formatPrice(payment.amount)}\n\n` +
      `Tapez *VALIDER ${ref}* pour confirmer\n` +
      `Tapez *REFUSER ${ref}* si non reçu`,
    { force: true },
  );
}

/**
 * Validation manuelle du commerçant : « VALIDER {ref} » / « REFUSER {ref} ».
 * @returns true si le message correspond à une validation/refus de paiement.
 */
export async function handleMerchantValidation(merchantPhone: string, msg: string): Promise<boolean> {
  const match = MERCHANT_VALIDATION_RE.exec(msg.trim());
  if (!match) return false;
  // Défense en profondeur : seul le numéro commerçant peut valider
  if (!samePhone(merchantPhone, await configService.getNotifyPhone())) return false;

  const action = match[1].toUpperCase();
  const ref = match[2].toLowerCase();
  const order =
    (await orderService.getOrderById(ref)) ?? (await orderService.findOrderByIdPrefix(ref));
  if (!order) {
    await messageSender.sendText(merchantPhone, `❓ Commande ${ref} introuvable (ou référence ambiguë).`);
    return true;
  }

  if (action === 'VALIDER') {
    await validateDirectPayment(merchantPhone, order);
  } else {
    await refuseDirectPayment(merchantPhone, order);
  }
  return true;
}

/** VALIDER : Payment DIRECT PENDING → SUCCESS puis commande PENDING → PAID. */
async function validateDirectPayment(merchantPhone: string, order: Order): Promise<void> {
  const ref = shortRef(order.id);
  const payment = await paymentService.findPendingByOrder(order.id, PaymentProvider.DIRECT);
  if (!payment) {
    await messageSender.sendText(merchantPhone, `❓ Aucun paiement en attente pour #${ref}.`);
    return;
  }
  if (!(await paymentService.markSuccessIfPending(payment.transactionId))) {
    await messageSender.sendText(merchantPhone, `ℹ️ Paiement #${ref} déjà traité.`);
    return;
  }

  const paid = await orderService.transitionOrderStatus(order.id, OrderStatus.PAID, [
    OrderStatus.PENDING,
  ]);
  if (!paid) {
    logger.warn(`VALIDER ${ref} : commande au statut ${order.status}, non passée PAID`);
    await messageSender.sendText(
      merchantPhone,
      `⚠️ Paiement enregistré mais la commande #${ref} n'est plus en attente (statut ${order.status}).\n` +
        'Remboursez le client manuellement si nécessaire.',
    );
    return;
  }

  paymentsLogger.info(`PAID DIRECT ${redactId(payment.transactionId)} order=${order.id} amount=${payment.amount}`);
  await messageSender.sendText(merchantPhone, `✅ Paiement confirmé pour #${ref}.`);
  await messageSender.sendText(
    order.phoneNumber,
    `✅ Paiement confirmé ! Merci.\nVotre commande #${ref} est validée — livraison en cours.`,
    { smsFallback: 'PAYMENT_CONFIRMATION' },
  );
  await sessionManager.setState(order.phoneNumber, ConversationStateEnum.COMPLETED);
  logger.info(`Paiement MODE B validé par le commerçant (commande ${redactId(order.id)})`);
}

/** REFUSER : seulement depuis PENDING — annule la commande et restaure le stock. */
async function refuseDirectPayment(merchantPhone: string, order: Order): Promise<void> {
  const ref = shortRef(order.id);
  const cancelled = await orderService.cancelOrderAndRestock(order.id, [OrderStatus.PENDING]);
  if (!cancelled) {
    await messageSender.sendText(
      merchantPhone,
      `⚠️ Impossible de refuser #${ref} : la commande est au statut ${order.status}.`,
    );
    return;
  }
  await paymentService.failPendingForOrder(order.id);

  await messageSender.sendText(merchantPhone, `❌ Paiement refusé — commande #${ref} annulée.`);
  await messageSender.sendText(
    order.phoneNumber,
    `❌ Paiement non reçu pour votre commande #${ref} : elle a été annulée.\n` +
      'Si vous avez bien payé, contactez la boutique avec votre code de transaction.',
  );
  await sessionManager.setState(order.phoneNumber, ConversationStateEnum.IDLE);
  logger.info(`Paiement MODE B refusé par le commerçant (commande ${redactId(order.id)})`);
}
