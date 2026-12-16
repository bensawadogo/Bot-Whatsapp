/**
 * AfriBot — reçus de paiement PDF (assemblage des données + envoi).
 *
 * Le reçu TEXTE reste le reçu principal (lisible en 2G, sans téléchargement) ;
 * le PDF est un complément « preuve de paiement » envoyé en document
 * WhatsApp, au mieux : un échec est journalisé et ne casse JAMAIS la
 * confirmation du paiement. Désactivable avec RECEIPT_PDF_ENABLED=false.
 * Le dashboard peut aussi télécharger le reçu d'une commande payée.
 */
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { configService } from '../../shared/config.service';
import { formatPrice, shortRef } from '../../shared/format';
import { redactPhone } from '../../shared/phone';
import { messageSender } from '../../shared/sender';
import { getProductNamesByIds } from '../catalog/catalog.service';
import * as orderService from '../orders/order.service';
import { OrderStatus, type Order } from '../orders/order.types';
import * as paymentService from './payment.service';
import { PaymentProvider, type PaymentRecord } from './payment.types';
import { renderReceiptPdf } from './receipt.pdf';

/** Reçu PDF prêt à envoyer ou à télécharger. */
export interface ReceiptPdf {
  fileName: string;
  data: Buffer;
}

export const RECEIPT_MIME_TYPE = 'application/pdf';

/** Statuts de commande pour lesquels un reçu existe (paiement encaissé). */
const RECEIPT_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([OrderStatus.PAID, OrderStatus.DELIVERED]);

const PROVIDER_LABELS: Readonly<Record<PaymentProvider, string>> = {
  [PaymentProvider.CINETPAY]: 'Mobile Money — CinetPay',
  [PaymentProvider.FEDAPAY]: 'Mobile Money — FedaPay',
  [PaymentProvider.PAWAPAY]: 'Mobile Money — PawaPay',
  [PaymentProvider.DIRECT]: 'Mobile Money — virement direct',
};

/** Libellé du moyen de paiement (le COD encaissé est un paiement DIRECT « COD-… »). */
export function paymentMethodLabel(payment: PaymentRecord): string {
  if (payment.provider === PaymentProvider.DIRECT && payment.transactionId.startsWith('COD-')) {
    return 'Espèces à la livraison';
  }
  return PROVIDER_LABELS[payment.provider] ?? String(payment.provider);
}

/** Nom du fichier joint (référence courte, ASCII). */
export function receiptFileName(orderId: string): string {
  return `recu-${shortRef(orderId).replace(/[^A-Za-z0-9-]/g, '')}.pdf`;
}

/** Résout noms produits + config commerçant et génère le PDF. */
export async function buildReceiptPdf(
  order: Order,
  payment: PaymentRecord,
  paidAt: Date = new Date(),
): Promise<ReceiptPdf> {
  const [names, merchant] = await Promise.all([
    getProductNamesByIds(order.items.map((item) => item.productId)),
    configService.getConfig(),
  ]);
  const data = renderReceiptPdf({
    businessName: merchant.businessName,
    orderRef: shortRef(order.id),
    paidAt,
    timezone: merchant.timezone,
    lines: order.items.map((item) => ({
      name: names.get(item.productId) ?? 'Article',
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    })),
    total: order.total,
    paymentMethod: paymentMethodLabel(payment),
    transactionId: payment.transactionId,
    formatAmount: formatPrice,
  });
  return { fileName: receiptFileName(order.id), data };
}

/**
 * Envoie le reçu PDF au client (document WhatsApp), AU MIEUX : ne lève
 * jamais. Retourne true si le document est parti.
 */
export async function sendReceiptPdf(order: Order, payment: PaymentRecord): Promise<boolean> {
  const ref = shortRef(order.id);
  try {
    if (!config.receipts.pdfEnabled) return false;
    const pdf = await buildReceiptPdf(order, payment);
    const sent = await messageSender.sendDocument(order.phoneNumber, {
      data: pdf.data,
      fileName: pdf.fileName,
      mimetype: RECEIPT_MIME_TYPE,
      caption: `🧾 Reçu PDF — Commande #${ref}`,
    });
    if (sent) {
      logger.info(`Reçu PDF envoyé — commande ${ref} (${pdf.data.length} octets)`);
    } else {
      logger.warn(`Reçu PDF non envoyé (garde-fou Meta) — commande ${ref} → ${redactPhone(order.phoneNumber)}`);
    }
    return sent;
  } catch (err) {
    logger.warn(`Reçu PDF non envoyé — commande ${ref} : ${String(err)}`);
    return false;
  }
}

/**
 * Reçu PDF d'une commande pour le dashboard : null si la commande est
 * introuvable, non payée (ou remboursée/annulée) ou sans paiement SUCCESS.
 */
export async function getReceiptPdfForOrder(orderId: string): Promise<ReceiptPdf | null> {
  const order = await orderService.getOrderById(orderId);
  if (!order || !RECEIPT_ORDER_STATUSES.has(order.status)) return null;
  const payment = await paymentService.findSuccessfulPaymentForOrder(order.id);
  if (!payment) return null;
  return buildReceiptPdf(order, payment, payment.paidAt);
}
