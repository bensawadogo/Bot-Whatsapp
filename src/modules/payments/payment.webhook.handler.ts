/**
 * AfriBot — traitement des webhooks fournisseurs de paiement.
 *
 * RE-VÉRIFIE statut ET montant auprès du fournisseur (anti-fraude) avant de
 * passer la commande à PAID, d'envoyer le reçu et de notifier le commerçant.
 * Extrait de payment.module.ts (refactoring pur, aucun changement de comportement).
 */
import { logger, paymentsLogger } from '../../config/logger';
import { messageSender } from '../../shared/sender';
import { formatPrice, shortRef } from '../../shared/format';
import { notifyMerchant } from '../../shared/merchant.notifier';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import * as orderService from '../orders/order.service';
import { OrderStatus } from '../orders/order.types';
import * as paymentService from './payment.service';
import { parsePaymentWebhook } from './payment.webhook';
import { PaymentStatus, type PaymentRecord } from './payment.types';
import { sendReceiptPdf } from './receipt.service';

const { redactId } = paymentService;

/**
 * Traite un webhook fournisseur validé : RE-VÉRIFIE statut + montant auprès
 * du fournisseur, passe le paiement PENDING → SUCCESS de façon atomique
 * (un webhook rejoué ne produit jamais un second reçu), puis la commande
 * → PAID (compare-and-set).
 */
export async function handleWebhook(body: unknown): Promise<void> {
  const parsed = parsePaymentWebhook(body);
  if (!parsed) {
    logger.warn('Webhook paiement : payload non reconnu — ignoré');
    return;
  }
  const { provider, transactionId } = parsed;
  const tag = `${provider} ${redactId(transactionId)}`;

  const payment = await paymentService.findPaymentByTransactionId(transactionId);
  if (!payment || payment.provider !== provider) {
    logger.warn(`Webhook ${tag} : paiement inconnu pour ce fournisseur — ignoré`);
    return;
  }
  if (payment.status !== PaymentStatus.PENDING) {
    await handleNonPendingWebhook(payment, tag);
    return;
  }

  const verified = await paymentService.verifyPayment(transactionId, provider);
  if (!verified.ok) {
    logger.warn(`Webhook ${tag} : non confirmé par le fournisseur (${verified.status}) — ignoré`);
    return;
  }
  if (verified.amount !== payment.amount) {
    logger.warn(
      `Webhook ${tag} : montant fournisseur ${String(verified.amount)} ≠ ${payment.amount} attendu — ignoré`,
    );
    return;
  }

  if (!(await paymentService.markSuccessIfPending(transactionId))) {
    logger.info(`Webhook ${tag} : déjà traité (course) — ignoré`);
    return;
  }
  paymentsLogger.info(`PAID ${tag} order=${payment.orderId} amount=${payment.amount}`);
  await settlePaidOrder(payment, tag);
}

/**
 * Paiement déjà SUCCESS (rejeu), REFUNDED ou FAILED (remplacé par
 * « relancer », refusé) : aucun traitement automatique. Si le fournisseur
 * confirme malgré tout l'encaissement d'un paiement FAILED, le commerçant
 * est prévenu (vérification / remboursement manuel).
 */
async function handleNonPendingWebhook(payment: PaymentRecord, tag: string): Promise<void> {
  logger.info(`Webhook ${tag} : paiement ${payment.status} — ignoré`);
  if (payment.status !== PaymentStatus.FAILED) return;
  const verified = await paymentService.verifyPayment(payment.transactionId, payment.provider);
  if (!verified.ok) return;
  logger.warn(`Webhook ${tag} : encaissement confirmé sur un paiement FAILED`);
  await notifyMerchant(
    `⚠️ Paiement ${payment.provider} encaissé (${formatPrice(verified.amount ?? payment.amount)}) ` +
      `sur une transaction annulée/remplacée de la commande #${shortRef(payment.orderId)}.\n` +
      `Transaction : ${payment.transactionId}. Vérifiez la commande ou remboursez manuellement.`,
    { force: true },
  );
}

/**
 * Commande → PAID puis reçu client ; sinon alerte commerçant (pas de reçu).
 * Le reçu texte part toujours ; le reçu PDF suit en document, au mieux
 * (en dernier : un échec ou une lenteur ne retarde ni la notification
 * commerçant ni le changement d'état de la conversation).
 */
async function settlePaidOrder(payment: PaymentRecord, tag: string): Promise<void> {
  const paid = await orderService.transitionOrderStatus(payment.orderId, OrderStatus.PAID, [
    OrderStatus.PENDING,
    OrderStatus.CONFIRMED,
  ]);
  const order = await orderService.getOrderById(payment.orderId);
  const ref = shortRef(payment.orderId);

  if (!paid) {
    logger.warn(
      `Webhook ${tag} : paiement reçu mais commande ${ref} non passée PAID (statut ${order?.status ?? 'introuvable'})`,
    );
    await notifyMerchant(
      `⚠️ Paiement reçu (${formatPrice(payment.amount)}) pour la commande #${ref} ` +
        `au statut ${order?.status ?? 'introuvable'}.\n` +
        `Transaction ${payment.provider} : ${payment.transactionId}. Remboursement manuel requis.`,
      { force: true },
    );
    return;
  }
  if (!order) return;

  const total = formatPrice(order.total);
  await messageSender.sendText(
    order.phoneNumber,
    `✅ Paiement confirmé !\n\n🧾 Reçu — Commande #${ref}\nTotal : ${total}\nStatut : PAYÉE\n\nMerci ! Votre commande est en préparation.`,
  );
  await notifyMerchant(`✅ Paiement reçu — commande #${ref} — ${total} — ${order.phoneNumber}`);
  await sessionManager.setState(order.phoneNumber, ConversationStateEnum.COMPLETED);
  await sendReceiptPdf(order, payment);
}
